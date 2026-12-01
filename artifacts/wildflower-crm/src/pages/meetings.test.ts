import { describe, expect, it } from "vitest";
import {
  MEETING_HISTORY_DAYS,
  meetingHistoryStart,
  meetingResolvedText,
  meetingStaffNames,
  meetingStatusLabel,
  shouldShowNoNotesAction,
} from "./meetings";
import { newMeetingWorkspaceHref } from "@/components/meeting-launcher-dialog";

describe("meetings history window", () => {
  it("starts exactly 60 days before the page load time", () => {
    const now = new Date("2026-09-09T18:30:00.000Z");

    expect(MEETING_HISTORY_DAYS).toBe(60);
    expect(meetingHistoryStart(now)).toBe("2026-07-11T18:30:00.000Z");
  });
});

describe("meetings list actions", () => {
  it("shows No notes for a meeting that has no notes", () => {
    expect(shouldShowNoNotesAction({ hasMeetingNotes: false })).toBe(true);
  });

  it("does not show No notes after meeting notes exist", () => {
    expect(shouldShowNoNotesAction({ hasMeetingNotes: true })).toBe(false);
  });

  it("lists every team attendee, including the calendar owner", () => {
    expect(
      meetingStaffNames(
        {
          calendarUserId: "matthew",
          attendeeEmails: ["erica@wildflowerschools.org", "donor@example.org"],
          organizerEmail: "matthew@wildflowerschools.org",
        },
        [
          {
            id: "matthew",
            email: "matthew@wildflowerschools.org",
            displayName: "Matthew Kramer",
          },
          {
            id: "erica",
            email: "erica@wildflowerschools.org",
            displayName: "Erica Kluet",
          },
        ],
      ),
    ).toBe("Matthew Kramer, Erica Kluet");
  });
});

describe("new meeting launcher", () => {
  it("opens a draft workspace for the selected CRM contact", () => {
    expect(
      newMeetingWorkspaceHref({
        kind: "person",
        id: "person-123",
        label: "A donor name that does not belong in the URL",
      }),
    ).toBe("/meetings/new?contactKind=person&contactId=person-123");
  });
});

describe("meeting status badge", () => {
  const past = { inclusionReviewPending: false, hasMeetingNotes: false, hasNextSteps: false };
  it("honors independent not-needed flags", () => {
    expect(meetingStatusLabel(past, false)).toBe("both-missing");
    expect(meetingStatusLabel({ ...past, hasMeetingNotes: true }, false)).toBe("next-steps-missing");
    expect(
      meetingStatusLabel({ ...past, hasMeetingNotes: true, nextStepsNotNeeded: true }, false),
    ).toBe("complete");
    expect(meetingStatusLabel({ ...past, nextStepsNotNeeded: true }, false)).toBe("notes-missing");
    expect(meetingStatusLabel({ ...past, notesNotNeeded: true }, false)).toBe("next-steps-missing");
    expect(
      meetingStatusLabel({ ...past, notesNotNeeded: true, nextStepsNotNeeded: true }, false),
    ).toBe("complete");
    expect(meetingStatusLabel(past, true)).toBe("upcoming");
  });
  it("does not claim notes or next steps exist when only dismissed", () => {
    expect(
      meetingResolvedText({ ...past, hasMeetingNotes: true, nextStepsNotNeeded: true }),
    ).toBe("Notes · no next steps needed");
    expect(
      meetingResolvedText({ ...past, notesNotNeeded: true, nextStepsNotNeeded: true }),
    ).toBe("No notes needed · no next steps needed");
  });
});
