import { db } from "@workspace/db";
import { calendarEvents } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";
import { DEFAULT_INTERNAL_DOMAINS } from "./emailMatcher";
import { calendarEventPhysicalKeySql } from "./calendarEventIdentity";

/**
 * The single authority for CRM meeting inclusion and the external attendee line.
 * Never use titles, organization-domain matches or stored match arrays here.
 * Raw Calendar rows retained for trip availability are a separate concern.
 */
export function meetingAttendeesSql(
  addresses: SQL = sql`${calendarEvents.attendeeEmails}`,
  owner: SQL = sql`(SELECT email FROM users WHERE id = ${calendarEvents.calendarUserId})`,
  date: SQL = sql`${calendarEvents.startAt}`,
): SQL {
  const domains = sql`coalesce(
    (SELECT domains FROM internal_email_domains WHERE id = 'singleton'),
    ARRAY[${sql.join(DEFAULT_INTERNAL_DOMAINS.map((d) => sql`${d}`), sql`, `)}]::text[]
  )`;
  return sql`(
    SELECT coalesce(jsonb_agg(attendee ORDER BY linked DESC, name, email), '[]'::jsonb)
    FROM (
      SELECT DISTINCT ON (coalesce(p.id, lower(btrim(inv.email))))
        lower(btrim(inv.email)) AS email,
        p.id IS NOT NULL AS linked,
        coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), lower(btrim(inv.email))) AS name,
        jsonb_build_object(
          'email', lower(btrim(inv.email)),
          'name', coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), lower(btrim(inv.email))),
          'personId', p.id,
          'organizations', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name) ORDER BY o.name)
            FROM organizations o WHERE o.archived_at IS NULL AND o.id IN (
              SELECT r.organization_id FROM people_entity_roles r
              WHERE r.person_id = p.id AND r.current = 'current'
            )
          ), '[]'::jsonb)
        ) AS attendee
      FROM unnest(coalesce(${addresses}, '{}'::text[])) inv(email)
      LEFT JOIN emails em ON lower(btrim(em.email)) = lower(btrim(inv.email))
      LEFT JOIN people p ON p.id = em.person_id AND p.archived_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM person_suppression_windows w WHERE w.person_id=p.id
          AND (w.start_date IS NULL OR w.start_date <= (${date} AT TIME ZONE 'UTC')::date)
          AND (w.end_date IS NULL OR w.end_date >= (${date} AT TIME ZONE 'UTC')::date)
        )
        AND NOT (
          NOT EXISTS (SELECT 1 FROM person_suppression_windows w WHERE w.person_id=p.id)
          AND EXISTS (SELECT 1 FROM emails staff WHERE staff.person_id=p.id
            AND lower(split_part(btrim(staff.email),'@',2)) = ANY(${domains}))
        )
      WHERE lower(btrim(inv.email)) <> lower(btrim(coalesce(${owner}, '')))
        AND position('@' IN inv.email) > 1
        AND NOT (lower(split_part(btrim(inv.email), '@', 2)) = ANY(${domains}))
        AND NOT EXISTS (SELECT 1 FROM users staff_user WHERE lower(btrim(staff_user.email))=lower(btrim(inv.email)))
      ORDER BY coalesce(p.id, lower(btrim(inv.email))), lower(btrim(inv.email))
    ) external_attendees
  )`;
}

export function crmMeetingEligibleSql(attendees?: SQL): SQL<boolean> {
  if (attendees) return sql<boolean>`jsonb_path_exists(${attendees}, '$[*] ? (@.personId != null)')`;
  // A physical meeting may have several staff-calendar copies, including an
  // older copy with incomplete invitees. One qualifying copy qualifies it.
  const copyAttendees = meetingAttendeesSql(sql`eligibility_copy.attendee_emails`,
    sql`(SELECT email FROM users WHERE id=eligibility_copy.calendar_user_id)`, sql`eligibility_copy.start_at`);
  return sql<boolean>`(${crmMeetingEligibleSql(meetingAttendeesSql())} OR EXISTS (
    SELECT 1 FROM calendar_events eligibility_copy
    -- Literal outer qualifiers are intentional: Drizzle strips column-object
    -- qualifiers in SELECT projections, which would compare the copy to itself.
    WHERE NULLIF(btrim("calendar_events"."gcal_event_id"), '') IS NOT NULL
      AND btrim(eligibility_copy.gcal_event_id)=btrim("calendar_events"."gcal_event_id")
      AND eligibility_copy.id<>"calendar_events"."id"
      AND ${crmMeetingEligibleSql(copyAttendees)}
  ))`;
}

export function meetingManuallyArchivedSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM calendar_event_archives a
    WHERE a.physical_event_key=${calendarEventPhysicalKeySql()})`;
}

export function meetingStaffRestoredSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM calendar_event_inclusion_restores r
    WHERE r.physical_event_key=${calendarEventPhysicalKeySql()})`;
}

/** Derived soft archive: no destructive sync cleanup or writes on GET.
 * Preview options represent schema not yet installed by managed Publish.
 */
export function meetingInclusionReviewSql(options: { historicalAdmission?: boolean; withoutRestores?: boolean } = {}): SQL<boolean> {
  return sql<boolean>`(NOT ${crmMeetingEligibleSql()}
    AND ${options.historicalAdmission ? sql`TRUE` : sql`${calendarEvents.crmAdmittedAt} IS NOT NULL`}
    AND NOT ${options.withoutRestores ? sql`FALSE` : meetingStaffRestoredSql()}
    AND NOT ${meetingManuallyArchivedSql()})`;
}

export function crmMeetingVisibleSql(): SQL<boolean> {
  return sql<boolean>`((${crmMeetingEligibleSql()} OR ${meetingStaffRestoredSql()}) AND NOT ${meetingManuallyArchivedSql()})`;
}

export function calendarMeetingActiveSql(): SQL<boolean> {
  return sql<boolean>`(NOT ${meetingManuallyArchivedSql()} AND NOT ${meetingInclusionReviewSql()})`;
}

/** Count physical meetings separately from synced mailbox copies. Read-only. */
export function meetingRuleArchivePreviewSql(options: { historicalAdmission?: boolean; withoutRestores?: boolean } = {}): SQL {
  return sql`SELECT count(*)::int AS calendar_rows,
    count(DISTINCT ${calendarEventPhysicalKeySql()})::int AS physical_meetings
    FROM ${calendarEvents} WHERE ${meetingInclusionReviewSql(options)}`;
}

export async function isCrmMeeting(addresses: string[], owner: string, date: Date): Promise<boolean> {
  const attendees = meetingAttendeesSql(
    sql`ARRAY[${sql.join(addresses.map((a) => sql`${a}`), sql`, `)}]::text[]`,
    sql`${owner}::text`,
    sql`${date.toISOString()}::timestamptz`,
  );
  const result = await db.execute<{ eligible: boolean }>(
    sql`SELECT ${crmMeetingEligibleSql(attendees)} AS eligible`,
  );
  return result.rows[0]?.eligible === true;
}
