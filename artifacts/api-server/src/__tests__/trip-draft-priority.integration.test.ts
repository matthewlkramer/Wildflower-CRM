import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `tripdraftspec_${Date.now()}`;
const USER_ID = `${RUN}_user`;
const TRIP_ID = `${RUN}_trip`;
const CONFERENCE_TYPE_ID = `${RUN}_conference`;
const CONFERENCE_EVENT_ID = `${RUN}_edition`;
const PRIOR_EDITION_ID = `${RUN}_prior_edition`;
const PERSON_IDS = {
  top: `${RUN}_top`,
  medium: `${RUN}_medium`,
  low: `${RUN}_low`,
  blank: `${RUN}_blank`,
  highOrg: `${RUN}_high_org`,
  lowOrg: `${RUN}_low_org`,
};
const ORGANIZATION_IDS = {
  high: `${RUN}_org_high`,
  low: `${RUN}_org_low`,
};

const auth = vi.hoisted(() => ({
  current: { id: "", role: "" } as { id: string; role: string },
}));

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string; role: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = auth.current;
    next();
  },
}));

vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

type Db = typeof import("@workspace/db");

let schema: Db;
let server: Server;
let baseUrl = "";
let inArrayFn: (typeof import("drizzle-orm"))["inArray"];

beforeAll(async () => {
  if (!HAS_DB) return;
  schema = await import("@workspace/db");
  ({ inArray: inArrayFn } = await import("drizzle-orm"));

  await schema.db.insert(schema.users).values({
    id: USER_ID,
    clerkId: `clerk_${USER_ID}`,
    email: `${USER_ID}@wildflowerschools.org`,
    displayName: "Trip Draft Test User",
    role: "team_member",
  });
  await schema.db.insert(schema.organizations).values([
    {
      id: ORGANIZATION_IDS.high,
      name: `${RUN} High Priority Organization`,
      priority: "high",
    },
    {
      id: ORGANIZATION_IDS.low,
      name: `${RUN} Low Priority Organization`,
      priority: "low",
    },
  ]);
  await schema.db.insert(schema.people).values([
    { id: PERSON_IDS.top, fullName: `${RUN} Top`, priority: "top" },
    { id: PERSON_IDS.medium, fullName: `${RUN} Medium`, priority: "medium" },
    { id: PERSON_IDS.low, fullName: `${RUN} Low`, priority: "low" },
    { id: PERSON_IDS.blank, fullName: `${RUN} Blank` },
    {
      id: PERSON_IDS.highOrg,
      fullName: `${RUN} High Organization Contact`,
      priority: "low",
    },
    { id: PERSON_IDS.lowOrg, fullName: `${RUN} Low Organization Contact` },
  ]);
  await schema.db.insert(schema.addresses).values(
    Object.values(PERSON_IDS).map((personId) => ({
      id: `${personId}_address`,
      personId,
      cityName: "Priorityville",
      stateCode: "MN",
    })),
  );
  await schema.db.insert(schema.peopleEntityRoles).values([
    {
      id: `${RUN}_role_high`,
      personId: PERSON_IDS.highOrg,
      entityType: "organization",
      organizationId: ORGANIZATION_IDS.high,
      current: "current",
    },
    {
      id: `${RUN}_role_low`,
      personId: PERSON_IDS.lowOrg,
      entityType: "organization",
      organizationId: ORGANIZATION_IDS.low,
      current: "current",
    },
  ]);
  await schema.db.insert(schema.tripPlans).values({
    id: TRIP_ID,
    travelerUserId: USER_ID,
    createdByUserId: USER_ID,
    createdAt: new Date("2026-09-20T00:00:00.000Z"),
    destinationCity: "Priorityville",
    destinationState: "MN",
    travelStartsAt: new Date("2026-10-01T14:00:00.000Z"),
    travelEndsAt: new Date("2026-10-01T22:00:00.000Z"),
  });

  auth.current = { id: USER_ID, role: "team_member" };
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB || !schema) return;
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await schema.db
    .delete(schema.tripPlans)
    .where(inArrayFn(schema.tripPlans.id, [TRIP_ID]));
  await schema.db.delete(schema.conferenceEvents)
    .where(inArrayFn(schema.conferenceEvents.id, [CONFERENCE_EVENT_ID, PRIOR_EDITION_ID]));
  await schema.db.delete(schema.conferenceTypes)
    .where(inArrayFn(schema.conferenceTypes.id, [CONFERENCE_TYPE_ID]));
  await schema.db
    .delete(schema.peopleEntityRoles)
    .where(
      inArrayFn(schema.peopleEntityRoles.personId, Object.values(PERSON_IDS)),
    );
  await schema.db
    .delete(schema.people)
    .where(inArrayFn(schema.people.id, Object.values(PERSON_IDS)));
  await schema.db
    .delete(schema.organizations)
    .where(inArrayFn(schema.organizations.id, Object.values(ORGANIZATION_IDS)));
  await schema.db
    .delete(schema.users)
    .where(inArrayFn(schema.users.id, [USER_ID]));
}, 60_000);

