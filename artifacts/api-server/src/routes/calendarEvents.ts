import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import {
  calendarEvents,
  calendarEventArchives,
  calendarEventInclusionRestores,
  calendarEventAttendance,
  meetingNoteDismissals,
  emails,
  meetingNotes,
  people,
  users,
} from "@workspace/db/schema";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  ListCalendarEventsQueryParams,
  UpdateCalendarEventPrivacyBody,
  UpdateCalendarEventAttendanceBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { getAppUser } from "../lib/appRequest";
import {
  asyncHandler,
  notFound,
  newId,
  paramId,
  parseBoolQuery,
  parseOrBadRequest,
  parsePagination,
} from "../lib/helpers";
import { recordAudit } from "../lib/audit";
import { organizationActivityArrayScope } from "../lib/organizationActivityScope";
import { matchTranscriptAttendance, transcriptSpeakers } from "../lib/meetingAttendance";
import { crmMeetingVisibleSql, meetingInclusionReviewSql, calendarMeetingActiveSql, meetingManuallyArchivedSql } from "../lib/crmMeeting";
import {
  calendarEventDismissalKey,
  calendarEventPhysicalKeySql,
  calendarEventSelection,
  calendarEventVisibleToCaller,
} from "../lib/calendarEventSelect";

/**
 * Read-only surface over the synced Google Calendar events. Same
 * privacy contract as email_messages: a row is visible to the
 * caller iff `is_private = false` OR `calendar_user_id = caller.id`.
 * Only the calendar owner can flip the privacy flag.
 */
const router: IRouter = Router();
router.use(requireAuth);

const eventIsActive = calendarMeetingActiveSql;

router.patch(
  "/calendar-events/:id/attendance",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (user.role === "read_only") {
      res.status(403).json({ error: "forbidden", message: "This CRM account has read-only access." });
      return;
    }
    const body = parseOrBadRequest(
      UpdateCalendarEventAttendanceBody,
      req.body,
      res,
    );
    if (!body) return;
    const where = and(
      eq(calendarEvents.id, paramId(req)),
      calendarEventVisibleToCaller(user.id),
      eventIsActive(),
    );
    const [event] = await db.select().from(calendarEvents).where(where);
    if (!event) return notFound(res, "calendar event");
    const emailAddress = body.emailAddress.trim().toLowerCase();
    if (
      !event.attendeeEmails?.some(
        (email) => email.trim().toLowerCase() === emailAddress,
      )
    ) {
      res.status(400).json({
        error: "validation_error",
        message: "Choose an invitee from this meeting.",
      });
      return;
    }
    await db.transaction(async (tx) => {
      await tx
        .insert(calendarEventAttendance)
        .values({
          physicalEventKey: calendarEventDismissalKey(event),
          emailAddress,
          absent: body.absent,
          updatedByUserId: user.id,
        })
        .onConflictDoUpdate({
          target: [
            calendarEventAttendance.physicalEventKey,
            calendarEventAttendance.emailAddress,
          ],
          set: {
            absent: body.absent,
            updatedByUserId: user.id,
            updatedAt: new Date(),
          },
        });
      await recordAudit(tx, req, {
        action: "update",
        entityType: "calendar_event",
        entityId: event.id,
        summary: `${body.absent ? "Marked absent" : "Cleared absence"}: ${emailAddress}`,
        metadata: { emailAddress, absent: body.absent },
      });
    });
    const [updated] = await db
      .select(calendarEventSelection())
      .from(calendarEvents)
      .where(where);
    res.json(updated);
  }),
);

