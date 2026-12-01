import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  GiftThankYousCard,
  meetingNeedsFollowUp,
  missingFollowUps,
  PastMeetingFollowUpsCard,
} from "./dashboard-follow-ups";
const mocks = vi.hoisted(() => ({
  gifts: vi.fn(),
  calendar: vi.fn(),
  dismissNotes: vi.fn(),
  dismissNextSteps: vi.fn(),
  updateGift: vi.fn(),
}));
const mutation = (mutate: unknown) => ({ mutate, isPending: false });
vi.mock("@workspace/api-client-react", () => ({
  getListCalendarEventsQueryKey: (params: unknown) => ["calendar", params],
  getListGiftsAndPaymentsQueryKey: (params: unknown) => ["gifts", params],
  useGetCurrentUser: () => ({ data: { id: "viewer" } }),
  useListGiftsAndPayments: mocks.gifts,
  useListCalendarEvents: mocks.calendar,
  useDismissCalendarEventNotes: () => mutation(mocks.dismissNotes),
  useDismissCalendarEventNextSteps: () => mutation(mocks.dismissNextSteps),
  useUpdateGiftOrPayment: () => mutation(mocks.updateGift),
}));
function renderCard(node: React.ReactNode, root: ReturnType<typeof createRoot>) {
  return root.render(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  );
}
vi.mock("@/lib/entity-filter-context", () => ({
  useEntityFilter: () => ({ selected: ["foundation"] }),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("dashboard follow-up cards", () => {
  it("excludes cancelled, ongoing, and complete meetings from reminders", () => {
    const event = {
      status: "confirmed",
      startAt: "2026-10-06T12:00:00Z",
      endAt: "2026-10-06T13:00:00Z",
      hasMeetingNotes: false,
      hasNextSteps: false,
    };
    const now = Date.parse("2026-10-07T12:00:00Z");
    expect(meetingNeedsFollowUp(event, now)).toBe(true);
    expect(meetingNeedsFollowUp({ ...event, status: "cancelled" }, now)).toBe(
      false,
    );
    expect(
      meetingNeedsFollowUp({ ...event, endAt: "2026-10-07T13:00:00Z" }, now),
    ).toBe(false);
    expect(
      meetingNeedsFollowUp(
        { ...event, hasMeetingNotes: true, hasNextSteps: true },
        now,
      ),
    ).toBe(false);
  });

  it("treats notesNotNeeded and nextStepsNotNeeded as independent flags", () => {
    const base = {
      status: "confirmed",
      startAt: "2026-10-06T12:00:00Z",
      endAt: "2026-10-06T13:00:00Z",
      hasMeetingNotes: false,
      hasNextSteps: false,
    };
    const now = Date.parse("2026-10-07T12:00:00Z");
    // Older payloads without the optional flags still need both.
    expect(missingFollowUps(base)).toEqual({ notes: true, nextSteps: true });
    expect(missingFollowUps({ ...base, notesNotNeeded: true })).toEqual({
      notes: false,
      nextSteps: true,
    });
    expect(missingFollowUps({ ...base, nextStepsNotNeeded: true })).toEqual({
      notes: true,
      nextSteps: false,
    });
    expect(
      meetingNeedsFollowUp({ ...base, notesNotNeeded: true }, now),
    ).toBe(true);
    expect(
      meetingNeedsFollowUp(
        { ...base, notesNotNeeded: true, nextStepsNotNeeded: false, hasNextSteps: true },
        now,
      ),
    ).toBe(false);
  });

  it("wires No notes and No next steps to separate dismiss paths", async () => {
    mocks.calendar.mockReturnValue({
      isLoading: false,
      data: {
        data: [
          {
            id: "evt1",
            summary: "Site visit",
            status: "confirmed",
            startAt: "2020-01-01T12:00:00Z",
            endAt: "2020-01-01T13:00:00Z",
            hasMeetingNotes: false,
            hasNextSteps: false,
            notesNotNeeded: false,
            nextStepsNotNeeded: false,
            attendees: [],
          },
        ],
      },
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => renderCard(<PastMeetingFollowUpsCard />, root));
      (host.querySelector('[data-testid="button-no-next-steps-evt1"]') as HTMLButtonElement).click();
      expect(mocks.dismissNextSteps).toHaveBeenCalledWith({ id: "evt1" });
      expect(mocks.dismissNotes).not.toHaveBeenCalled();
      (host.querySelector('[data-testid="button-no-notes-evt1"]') as HTMLButtonElement).click();
      expect(mocks.dismissNotes).toHaveBeenCalledWith({ id: "evt1" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("queries only the viewer's unacknowledged gifts in the selected entity scope", async () => {
    mocks.gifts.mockReturnValue({ data: { data: [] }, isLoading: false });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => renderCard(<GiftThankYousCard />, root));
      expect(mocks.gifts).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ownerUserId: ["viewer"],
          needsThankYou: true,
          entityId: ["foundation"],
        }),
        expect.anything(),
      );
      expect(mocks.gifts.mock.lastCall?.[0]).not.toHaveProperty(
        "thankYouSentAtPresence",
      );
      expect(
        host.querySelector('a[href="/gifts?needsThankYou=true"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("does not exclude No-notes meetings server-side and does not mask query errors as an empty queue", async () => {
    mocks.calendar.mockReturnValue({ isError: true, isLoading: false });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => renderCard(<PastMeetingFollowUpsCard />, root));
      expect(mocks.calendar).toHaveBeenLastCalledWith(
        expect.objectContaining({
          calendarUserId: "viewer",
          crmMatchedOnly: true,
        }),
        expect.anything(),
      );
      expect(mocks.calendar.mock.lastCall?.[0]).not.toHaveProperty(
        "excludeNotesNotNeeded",
      );
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "Could not load",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
});
