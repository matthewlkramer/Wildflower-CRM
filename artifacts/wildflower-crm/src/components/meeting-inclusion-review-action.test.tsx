import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { CalendarEvent } from "@workspace/api-client-react";
import { MeetingInclusionReviewAction } from "./meeting-inclusion-review-action";

const calls = vi.hoisted(() => ({ archive: vi.fn(), restore: vi.fn(), invalidate: vi.fn(), toast: vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: calls.invalidate }) }));
vi.mock("@workspace/api-client-react", () => ({
  getListCalendarEventsQueryKey: () => ["calendar-events"],
  useArchiveCalendarEvent: () => ({ mutate: calls.archive, isPending: false }),
  useRestoreCalendarEvent: () => ({ mutate: calls.restore }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: calls.toast }) }));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("meeting inclusion rule archive restoration", () => {
  it("offers explicit persistent restore without archive writes on render", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const event = { id: "review-meeting", summary: "Review this meeting", inclusionReviewPending: true } as unknown as CalendarEvent;
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<MeetingInclusionReviewAction event={event} />));
    expect(calls.archive).not.toHaveBeenCalled();
    expect(calls.restore).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Restore meeting");
    await act(async () => host.querySelector("button")!.click());
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.archive).not.toHaveBeenCalled();
    expect(calls.restore).toHaveBeenCalledExactlyOnceWith({ id: event.id });
    await act(async () => root.render(<MeetingInclusionReviewAction event={{ ...event, inclusionReviewPending: false }} />));
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
    confirm.mockRestore();
  });
});
