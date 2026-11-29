import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  select: vi.fn(), grant: vi.fn(), message: vi.fn(),
  update: vi.fn(), insert: vi.fn(), delete: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: {
  select: mocks.select, update: mocks.update, insert: mocks.insert, delete: mocks.delete,
} }));
vi.mock("../lib/googleTokenStore", () => ({ getValidGoogleAccessTokenForUser: mocks.grant }));
vi.mock("../lib/gmail", async (original) => ({
  ...await original<typeof import("../lib/gmail")>(), getMessage: mocks.message,
}));
import type { TripPlan } from "@workspace/db/schema";
import { loadTripTravelMessages } from "./tripPlans";
const trip = {
  id: "synthetic-trip", travelerUserId: "matt-test",
  travelStartsAt: new Date("2026-11-01"), travelEndsAt: new Date("2026-11-04"),
} as TripPlan;
const retained = {
  id: "retained", gmailMessageId: "retained", sentAt: new Date("2026-10-30"),
  subject: "Hotel reservation", snippet: null, bodyText: "Synthetic booking",
  aiSummary: null, fromEmail: "booking@example.test",
};
function reads(...rows: unknown[][]) {
  for (const result of rows) mocks.select.mockReturnValueOnce({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => result }) }) }),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.grant.mockResolvedValue({ accessToken: "synthetic-access" });
  mocks.message.mockResolvedValue({ payload: { headers: [], body: {} } });
});

describe("machine trip Gmail evidence", () => {
  it("uses refreshed credentials for bounded owner-only Gmail reads without CRM writes", async () => {
    reads([retained], [{ gmailMessageId: "skipped", subject: "Flight", sentAt: retained.sentAt }]);
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.gmailEvidence.status).toBe("available");
    expect(result.messages).toHaveLength(2);
    expect(mocks.grant).toHaveBeenCalledExactlyOnceWith("matt-test", { readOnly: true });
    expect(mocks.message).toHaveBeenCalledExactlyOnceWith("synthetic-access", "skipped", "full");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });
  it("checks the grant even when there are no skipped travel messages", async () => {
    reads([retained], []);
    expect((await loadTripTravelMessages(trip, "matt-test", true)).messages).toEqual([retained]);
    expect(mocks.grant).toHaveBeenCalledOnce();
    expect(mocks.message).not.toHaveBeenCalled();
  });
  it("returns calendar-only evidence for a missing/disconnected grant", async () => {
    mocks.grant.mockResolvedValue(null);
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.messages).toEqual([]);
    expect(result.gmailEvidence).toEqual({
      status: "not_connected", message: expect.stringContaining("Google is not connected"),
    });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.message).not.toHaveBeenCalled();
  });
  it("returns calendar-only evidence on refresh failure without exposing provider errors", async () => {
    mocks.grant.mockRejectedValue(new Error("PRIVATE provider response"));
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.messages).toEqual([]);
    expect(result.gmailEvidence.status).toBe("refresh_failed");
    expect(result.gmailEvidence.message).toContain("calendar evidence only");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.message).not.toHaveBeenCalled();
  });
  it("never fetches or refreshes a different mailbox owner's grant", async () => {
    const result = await loadTripTravelMessages(trip, "other-user", true);
    expect(result.messages).toEqual([]);
    expect(result.gmailEvidence.status).toBe("not_mailbox_owner");
    expect(mocks.grant).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
  });
  it("preserves retained Gmail evidence when a provider fetch fails", async () => {
    reads([retained], [{ gmailMessageId: "skipped", subject: "Flight", sentAt: retained.sentAt }]);
    mocks.message.mockRejectedValue(new Error("PRIVATE provider response"));
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.messages).toEqual([retained]);
    expect(result.gmailEvidence.status).toBe("partial");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
  it("keeps successful transient messages even if another candidate fails", async () => {
    reads([], [
      { gmailMessageId: "good", subject: "Flight", sentAt: retained.sentAt },
      { gmailMessageId: "gone", subject: "Hotel", sentAt: retained.sentAt },
    ]);
    mocks.message.mockResolvedValueOnce({ payload: { headers: [], body: {} } })
      .mockRejectedValueOnce(new Error("PRIVATE provider response"));
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ gmailMessageId: "good" });
    expect(result.gmailEvidence.status).toBe("partial");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
  it("reports calendar-only fallback only when all Gmail evidence is unavailable", async () => {
    reads([], [{ gmailMessageId: "gone", subject: "Flight", sentAt: retained.sentAt }]);
    mocks.message.mockRejectedValue(new Error("PRIVATE provider response"));
    const result = await loadTripTravelMessages(trip, "matt-test", true);
    expect(result.messages).toEqual([]);
    expect(result.gmailEvidence.status).toBe("fetch_failed");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});
