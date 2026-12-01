import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `calendar_no_notes_${Date.now()}`;
const USER_ID = `${RUN}_user`;
const OTHER_USER_ID = `${RUN}_other`;
const EVENT_ID = `${RUN}_event`;
const EVENT_COPY_ID = `${RUN}_event_copy`;
const CONTROL_EVENT_ID = `${RUN}_control`;
const PRIVATE_EVENT_ID = `${RUN}_private`;
const PHYSICAL_EVENT_ID = `${RUN}_physical`;
const BLANK_EVENT_A_ID = `${RUN}_blank_a`;
const BLANK_EVENT_B_ID = `${RUN}_blank_b`;
const BIRTHDAY_EVENT_ID = `${RUN}_birthday`;
const BLANK_NOTE_ID = `${RUN}_blank_note`;

const { currentUser } = vi.hoisted(() => ({
  currentUser: { id: "", role: "team_member" as string },
}));
currentUser.id = USER_ID;

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string; role: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = { ...currentUser };
    next();
  },
}));

vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

let db: (typeof import("@workspace/db"))["db"];
let schema: typeof import("@workspace/db");
let drizzle: typeof import("drizzle-orm");
let server: Server;
let baseUrl = "";

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`${baseUrl}${path}`, init);
  return {
    status: response.status,
    json: response.status === 204 ? null : await response.json(),
  };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  schema = await import("@workspace/db");
  db = schema.db;
  drizzle = await import("drizzle-orm");
  await db.insert(schema.users).values([
    {
      id: USER_ID,
      clerkId: `clerk_${USER_ID}`,
      email: `${USER_ID}@wildflowerschools.org`,
      displayName: "Calendar User",
      role: "team_member",
    },
    {
      id: OTHER_USER_ID,
      clerkId: `clerk_${OTHER_USER_ID}`,
      email: `${OTHER_USER_ID}@wildflowerschools.org`,
      displayName: "Other Calendar User",
      role: "team_member",
    },
  ]);
  const startAt = new Date("2026-08-15T15:00:00.000Z");
  await db.insert(schema.calendarEvents).values([
    {
      id: EVENT_ID,
      crmAdmittedAt: new Date(),
      calendarUserId: USER_ID,
      gcalCalendarId: "primary",
      gcalEventId: PHYSICAL_EVENT_ID,
      startAt,
      summary: `Dismiss me ${RUN}`,
      attendeeEmails: ["Tom@example.org", "turahn@example.org"],
      matchedPersonIds: [`${RUN}_matched_person`],
      isPrivate: false,
    },
    {
      id: EVENT_COPY_ID,
      calendarUserId: OTHER_USER_ID,
      gcalCalendarId: "primary",
      gcalEventId: PHYSICAL_EVENT_ID,
      startAt,
      summary: `Dismiss me ${RUN}`,
      isPrivate: false,
    },
    {
      id: CONTROL_EVENT_ID,
      calendarUserId: USER_ID,
      gcalCalendarId: "primary",
      gcalEventId: `${RUN}_control_physical`,
      startAt,
      summary: `Keep me ${RUN}`,
      isPrivate: false,
    },
    {
      id: PRIVATE_EVENT_ID,
      calendarUserId: OTHER_USER_ID,
      gcalCalendarId: "primary",
      gcalEventId: `${RUN}_private_physical`,
      startAt,
      summary: `Private ${RUN}`,
      isPrivate: true,
    },
    {
      id: BLANK_EVENT_A_ID,
      calendarUserId: USER_ID,
      gcalCalendarId: "legacy-a",
      gcalEventId: "",
      startAt,
      summary: `Legacy A ${RUN}`,
      isPrivate: false,
    },
    {
      id: BLANK_EVENT_B_ID,
      calendarUserId: OTHER_USER_ID,
      gcalCalendarId: "legacy-b",
      gcalEventId: "",
      startAt,
      summary: `Legacy B ${RUN}`,
      isPrivate: false,
    },
    {
      id: BIRTHDAY_EVENT_ID,
      calendarUserId: USER_ID,
      gcalCalendarId: "primary",
      gcalEventId: BIRTHDAY_EVENT_ID,
      startAt,
      summary: `Birthday celebration ${RUN}`,
      isPrivate: false,
    },
  ]);
  // These cases exercise dismissal/privacy, not failed inclusion. Give each
  // physical fixture a real qualifying external invitee.
  await db.insert(schema.people).values({ id: `${RUN}_matched_person`, firstName: "External", lastName: "Fixture" });
  await db.insert(schema.emails).values({ id: `${RUN}_qualification`, personId: `${RUN}_matched_person`, email: `${RUN}@outside.example` });
  await db.update(schema.calendarEvents).set({ attendeeEmails: [`${RUN}@outside.example`] }).where(drizzle.inArray(schema.calendarEvents.id,
    [EVENT_ID, EVENT_COPY_ID, CONTROL_EVENT_ID, PRIVATE_EVENT_ID, BLANK_EVENT_A_ID, BLANK_EVENT_B_ID, BIRTHDAY_EVENT_ID]));
  await db.update(schema.calendarEvents).set({ attendeeEmails: ["Tom@example.org", "turahn@example.org", `${RUN}@outside.example`] })
    .where(drizzle.eq(schema.calendarEvents.id, EVENT_ID));
  await db.insert(schema.notes).values({
    id: BLANK_NOTE_ID,
    body: `Only legacy A has notes ${RUN}`,
    authorUserId: USER_ID,
    calendarEventId: BLANK_EVENT_A_ID,
  });
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await db.delete(schema.calendarEventInclusionRestores).where(drizzle.eq(schema.calendarEventInclusionRestores.physicalEventKey, PHYSICAL_EVENT_ID));
  await db.delete(schema.emails).where(drizzle.eq(schema.emails.id, `${RUN}_qualification`));
  await db.delete(schema.people).where(drizzle.eq(schema.people.id, `${RUN}_matched_person`));
  await db.delete(schema.calendarEventArchives).where(
    drizzle.eq(schema.calendarEventArchives.physicalEventKey, PHYSICAL_EVENT_ID),
  );
  await db.delete(schema.calendarEventAttendance).where(drizzle.eq(schema.calendarEventAttendance.physicalEventKey, PHYSICAL_EVENT_ID));
  await db.delete(schema.auditLog).where(drizzle.eq(schema.auditLog.entityId, EVENT_ID));
  const dismissals = await db
    .select({ id: schema.meetingNoteDismissals.id })
    .from(schema.meetingNoteDismissals)
    .where(
      drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID),
    );
  if (dismissals.length > 0) {
    await db.delete(schema.auditLog).where(
      drizzle.inArray(
        schema.auditLog.entityId,
        dismissals.map((row) => row.id),
      ),
    );
  }
  await db
    .delete(schema.meetingNoteDismissals)
    .where(
      drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID),
    );
  await db
    .delete(schema.notes)
    .where(drizzle.eq(schema.notes.id, BLANK_NOTE_ID));
  await db
    .delete(schema.calendarEvents)
    .where(
      drizzle.inArray(schema.calendarEvents.id, [
        EVENT_ID,
        EVENT_COPY_ID,
        CONTROL_EVENT_ID,
        PRIVATE_EVENT_ID,
        BLANK_EVENT_A_ID,
        BLANK_EVENT_B_ID,
        BIRTHDAY_EVENT_ID,
      ]),
    );
  await db
    .delete(schema.users)
    .where(drizzle.inArray(schema.users.id, [USER_ID, OTHER_USER_ID]));
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60_000);

