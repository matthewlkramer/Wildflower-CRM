import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { CalendarEvent } from "@workspace/api-client-react";
import { MeetingAttendeeLine } from "./meeting-attendee-line";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
describe("shared meeting attendee line", () => {
  it("links CRM people, shows their organizations and preserves remaining external invitees", async () => {
    const event = {
      id: "meeting",
      meetingAttendees: [
        { personId: "crm-person", name: "Foundation Guest", email: "guest@example.org", organizations: [{ id: "org", name: "Example Foundation" }] },
        { personId: null, name: "new@example.org", email: "new@example.org", organizations: [] },
      ],
      inclusionReviewPending: false,
    } as unknown as CalendarEvent;
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<MeetingAttendeeLine event={event} />));
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/people/crm-person");
    expect(host.textContent).toContain("Foundation Guest (Example Foundation); new@example.org");
    expect(host.textContent).not.toContain("Inclusion review");
    await act(async () => root.render(<MeetingAttendeeLine event={{ ...event, meetingAttendees: [], inclusionReviewPending: true }} />));
    expect(host.textContent).toContain("Kept visible until you confirm archive");
    await act(async () => root.unmount());
  });
});