router.get(
  "/calendar-events",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const q = parseOrBadRequest(ListCalendarEventsQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [
      calendarEventVisibleToCaller(user.id),
      parseBoolQuery(req, "inclusionReviewOnly") === true
        ? sql`NOT ${meetingManuallyArchivedSql()}` : eventIsActive(),
    ];
    if (q.search) {
      const term = `%${q.search}%`;
      const orClause = or(
        ilike(calendarEvents.summary, term),
        ilike(calendarEvents.description, term),
        ilike(calendarEvents.location, term),
      );
      if (orClause) filters.push(orClause);
    }
    if (q.calendarUserId) {
      filters.push(eq(calendarEvents.calendarUserId, q.calendarUserId));
    }
    if (q.personId) {
      filters.push(
        sql`${calendarEvents.matchedPersonIds} @> ARRAY[${q.personId}]::text[]`,
      );
    }
    if (q.organizationId) {
      filters.push(
        parseBoolQuery(req, "includeLinkedPeople") === true
          ? organizationActivityArrayScope(
              q.organizationId,
              sql`${calendarEvents.matchedOrganizationIds}`,
              sql`${calendarEvents.matchedPersonIds}`,
            )
          : sql`${calendarEvents.matchedOrganizationIds} @> ARRAY[${q.organizationId}]::text[]`,
      );
    }
    if (q.householdId) {
      filters.push(
        sql`${calendarEvents.matchedHouseholdIds} @> ARRAY[${q.householdId}]::text[]`,
      );
    }
    if (parseBoolQuery(req, "excludeNotesNotNeeded") === true) {
      filters.push(
        notExists(
          db
            .select({ id: meetingNoteDismissals.id })
            .from(meetingNoteDismissals)
            .where(
              and(eq(meetingNoteDismissals.notesNotNeeded, true), eq(
                meetingNoteDismissals.gcalEventId,
                calendarEventPhysicalKeySql(),
              )),
            ),
        ),
      );
    }
    if (parseBoolQuery(req, "crmMatchedOnly") === true && parseBoolQuery(req, "inclusionReviewOnly") !== true) {
      filters.push(crmMeetingVisibleSql());
    }
    if (parseBoolQuery(req, "inclusionReviewOnly") === true) {
      filters.push(meetingInclusionReviewSql());
    }
    if (q.startAfter) {
      filters.push(gte(calendarEvents.startAt, new Date(q.startAfter)));
    }
    if (q.startBefore) {
      filters.push(lt(calendarEvents.startAt, new Date(q.startBefore)));
    }
    const where = and(...filters);

    // Deduplicate across calendars: the same Google Calendar event is stored
    // once per synced staff user (unique key = calendarUserId + gcalCalendarId
    // + gcalEventId), so a shared meeting with two sync-enabled attendees would
    // otherwise appear twice in a donor's feed. DISTINCT ON the guarded
    // physical key keeps one row per real Google event while preserving every
    // legacy row whose Google id is blank; calendarUserId is the tiebreak.
    const physicalKey = calendarEventPhysicalKeySql();
    const deduped = db
      .selectDistinctOn([physicalKey], calendarEventSelection())
      .from(calendarEvents)
      .where(where)
      .orderBy(physicalKey, calendarEvents.calendarUserId)
      .as("deduped");

    // Order by the deduped subquery's column, NOT the base table: the outer
    // query's FROM clause is `deduped`, so referencing `calendar_events.*`
    // here raises "missing FROM-clause entry for table calendar_events" and
    // 500s the endpoint.
    const outerOrderBy =
      q.order === "asc" ? asc(deduped.startAt) : desc(deduped.startAt);

    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select()
        .from(deduped)
        .orderBy(outerOrderBy)
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(deduped),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

router.get(
  "/calendar-events/:id",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const row = await db
      .select(calendarEventSelection())
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.id, paramId(req)),
          calendarEventVisibleToCaller(user.id),
          eventIsActive(),
        ),
      )
      .then((r) => r[0]);
    if (!row) return notFound(res, "calendar event");
    if (!row.meetingNoteId) {
      res.json(row);
      return;
    }
    const [source] = await db.select({
      rawTranscript: meetingNotes.rawTranscript,
      artifacts: meetingNotes.artifacts,
    }).from(meetingNotes)
      .innerJoin(calendarEvents, eq(calendarEvents.id, meetingNotes.calendarEventId))
      .where(and(eq(meetingNotes.id, row.meetingNoteId), calendarEventVisibleToCaller(user.id)));
    const speakers = [...new Set([
      ...transcriptSpeakers(source?.rawTranscript ?? ""),
      ...(source?.artifacts ?? [])
        .filter((artifact) => artifact.kind === "audio_recording")
        .flatMap((artifact) => transcriptSpeakers(artifact.transcript)),
    ])];
    if (!speakers.length) {
      res.json(row);
      return;
    }
    const invitees = [...new Set((row.attendeeEmails ?? [])
      .map((email) => email.trim().toLowerCase()).filter(Boolean))];
    const personEmail = sql<string>`lower(${emails.email})`;
    const userEmail = sql<string>`lower(${users.email})`;
    const [contacts, staff] = invitees.length ? await Promise.all([
      db.select({
        email: personEmail,
        name: sql<string>`coalesce(nullif(${people.fullName}, ''), concat_ws(' ', ${people.firstName}, ${people.lastName}))`,
      }).from(emails).innerJoin(people, eq(people.id, emails.personId))
        .where(and(inArray(personEmail, invitees), isNull(people.archivedAt))),
      db.select({
        email: userEmail,
        name: sql<string>`coalesce(nullif(trim(concat_ws(' ', ${users.firstName}, ${users.lastName})), ''), ${users.displayName}, '')`,
      }).from(users).where(and(inArray(userEmail, invitees), isNull(users.archivedAt))),
    ]) : [[], []];
    const namesByEmail = new Map<string, string[]>();
    for (const { email, name } of [...contacts, ...staff]) {
      namesByEmail.set(email, [...(namesByEmail.get(email) ?? []), name]);
    }
    res.json({
      ...row,
      transcriptAttendees: matchTranscriptAttendance(speakers,
        invitees.map((email) => ({ email, names: namesByEmail.get(email) }))),
    });
  }),
);