describe.skipIf(!HAS_DB)("calendar event No notes action", () => {
  it("dismisses next steps independently across copies, audits once and respects privacy and read-only roles", async () => {
    try {
      expect((await request(`/api/calendar-events/${PRIVATE_EVENT_ID}/no-next-steps`, { method: "POST" })).status).toBe(404);
      currentUser.role = "read_only";
      expect((await request(`/api/calendar-events/${EVENT_ID}/no-next-steps`, { method: "POST" })).status).toBe(403);
      currentUser.role = "team_member";
      for (const id of [EVENT_ID, EVENT_COPY_ID]) {
        expect((await request(`/api/calendar-events/${id}/no-next-steps`, { method: "POST" })).status).toBe(204);
      }
      const event = await request(`/api/calendar-events/${EVENT_COPY_ID}`);
      expect(event.json).toMatchObject({ nextStepsNotNeeded: true, notesNotNeeded: false, hasNextSteps: false });
      const [disposition] = await db.select().from(schema.meetingNoteDismissals)
        .where(drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID));
      const audits = await db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.entityId, disposition.id));
      expect(audits).toHaveLength(1);
      expect((await request(`/api/calendar-events/${EVENT_ID}/no-notes`, { method: "POST" })).status).toBe(204);
      expect((await request(`/api/calendar-events/${EVENT_ID}`)).json)
        .toMatchObject({ nextStepsNotNeeded: true, notesNotNeeded: true, hasMeetingNotes: false, hasNextSteps: false });
    } finally {
      currentUser.role = "team_member";
      const rows = await db.select().from(schema.meetingNoteDismissals)
        .where(drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID));
      if (rows.length) await db.delete(schema.auditLog).where(drizzle.inArray(schema.auditLog.entityId, rows.map(row => row.id)));
      await db.delete(schema.meetingNoteDismissals).where(drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID));
    }
  });
  it("derives attendance from the saved transcript across synced copies", async () => {
    const noteId = `${RUN}_transcript_attendance`;
    await db.insert(schema.meetingNotes).values({
      id: noteId,
      creatorUserId: USER_ID,
      calendarEventId: EVENT_COPY_ID,
      rawTranscript: "00:00:01.000 --> 00:00:03.000\nTess Urahn: Hello.",
    });
    try {
      const result = await request(`/api/calendar-events/${EVENT_ID}`);
      expect(result.status).toBe(200);
      expect(result.json.transcriptAttendees).toEqual([
        { name: "Tess Urahn", email: "turahn@example.org" },
      ]);
    } finally {
      await db.delete(schema.meetingNotes).where(drizzle.eq(schema.meetingNotes.id, noteId));
    }
  });

  it("preserves absence across synced copies, supports undo and enforces visibility and invitees", async () => {
    const mark = (id: string, emailAddress: string, absent: boolean) => request(`/api/calendar-events/${id}/attendance`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ emailAddress, absent }),
    });
    expect((await mark(PRIVATE_EVENT_ID, "turahn@example.org", true)).status).toBe(404);
    expect((await mark(EVENT_ID, "stranger@example.org", true)).status).toBe(400);
    const result = await mark(EVENT_ID, "TURAHN@example.org", true);
    expect(result.status).toBe(200);
    expect(result.json.absentAttendeeEmails).toEqual(["turahn@example.org"]);
    expect(result.json.attendeeEmails).toContain("turahn@example.org");
    await db.update(schema.calendarEvents).set({ summary: `Synced ${RUN}` }).where(drizzle.eq(schema.calendarEvents.id, EVENT_ID));
    expect((await request(`/api/calendar-events/${EVENT_COPY_ID}`)).json.absentAttendeeEmails).toEqual(["turahn@example.org"]);
    expect((await mark(EVENT_ID, "turahn@example.org", false)).json.absentAttendeeEmails).toEqual([]);
  });
  it("keeps unrelated legacy events with blank Google ids separate", async () => {
    const events = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&limit=20`,
    );
    expect(events.status).toBe(200);
    const legacyA = events.json.data.find(
      (event: { id: string }) => event.id === BLANK_EVENT_A_ID,
    );
    const legacyB = events.json.data.find(
      (event: { id: string }) => event.id === BLANK_EVENT_B_ID,
    );
    expect(legacyA).toMatchObject({
      hasMeetingNotes: true,
      hasNextSteps: false,
      linkedNoteCount: 1,
    });
    expect(legacyB).toMatchObject({
      hasMeetingNotes: false,
      hasNextSteps: false,
      linkedNoteCount: 0,
    });

    const notesForA = await request(
      `/api/notes?calendarEventId=${BLANK_EVENT_A_ID}&limit=20`,
    );
    const notesForB = await request(
      `/api/notes?calendarEventId=${BLANK_EVENT_B_ID}&limit=20`,
    );
    expect(notesForA.json.data.map((note: { id: string }) => note.id)).toContain(
      BLANK_NOTE_ID,
    );
    expect(notesForB.json.data.map((note: { id: string }) => note.id)).not.toContain(
      BLANK_NOTE_ID,
    );
  });

  it("does not silently remove existing meetings based on a birthday title", async () => {
    const events = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&limit=20`,
    );
    expect(events.status).toBe(200);
    expect(events.json.data.map((event: { id: string }) => event.id)).toContain(
      BIRTHDAY_EVENT_ID,
    );

    const sourceEvent = await request(`/api/calendar-events/${BIRTHDAY_EVENT_ID}`);
    expect(sourceEvent.status).toBe(200);
    expect(sourceEvent.json.id).toBe(BIRTHDAY_EVENT_ID);
  });

  it("keeps qualifying legacy meetings visible without an archive warning", async () => {
    const events = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&crmMatchedOnly=true&limit=20`,
    );
    expect(events.status).toBe(200);
    expect(events.json.data.some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(true);
    expect(events.json.data.every((event: { inclusionReviewPending: boolean }) => !event.inclusionReviewPending)).toBe(true);
  });

  it("durably hides every synced copy from the notes queue", async () => {
    const before = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&excludeNotesNotNeeded=true&limit=20`,
    );
    expect(before.status).toBe(200);
    expect(
      before.json.data.map(
        (event: { gcalEventId: string }) => event.gcalEventId,
      ),
    ).toEqual(
      expect.arrayContaining([PHYSICAL_EVENT_ID, `${RUN}_control_physical`]),
    );

    expect(
      (
        await request(`/api/calendar-events/${EVENT_ID}/no-notes`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await request(`/api/calendar-events/${EVENT_COPY_ID}/no-notes`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);

    const dismissalRows = await db
      .select()
      .from(schema.meetingNoteDismissals)
      .where(
        drizzle.eq(schema.meetingNoteDismissals.gcalEventId, PHYSICAL_EVENT_ID),
      );
    expect(dismissalRows).toHaveLength(1);
    expect(dismissalRows[0]?.dismissedByUserId).toBe(USER_ID);

    const queue = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&excludeNotesNotNeeded=true&limit=20`,
    );
    expect(queue.status).toBe(200);
    expect(
      queue.json.data
        .map((event: { id: string }) => event.id)
        .sort(),
    ).toEqual(
      [CONTROL_EVENT_ID, BLANK_EVENT_A_ID, BLANK_EVENT_B_ID, BIRTHDAY_EVENT_ID].sort(),
    );

    const evidence = await request(
      `/api/calendar-events?search=${encodeURIComponent(RUN)}&limit=20`,
    );
    expect(evidence.status).toBe(200);
    expect(
      evidence.json.data.some(
        (event: { gcalEventId: string }) =>
          event.gcalEventId === PHYSICAL_EVENT_ID,
      ),
    ).toBe(true);
  });

  it("automatically archives nonqualifying copies and persistently restores them without touching notes", async () => {
    await db.update(schema.people).set({ archivedAt: new Date() }).where(drizzle.eq(schema.people.id, `${RUN}_matched_person`));
    const path = `/api/calendar-events?search=${encodeURIComponent(RUN)}&inclusionReviewOnly=true&limit=20`;
    const before = await request(path);
    expect(before.json.data.some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(true);
    const active = await request(`/api/calendar-events?search=${encodeURIComponent(RUN)}&crmMatchedOnly=true&limit=20`);
    expect(active.json.data.some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(false);
    const notesBefore = await db.select().from(schema.meetingNotes).where(drizzle.inArray(schema.meetingNotes.calendarEventId, [EVENT_ID, EVENT_COPY_ID]));
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "POST" })).status).toBe(204);
    expect((await request(path)).json.data.some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(false);
    expect(await db.select().from(schema.calendarEvents).where(drizzle.inArray(schema.calendarEvents.id, [EVENT_ID, EVENT_COPY_ID]))).toHaveLength(2);
    const notesAfter = await db.select().from(schema.meetingNotes).where(drizzle.inArray(schema.meetingNotes.calendarEventId, [EVENT_ID, EVENT_COPY_ID]));
    expect(notesAfter).toEqual(notesBefore);
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "DELETE" })).status).toBe(204);
    // A later calendar upsert must not erase the independent staff decision.
    await db.update(schema.calendarEvents).set({ attendeeEmails: ["Tom@example.org", "turahn@example.org"] })
      .where(drizzle.eq(schema.calendarEvents.id, EVENT_ID));
    expect((await request(path)).json.data.some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(false);
    expect((await request(`/api/calendar-events?search=${encodeURIComponent(RUN)}&crmMatchedOnly=true&limit=20`)).json.data
      .some((event: { id: string }) => [EVENT_ID, EVENT_COPY_ID].includes(event.id))).toBe(true);
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "DELETE" })).status).toBe(204);
    expect(await db.select().from(schema.calendarEventInclusionRestores)
      .where(drizzle.eq(schema.calendarEventInclusionRestores.physicalEventKey, PHYSICAL_EVENT_ID))).toHaveLength(1);
    await db.update(schema.people).set({ archivedAt: null }).where(drizzle.eq(schema.people.id, `${RUN}_matched_person`));
  });

  it("cannot dismiss a private event owned by another user", async () => {
    const response = await request(
      `/api/calendar-events/${PRIVATE_EVENT_ID}/no-notes`,
      { method: "POST" },
    );
    expect(response.status).toBe(404);
  });
});

it.skipIf(!HAS_DB)("archives all CRM copies of a meeting and restores them without changing Google evidence", async () => {
  try {
    currentUser.role = "read_only";
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "POST" })).status).toBe(403);
    currentUser.role = "team_member";
    expect((await request(`/api/calendar-events/${PRIVATE_EVENT_ID}/archive`, { method: "POST" })).status).toBe(404);
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "POST" })).status).toBe(204);
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "POST" })).status).toBe(204);
    expect((await request(`/api/calendar-events/${EVENT_COPY_ID}`)).status).toBe(404);
    const list = await request(`/api/calendar-events?search=${RUN}`);
    expect(list.status).toBe(200);
    expect(list.json.data.map((event: { id: string }) => event.id)).toContain(CONTROL_EVENT_ID);
    expect(list.json.data.map((event: { id: string }) => event.id)).not.toContain(EVENT_ID);
    expect(list.json.data.map((event: { id: string }) => event.id)).not.toContain(EVENT_COPY_ID);
  } finally {
    currentUser.role = "team_member";
    expect((await request(`/api/calendar-events/${EVENT_ID}/archive`, { method: "DELETE" })).status).toBe(204);
  }
  expect((await request(`/api/calendar-events/${EVENT_COPY_ID}`)).status).toBe(200);
});
