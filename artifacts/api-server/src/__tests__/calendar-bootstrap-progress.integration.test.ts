import {
  beforeAll,
  afterAll,
  afterEach,
  describe,
  it,
  expect,
  vi,
} from "vitest";
import { eq } from "drizzle-orm";
const RUN = `calendar_bootstrap_${Date.now()}`;
const list = vi.hoisted(() => vi.fn());
vi.mock("../lib/gcal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/gcal")>()),
  listEvents: list,
}));
vi.mock("../lib/googleTokenStore", () => ({
  getValidGoogleAccessTokenForUser: async (userId: string) => ({
    userId,
    accessToken: "test",
    googleEmail: "calendar@example.test",
  }),
}));
vi.mock("../lib/calendarMeetingFilter", () => ({
  loadMeetingFilterConfig: async () => ({
    titlePatterns: ["all hands"],
    attendeeCountCutoff: 1,
  }),
  shouldSuppressMeeting: () => true,
}));
let schema: typeof import("@workspace/db");
beforeAll(async () => {
  schema = await import("@workspace/db");
  await schema.db
    .insert(schema.users)
    .values({ id: RUN, clerkId: RUN, email: `${RUN}@example.test` });
});
afterEach(() => list.mockReset());
afterAll(async () => {
  if (schema) {
    await schema.db.delete(schema.tripPlans).where(eq(schema.tripPlans.id, RUN));
    await schema.db.delete(schema.users).where(eq(schema.users.id, RUN));
    await schema.db.delete(schema.people).where(eq(schema.people.id, RUN));
    await schema.db.delete(schema.organizations).where(eq(schema.organizations.id, RUN));
  }
});
describe("calendar bootstrap progress", () => {
  it("restarts a legacy infinite cursor then resumes a fixed window and marks completion", async () => {
    await schema.db
      .insert(schema.calendarSyncState)
      .values({ calendarUserId: RUN, bootstrapPageToken: "legacy-unbounded" });
    list.mockImplementation(async (_token, _calendar, opts) => ({
      items: [],
      nextPageToken:
        opts.pageToken === "page-6"
          ? undefined
          : `page-${Number((opts.pageToken ?? "page-0").split("-")[1]) + 1}`,
      nextSyncToken: opts.pageToken === "page-6" ? "complete-sync" : undefined,
    }));
    const { syncUserCalendar } = await import("../lib/calendarSync");
    const first = await syncUserCalendar(RUN);
    expect(first.ok).toBe(true);
    expect(first.report?.bootstrapCompleted).toBe(false);
    expect(list.mock.calls[0][2].pageToken).toBeNull();
    const bounds = list.mock.calls.map((call) => call[2].timeMax);
    expect(bounds[0]).toMatch(/^\d{4}-/);
    const second = await syncUserCalendar(RUN);
    expect(second.report?.bootstrapCompleted).toBe(true);
    expect(new Set(list.mock.calls.map((call) => call[2].timeMax)).size).toBe(
      1,
    );
    const [state] = await schema.db
      .select()
      .from(schema.calendarSyncState)
      .where(eq(schema.calendarSyncState.calendarUserId, RUN));
    expect(state.bootstrapCompletedAt).toBeInstanceOf(Date);
    expect(state.bootstrapPageToken).toBeNull();
    expect(state.syncToken).toBe("complete-sync");
  });
  it("syncs actual CRM invitees regardless of title, preserves losses for review and keeps travel separate", async () => {
    const guest = `${RUN}@funder.example`;
    await schema.db.insert(schema.people).values({ id: RUN, firstName: "Foundation", lastName: "Guest" });
    await schema.db.insert(schema.emails).values({ id: RUN, personId: RUN, email: guest });
    await schema.db.insert(schema.organizations).values({ id: RUN, name: "Domain is not enough", emailDomain: "funder.example" });
    await schema.db.insert(schema.tripPlans).values({
      id: RUN, travelerUserId: RUN, createdByUserId: RUN, title: "Synthetic trip",
      travelStartsAt: new Date("2099-12-01"), travelEndsAt: new Date("2099-12-03"),
    });
    await schema.db.insert(schema.calendarEvents).values({
      id: RUN, calendarUserId: RUN, gcalCalendarId: "primary", gcalEventId: `${RUN}_lost`,
      crmAdmittedAt: new Date(), startAt: new Date("2099-12-02"), attendeeEmails: [guest],
    });
    const calendarEvent = (id: string, summary: string, attendees: Array<{ email: string }>) => ({
      id: `${RUN}_${id}`, summary, attendees, status: "confirmed",
      start: { dateTime: "2099-12-02T12:00:00Z" }, end: { dateTime: "2099-12-02T13:00:00Z" },
    });
    list.mockResolvedValue({ items: [
      calendarEvent("matched", "All hands birthday", [{ email: guest }]),
      calendarEvent("flight", "Flight", []),
      calendarEvent("domain", "External meeting", [{ email: "unknown@funder.example" }]),
      calendarEvent("lost", "No longer linked", [{ email: "unknown@outside.example" }]),
      { ...calendarEvent("organizer_only", "Organizer only", []), organizer: { email: guest } },
    ], nextSyncToken: "after-meetings" });
    const { syncUserCalendar } = await import("../lib/calendarSync");
    const result = await syncUserCalendar(RUN);
    expect(result.ok).toBe(true);
    const { crmMeetingEligibleSql, meetingInclusionReviewSql } = await import("../lib/crmMeeting");
    const rows = await schema.db.select({
      googleId: schema.calendarEvents.gcalEventId,
      admitted: schema.calendarEvents.crmAdmittedAt,
      private: schema.calendarEvents.isPrivate,
      eligible: crmMeetingEligibleSql(), pending: meetingInclusionReviewSql(),
    }).from(schema.calendarEvents).where(eq(schema.calendarEvents.calendarUserId, RUN));
    expect(rows.find((row) => row.googleId === `${RUN}_matched`)).toMatchObject({ eligible: true, private: false, admitted: expect.any(Date) });
    expect(rows.find((row) => row.googleId === `${RUN}_lost`)).toMatchObject({ eligible: false, pending: true, private: false, admitted: expect.any(Date) });
    for (const id of ["flight", "domain", "organizer_only"]) {
      expect(rows.find((row) => row.googleId === `${RUN}_${id}`)).toMatchObject({ eligible: false, pending: false, admitted: null, private: true });
    }
    await schema.db.delete(schema.tripPlans).where(eq(schema.tripPlans.id, RUN));
    // An unknown attendee outside all trips is not captured at all.
    list.mockResolvedValue({ items: [calendarEvent("never_admitted", "External invitation", [{ email: "other@funder.example" }])], nextSyncToken: "after-skip" });
    await syncUserCalendar(RUN);
    const notCaptured = await schema.db.select().from(schema.calendarEvents).where(eq(schema.calendarEvents.gcalEventId, `${RUN}_never_admitted`));
    expect(notCaptured).toHaveLength(0);
  });
});
