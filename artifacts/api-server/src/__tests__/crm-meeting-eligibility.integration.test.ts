import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { db } from "@workspace/db";
import { calendarEvents, calendarEventInclusionRestores, emails, organizations, people, peopleEntityRoles, personSuppressionWindows, users } from "@workspace/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import { isCrmMeeting, crmMeetingEligibleSql, meetingAttendeesSql, meetingInclusionReviewSql, crmMeetingVisibleSql, calendarMeetingActiveSql } from "../lib/crmMeeting";

const run = `meeting_rule_${Date.now()}`;
const owner = `${run}@wildflowerschools.org`;
const guest = `${run}@funder.example`;
const personId = `${run}_person`;
const orgId = `${run}_org`;
const date = new Date("2099-12-01T12:00:00Z");
const ids = [run, `${run}_new`, `${run}_old`];

describe("one CRM meeting authority", () => {
  beforeAll(async () => {
    await db.insert(users).values({ id: run, clerkId: run, email: owner, role: "team_member" });
    await db.insert(people).values({ id: personId, firstName: "External", lastName: "Guest" });
    await db.insert(organizations).values({ id: orgId, name: "Example Funder", emailDomain: "funder.example" });
    await db.insert(emails).values({ id: run, personId, email: guest });
    await db.insert(peopleEntityRoles).values({ id: run, personId, organizationId: orgId, entityType: "organization", current: "current" });
    await db.insert(calendarEvents).values([
      { id: run, calendarUserId: run, gcalCalendarId: "primary", gcalEventId: run, startAt: date, attendeeEmails: [owner, guest, "unlinked@outside.example"] },
      { id: `${run}_old`, calendarUserId: run, gcalCalendarId: "primary", gcalEventId: `${run}_old`, startAt: date, crmAdmittedAt: new Date("2000-01-01"), attendeeEmails: [owner] },
      { id: `${run}_new`, calendarUserId: run, gcalCalendarId: "primary", gcalEventId: `${run}_new`, startAt: date, crmAdmittedAt: null, attendeeEmails: [owner] },
    ]);
  }, 30_000);
  afterAll(async () => {
    await db.delete(calendarEventInclusionRestores).where(eq(calendarEventInclusionRestores.restoredByUserId, run));
    await db.delete(emails).where(eq(emails.id, `${run}_late_email`));
    await db.delete(people).where(eq(people.id, `${run}_late_person`));
    await db.delete(calendarEvents).where(inArray(calendarEvents.id, ids));
    await db.delete(personSuppressionWindows).where(eq(personSuppressionWindows.personId, personId));
    await db.delete(peopleEntityRoles).where(eq(peopleEntityRoles.id, run));
    await db.delete(emails).where(inArray(emails.id, [run, `${run}_internal`]));
    await db.delete(people).where(eq(people.id, personId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, run));
  });
  it("requires an exact external CRM person, not unknown invitees, domains, owner or solo travel", async () => {
    expect(await isCrmMeeting([], owner, date)).toBe(false);
    expect(await isCrmMeeting([owner], owner, date)).toBe(false);
    expect(await isCrmMeeting(["unknown@funder.example"], owner, date)).toBe(false);
    expect(await isCrmMeeting([guest.toUpperCase()], owner, date)).toBe(true);
  });
  it("ignores titles and group sizes and orders people with organizations before other external invitees", async () => {
    await db.update(calendarEvents).set({ summary: "All hands birthday", matchedPersonIds: [], matchedOrganizationIds: [] }).where(eq(calendarEvents.id, run));
    const [event] = await db.select({ eligible: crmMeetingEligibleSql(), attendees: meetingAttendeesSql() }).from(calendarEvents).where(eq(calendarEvents.id, run));
    expect(event.eligible).toBe(true);
    expect(event.attendees).toEqual([
      { personId, email: guest, name: "External Guest", organizations: [{ id: orgId, name: "Example Funder" }] },
      { personId: null, email: "unlinked@outside.example", name: "unlinked@outside.example", organizations: [] },
    ]);
  });
  it("does not qualify archived people or staff personal addresses; explicit suppression is respected", async () => {
    await db.update(people).set({ archivedAt: new Date() }).where(eq(people.id, personId));
    expect(await isCrmMeeting([guest], owner, date)).toBe(false);
    await db.update(people).set({ archivedAt: null }).where(eq(people.id, personId));
    await db.insert(emails).values({ id: `${run}_internal`, personId, email: `${run}_staff@wildflowerschools.org` });
    expect(await isCrmMeeting([guest], owner, date)).toBe(false);
    await db.insert(personSuppressionWindows).values({ id: run, personId, startDate: new Date("2099-01-01"), endDate: new Date("2100-01-01") });
    expect(await isCrmMeeting([guest], owner, date)).toBe(false);
    expect(await isCrmMeeting([guest], owner, new Date("2101-01-01"))).toBe(true);
  });
  it("automatically archives historical nonqualifying meetings without deleting raw trip or calendar evidence", async () => {
    const rows = await db.select({ id: calendarEvents.id, eligible: crmMeetingEligibleSql(), pending: meetingInclusionReviewSql(), active: calendarMeetingActiveSql() })
      .from(calendarEvents).where(inArray(calendarEvents.id, [`${run}_old`, `${run}_new`]));
    expect(rows.find((r) => r.id === `${run}_old`)).toMatchObject({ eligible: false, pending: true, active: false });
    expect(rows.find((r) => r.id === `${run}_new`)).toMatchObject({ eligible: false, pending: false, active: true });
    const count = await db.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM calendar_events WHERE id IN (${`${run}_old`}, ${`${run}_new`})`);
    expect(count.rows[0].count).toBe(2);
  });
  it("returns immediately on a new person email, archives on lost qualification, and honors persistent restores after sync", async () => {
    const id = `${run}_old`, address = `${run}_late@outside.example`;
    await db.update(calendarEvents).set({ attendeeEmails: [address] }).where(eq(calendarEvents.id, id));
    const state = async () => (await db.select({ eligible: crmMeetingEligibleSql(), archived: meetingInclusionReviewSql(), visible: crmMeetingVisibleSql() })
      .from(calendarEvents).where(eq(calendarEvents.id, id)))[0];
    expect(await state()).toMatchObject({ eligible: false, archived: true, visible: false });
    await db.insert(people).values({ id: `${run}_late_person`, firstName: "Later", lastName: "Contact" });
    await db.insert(emails).values({ id: `${run}_late_email`, email: address, personId: `${run}_late_person` });
    expect(await state()).toMatchObject({ eligible: true, archived: false, visible: true });
    await db.update(calendarEvents).set({ gcalEventId: id, gcalCalendarId: "secondary" }).where(eq(calendarEvents.id, `${run}_new`));
    const [incompleteCopy] = await db.select({ eligible: crmMeetingEligibleSql() }).from(calendarEvents)
      .where(eq(calendarEvents.id, `${run}_new`));
    expect(incompleteCopy.eligible).toBe(true);
    await db.update(calendarEvents).set({ gcalEventId: `${run}_new`, gcalCalendarId: "primary" }).where(eq(calendarEvents.id, `${run}_new`));
    await db.update(people).set({ archivedAt: new Date() }).where(eq(people.id, `${run}_late_person`));
    expect(await state()).toMatchObject({ eligible: false, archived: true, visible: false });
    await db.insert(calendarEventInclusionRestores).values({ physicalEventKey: id, restoredByUserId: run });
    await db.update(calendarEvents).set({ attendeeEmails: [] }).where(eq(calendarEvents.id, id));
    expect(await state()).toMatchObject({ eligible: false, archived: false, visible: true });
  });
  it("initializes historical admission once and never admits newer raw trip rows on migration replay", async () => {
    const migration = readFileSync(new URL("../../../../lib/db/migrations/0286_crm_meeting_person_rule.sql", import.meta.url), "utf8");
    await db.transaction(async (tx) => {
      // Session-local table shadows public only inside this test transaction.
      await tx.execute(sql`CREATE TEMP TABLE calendar_events (id text) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO calendar_events (id) VALUES ('historical')`);
      await tx.execute(sql.raw(migration));
      await tx.execute(sql`INSERT INTO calendar_events (id, crm_admitted_at) VALUES ('new_trip_only', NULL)`);
      await tx.execute(sql.raw(migration));
      const result = await tx.execute<{ id: string; admitted: boolean }>(sql`SELECT id, crm_admitted_at IS NOT NULL AS admitted FROM calendar_events ORDER BY id`);
      expect(result.rows).toEqual([
        { id: "historical", admitted: true },
        { id: "new_trip_only", admitted: false },
      ]);
    });
  });
});