router.patch(
  "/calendar-events/:id/privacy",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const body = parseOrBadRequest(
      UpdateCalendarEventPrivacyBody,
      req.body,
      res,
    );
    if (!body) return;
    const [row] = await db
      .update(calendarEvents)
      .set({
        isPrivate: body.isPrivate,
        privateSetByUserId: user.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(calendarEvents.id, paramId(req)),
          eq(calendarEvents.calendarUserId, user.id),
        ),
      )
      .returning();
    if (!row) return notFound(res, "calendar event");
    res.json(row);
  }),
);

async function dismissMeetingRequirement(req: Request, res: Response, kind: "notes" | "next_steps") {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (user.role === "read_only") {
      res.status(403).json({ error: "Read-only users cannot dismiss meeting requirements." });
      return;
    }
    const event = await db
      .select({
        id: calendarEvents.id,
        gcalEventId: calendarEvents.gcalEventId,
        summary: calendarEvents.summary,
      })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.id, paramId(req)),
          calendarEventVisibleToCaller(user.id),
          eventIsActive(),
        ),
      )
      .then((rows) => rows[0]);
    if (!event) return notFound(res, "calendar event");

    await db.transaction(async (tx) => {
      const dismissalId = newId();
      const eventKey = calendarEventDismissalKey(event);
      const [inserted] = await tx
        .insert(meetingNoteDismissals)
        .values({
          id: dismissalId,
          // The column predates the CRM-row fallback. Non-empty Google ids keep
          // their historical value; empty ids use `crm:<id>`.
          // This prevents one blank id from dismissing every imported meeting.
          gcalEventId: eventKey,
          notesNotNeeded: kind === "notes",
          nextStepsNotNeeded: kind === "next_steps",
          dismissedByUserId: user.id,
        })
        .onConflictDoUpdate({
          target: meetingNoteDismissals.gcalEventId,
          set: {
            ...(kind === "notes" ? { notesNotNeeded: true } : { nextStepsNotNeeded: true }),
            dismissedByUserId: user.id,
            dismissedAt: new Date(),
          },
          setWhere: eq(kind === "notes" ? meetingNoteDismissals.notesNotNeeded : meetingNoteDismissals.nextStepsNotNeeded, false),
        })
        .returning({ id: meetingNoteDismissals.id });
      if (!inserted) return;

      await recordAudit(tx, req, {
        action: "create",
        entityType: "meeting_note_dismissal",
        entityId: inserted.id,
        summary: `Marked ${event.summary?.trim() || "calendar event"} as not needing ${kind === "notes" ? "notes" : "next steps"}`,
        metadata: {
          calendarEventId: event.id,
          gcalEventId: event.gcalEventId,
          eventKey,
          requirement: kind,
        },
      });
    });

    res.status(204).end();
}
router.post("/calendar-events/:id/no-notes", asyncHandler((req, res) => dismissMeetingRequirement(req, res, "notes")));
router.post("/calendar-events/:id/no-next-steps", asyncHandler((req, res) => dismissMeetingRequirement(req, res, "next_steps")));

const changeEventArchive = asyncHandler(async (req, res) => {
  const user = getAppUser(req)!;
  if (user.role === "read_only") {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  const [event] = await db
    .select({ id: calendarEvents.id, gcalEventId: calendarEvents.gcalEventId })
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.id, paramId(req)),
        calendarEventVisibleToCaller(user.id),
      ),
    );
  if (!event) return notFound(res, "calendar event");
  const physicalEventKey = calendarEventDismissalKey(event);
  const archive = req.method === "POST";
  await db.transaction(async (tx) => {
    if (archive) {
      await tx.delete(calendarEventInclusionRestores)
        .where(eq(calendarEventInclusionRestores.physicalEventKey, physicalEventKey));
    }
    const changed = archive
      ? await tx
          .insert(calendarEventArchives)
          .values({ physicalEventKey, archivedByUserId: user.id })
          .onConflictDoNothing()
          .returning()
      : await tx
          .delete(calendarEventArchives)
          .where(eq(calendarEventArchives.physicalEventKey, physicalEventKey))
          .returning();
    const restored = !archive ? await tx.insert(calendarEventInclusionRestores)
      .values({ physicalEventKey, restoredByUserId: user.id }).onConflictDoNothing().returning() : [];
    if (changed.length || restored.length) {
      await recordAudit(tx, req, {
        action: "update",
        entityType: "calendar_event",
        entityId: event.id,
        summary: archive
          ? "Archived meeting from CRM"
          : "Restored meeting to CRM",
        metadata: { physicalEventKey, persistentInclusionRestore: !archive },
      });
    }
  });
  res.status(204).end();
});

router.post("/calendar-events/:id/archive", changeEventArchive);
router.delete("/calendar-events/:id/archive", changeEventArchive);

export default router;
