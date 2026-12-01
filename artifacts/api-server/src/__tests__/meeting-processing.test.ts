import { describe, expect, it } from "vitest";
import { groundedProcessedMeetingProposals, type MeetingProcessingContext } from "../lib/generateMeetingNextSteps";

const context: MeetingProcessingContext = {
  profiles: [{ id: "person", kind: "person_update", name: "Guest", fields: { details: "Existing fact" } }],
  team: [{ id: "host", name: "Host" }, { id: "researcher", name: "Researcher" }],
  meetingOwnerId: "host", recipients: ["guest@example.test"], afterMeeting: false,
};
const source = "Please research enrollment. Our new office is in Boston. What do we know about the school?";
describe("review-only meeting processing", () => {
  it("grounds profile edits against the linked CRM snapshot and discards invented fields and receipts", () => {
    const proposals = groundedProcessedMeetingProposals({ proposals: [
      { id: "invented", kind: "person_update", title: "Add office information", targetId: "person", field: "details",
        currentValue: "Existing fact", newValue: "Existing fact\nOffice: Boston", evidence: "Our new office is in Boston",
        appliedAt: "2026-12-01T12:00:00Z", promotedTaskId: "fake-task" },
      { kind: "person_update", title: "Hide person", targetId: "person", field: "anonymous", newValue: "true", evidence: "Our new office is in Boston" },
      { kind: "person_update", title: "Edit unrelated person", targetId: "unrelated", field: "details", newValue: "Boston", evidence: "Our new office is in Boston" },
    ] }, source, "", context);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ kind: "person_update", currentValue: "Existing fact" });
    expect(proposals[0].id).not.toBe("invented");
    expect(proposals[0].promotedTaskId).toBeUndefined();
    expect(proposals[0].appliedAt).toBeUndefined();
  });
  it("accepts only answers with actual CRM evidence", () => {
    const proposals = groundedProcessedMeetingProposals({ proposals: [
      { kind: "answer", title: "School answer", evidence: "What do we know about the school", answer: "Shared CRM answer", answerEvidence: "The school opened in 2020." },
      { kind: "answer", title: "Invented answer", evidence: "What do we know about the school", answer: "Made up", answerEvidence: "Invented history" },
    ] }, source, "The school opened in 2020.", context);
    expect(proposals).toHaveLength(2);
    expect(proposals[0].kind).toBe("answer");
    expect(proposals[1]).toMatchObject({ kind: "task", requiresInformation: true, assigneeUserId: null });
    expect(proposals[1].answer).toBeUndefined();
  });
  it("routes unknown team IDs to ownership resolution and blocks ready email when information is missing", () => {
    const proposals = groundedProcessedMeetingProposals({ proposals: [
      { kind: "task", title: "Research enrollment", assigneeUserId: "external-person", requiresInformation: true, evidence: "Please research enrollment" },
      { kind: "email", title: "Send follow-up", subject: "Thank you", body: "Thank you for meeting.", evidence: "Please research enrollment", recipients: ["attacker@example.test"] },
    ] }, source, "", { ...context, afterMeeting: true });
    expect(proposals[0].assigneeUserId).toBeNull();
    expect(proposals[1]).toMatchObject({ kind: "task", assigneeUserId: "host" });
    expect(proposals[1].body).toBeUndefined();
    expect(proposals[1].recipients).toBeUndefined();
  });
  it("keeps a complete ready-to-review draft, with server-resolved recipients, without sending", () => {
    const proposals = groundedProcessedMeetingProposals({ proposals: [{
      kind: "email", title: "Meeting follow-up", evidence: "Please research enrollment",
      subject: "Thank you", body: "Thank you for the conversation.", recipients: ["invented@example.test"], assigneeUserId: "host",
    }] }, source, "", { ...context, afterMeeting: true });
    expect(proposals).toHaveLength(1);
    expect(proposals[0].recipients).toEqual(["guest@example.test"]);
  });
});