describe.skipIf(!HAS_DB)("trip CRM draft priority gate", () => {
  it("classifies only authorized trip-window events without changing availability or bookings", async () => {
    const ids = ["private", "unrelated", "spam", "flight", "outside", "crm"].map((kind) => `${RUN}_display_${kind}`);
    const emailId = `${RUN}_display_email`;
    try {
      await schema.db.insert(schema.emails).values({
        id: emailId, personId: PERSON_IDS.top, email: `${RUN}@external.example.test`,
      });
      await schema.db.insert(schema.calendarEvents).values(ids.map((id, index) => ({
        id, calendarUserId: USER_ID, gcalCalendarId: "primary", gcalEventId: id,
        startAt: new Date(index === 4 ? "2026-10-02T14:00:00Z" : `2026-10-01T${15 + index}:00:00Z`),
        endAt: new Date(index === 4 ? "2026-10-02T15:00:00Z" : `2026-10-01T${16 + index}:00:00Z`),
        summary: ["Private destination event", "Unrelated event", "New voice message", "Flight UA 123", "Outside trip", "CRM appointment"][index],
        description: index === 2 ? "Listen https://attacker.example.test/message" : null,
        location: index === 0 ? "Priorityville, MN" : null,
        attendeeEmails: index === 5 ? [`${RUN}@external.example.test`] : [],
        isPrivate: index === 0,
        status: "confirmed",
      })));
      const read = async () => {
        const response = await fetch(`${baseUrl}/api/trips/${TRIP_ID}`);
        expect(response.status).toBe(200);
        return response.json();
      };
      const owner = await read();
      expect(owner.calendarEvents.map((e: { id: string }) => e.id)).not.toContain(ids[2]);
      expect(owner.calendarEvents.map((e: { id: string }) => e.id)).not.toContain(ids[4]);
      expect(owner.calendarEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ids[0], tripDisplay: "relevant" }),
        expect.objectContaining({ id: ids[1], tripDisplay: "other" }),
        expect.objectContaining({ id: ids[3], tripDisplay: "relevant" }),
        expect.objectContaining({ id: ids[5], tripDisplay: "relevant", crmMeetingEligible: true }),
      ]));
      // The spam and auto-hidden busy event still consume time.
      expect(owner.scheduledMinutes).toBe(300);
      expect(owner.travelBookings).toEqual(expect.arrayContaining([expect.objectContaining({ sourceId: ids[3], kind: "flight" })]));
      auth.current = { id: `${RUN}_other_viewer`, role: "team_member" };
      const teammate = await read();
      expect(teammate.calendarEvents.map((e: { id: string }) => e.id)).not.toContain(ids[0]);
      expect(teammate.scheduledMinutes).toBe(240);
    } finally {
      auth.current = { id: USER_ID, role: "team_member" };
      await schema.db.delete(schema.calendarEvents).where(inArrayFn(schema.calendarEvents.id, ids));
      await schema.db.delete(schema.emails).where(inArrayFn(schema.emails.id, [emailId]));
    }
  }, 30_000);

  it("lets an administrator restore an archived trip to the active list", async () => {
    const tripUrl = `${baseUrl}/api/trips/${TRIP_ID}`;
    const listUrl = `${baseUrl}/api/trips?travelerUserId=${USER_ID}`;
    const restore = () => fetch(`${tripUrl}/unarchive`, { method: "POST" });
    try {
      expect((await fetch(`${tripUrl}/archive`, { method: "POST" })).status).toBe(200);
      expect((await (await fetch(listUrl)).json()).data).toEqual([]);
      expect((await restore()).status).toBe(403);
      auth.current.role = "admin";
      const archived = await (await fetch(`${listUrl}&includeArchived=true`)).json();
      expect(archived.data).toMatchObject([{ id: TRIP_ID, archivedAt: expect.any(String) }]);
    } finally {
      auth.current.role = "admin";
      const restored = await restore();
      auth.current.role = "team_member";
      expect(restored.status).toBe(200);
    }
    expect((await (await fetch(listUrl)).json()).data).toMatchObject([{ id: TRIP_ID, archivedAt: null }]);
  });

  it("drafts only medium-or-higher people or contacts of medium-or-higher organizations", async () => {
    const res = await fetch(`${baseUrl}/api/trips/${TRIP_ID}/draft-visits`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const detail = (await res.json()) as {
      visits: Array<{ personId: string; rationale: string | null }>;
    };
    const draftedIds = detail.visits.map((visit) => visit.personId);

    expect(draftedIds).toEqual([
      PERSON_IDS.top,
      PERSON_IDS.highOrg,
      PERSON_IDS.medium,
    ]);
    expect(draftedIds).not.toContain(PERSON_IDS.low);
    expect(draftedIds).not.toContain(PERSON_IDS.blank);
    expect(draftedIds).not.toContain(PERSON_IDS.lowOrg);
  }, 30_000);
  it("uses separate-thread hard-bounce evidence for the owner, excludes old invitations, and respects later replies", async () => {
    for (const personId of [PERSON_IDS.top, PERSON_IDS.medium]) await schema.db.insert(schema.tripVisitCandidates).values({ id: `${personId}_feedback_visit`, tripId: TRIP_ID, personId, rank: 1, source: "manual" }).onConflictDoNothing();
    await schema.db.insert(schema.emailMessages).values([
      { id: `${RUN}_old_invitation`, mailboxUserId: USER_ID, gmailMessageId: `${RUN}_old_gmail`, gmailThreadId: `${RUN}_old_thread`, direction: "sent", sentAt: new Date("2026-04-21T12:00:00Z"), subject: "Meet for coffee", matchedPersonIds: [PERSON_IDS.top] },
      { id: `${RUN}_invitation`, mailboxUserId: USER_ID, gmailMessageId: `${RUN}_gmail`, gmailThreadId: `${RUN}_thread`, direction: "sent", sentAt: new Date("2026-09-23T17:30:00Z"), subject: "Meet in Priorityville", toEmails: ["synthetic-recipient@example.test"], matchedPersonIds: [PERSON_IDS.medium] },
    ]);
    await schema.db.insert(schema.emailProposals).values({ id: `${RUN}_bounce`, mailboxUserId: USER_ID, kind: "bounce_invalid", dedupeKey: `${RUN}_bounce`, targetPersonId: PERSON_IDS.medium, subjectEmail: "synthetic-recipient@example.test", emailSentAt: new Date("2026-09-23T17:32:00Z"), payload: { enhancedCode: "5.1.1" } });
    async function visits() { const response = await fetch(`${baseUrl}/api/trips/${TRIP_ID}`);expect(response.status).toBe(200);return (await response.json()).visits as Array<{ personId: string; outreachStatus: string }>; }
    let rows = await visits();expect(rows.find(row => row.personId === PERSON_IDS.medium)?.outreachStatus).toBe("bounced");expect(rows.find(row => row.personId === PERSON_IDS.top)?.outreachStatus).toBe("not_invited");
    auth.current = { id: `${RUN}_other_viewer`, role: "team_member" };
    rows = await visits();expect(rows.find(row => row.personId === PERSON_IDS.medium)?.outreachStatus).toBe("invited");
    auth.current = { id: USER_ID, role: "team_member" };
    await schema.db.insert(schema.emailMessages).values({ id: `${RUN}_reply`, mailboxUserId: USER_ID, gmailMessageId: `${RUN}_reply_gmail`, gmailThreadId: `${RUN}_thread`, direction: "received", sentAt: new Date("2026-09-24T12:00:00Z"), fromEmail: "synthetic-recipient@example.test", subject: "Re: Meet in Priorityville", matchedPersonIds: [PERSON_IDS.medium] });
    rows = await visits();expect(rows.find(row => row.personId === PERSON_IDS.medium)?.outreachStatus).toBe("responded");
  }, 30000);

  it("uses the linked edition and organizer before offering local outreach", async () => {
    await schema.db.insert(schema.conferenceTypes).values({
      id: CONFERENCE_TYPE_ID, displayName: RUN + " Retreat", organizer: RUN + " Low Priority Organization",
    });
    await schema.db.insert(schema.conferenceEvents).values([
      { id: CONFERENCE_EVENT_ID, conferenceTypeId: CONFERENCE_TYPE_ID, year: 2026 },
      { id: PRIOR_EDITION_ID, conferenceTypeId: CONFERENCE_TYPE_ID, year: 2025 },
    ]);
    await schema.db.insert(schema.conferenceAttendance).values([
      {
        id: RUN + "_directory", conferenceEventId: CONFERENCE_EVENT_ID,
        personId: PERSON_IDS.blank, registrationListed: true, sourceType: "uploaded_list",
      },
      {
        id: RUN + "_prior_attendance", conferenceEventId: PRIOR_EDITION_ID,
        personId: PERSON_IDS.highOrg,
      },
    ]);
    await schema.db.insert(schema.tripVisitCandidates).values({
      id: RUN + "_manual", tripId: TRIP_ID, personId: PERSON_IDS.low, rank: 40,
      source: "manual", notes: "Preserve this staff note",
    });
    const url = baseUrl + "/api/trips/" + TRIP_ID;
    const patch = await fetch(url, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceEventId: CONFERENCE_EVENT_ID }),
    });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({ conferenceEventId: CONFERENCE_EVENT_ID });
    const draft = async (scope = "") => {
      const response = await fetch(url + "/draft-visits" + scope, { method: "POST" });
      expect(response.status).toBe(200);
      return (await response.json()).visits as Array<{
        id: string; personId: string; conferenceEvidence: string | null; notes: string | null;
      }>;
    };
    const scoped = await draft();
    expect(scoped.filter((visit) => visit.conferenceEvidence).map(({ personId, conferenceEvidence }) =>
      [personId, conferenceEvidence])).toEqual([
      [PERSON_IDS.blank, "Listed in the conference directory"],
      [PERSON_IDS.lowOrg, "Current affiliation with the conference organizer"],
    ]);
    expect(scoped.find((visit) => visit.personId === PERSON_IDS.low)?.notes).toBe("Preserve this staff note");
    expect((await draft()).map((visit) => visit.id)).toEqual(scoped.map((visit) => visit.id));
    const local = await draft("?scope=local");
    expect(local.find((visit) => visit.personId === PERSON_IDS.highOrg)?.conferenceEvidence).toBeNull();
    const organizerOnly = await fetch(url, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceEventId: null, outreachOrganizationId: ORGANIZATION_IDS.low }),
    });
    expect(organizerOnly.status).toBe(200);
    expect((await draft()).filter((visit) => visit.conferenceEvidence)).toMatchObject([
      { personId: PERSON_IDS.lowOrg, conferenceEvidence: "Current affiliation with the linked organization" },
    ]);
  });

});
