import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TopPriorityOrganization,
  TopPriorityPerson,
} from "@workspace/api-client-react";

vi.mock("@/components/user-picker", () => ({
  useUserNameMap: () => new Map<string, string>(),
}));

import {
  buildPriorityRows,
  PeopleCell,
  EmailThreadsCell,
} from "./top-priorities-tables";
import { missingFollowUps, meetingNeedsFollowUp } from "./dashboard-follow-ups";
import { EmailDraftBadge } from "./email-draft-badge";
import {
  BRIEF_THRESHOLD_HINT,
  BRIEF_THRESHOLDS,
  DEFAULT_BRIEF_THRESHOLD,
  findingAmountLabel,
} from "./fundraising-brief";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const funder = {
  id: "o1",
  name: "Larkspur Family Foundation",
  anonymous: false,
  ownerUserId: null,
  openOpportunityCount: 1,
  openTaskCount: 2,
  openAsks: [
    { opportunityId: "a1", opportunityName: "FY26", askAmount: "75000", projectedCloseDate: null, stage: null },
  ],
  affiliatedPeople: Array.from({ length: 6 }, (_, i) => ({
    personId: `p${i}`,
    personName: `Person ${i}`,
    anonymous: false,
    ownerUserId: null,
  })),
} satisfies TopPriorityOrganization;

const person = {
  id: "p9",
  firstName: "Ines",
  lastName: "Okafor",
  anonymous: false,
  ownerUserId: null,
  openOpportunityCount: 0,
  openTaskCount: 0,
  openAsks: [],
  householdId: "h1",
  householdName: "Okafor household",
  organizations: [{ organizationId: "o2", organizationName: "Juniper Trust" }],
} satisfies TopPriorityPerson;

describe("unified top priorities", () => {
  it("merges funders and individuals with kind and largest ask", () => {
    const rows = buildPriorityRows([funder], [person]);
    expect(rows.map((r) => r.kind)).toEqual(["funder", "individual"]);
    expect(rows[0].largestAsk).toBe(75000);
    expect(rows[1].people.map((p) => p.label)).toEqual([
      "Okafor household",
      "Juniper Trust",
    ]);
  });

  it("shows four people then an expandable +N more", () => {
    const rows = buildPriorityRows([funder], []);
    act(() => root.render(<PeopleCell people={rows[0].people} />));
    expect(container.textContent).toContain("Person 3");
    expect(container.textContent).not.toContain("Person 4");
    const more = container.querySelector('[data-testid="button-people-more"]') as HTMLButtonElement;
    expect(more.textContent).toBe("+2 more");
    act(() => more.click());
    expect(container.textContent).toContain("Person 5");
  });

  it("tags draft threads as Draft", () => {
    act(() =>
      root.render(
        <EmailThreadsCell
          threads={[
            { subject: "Renewal", sentAt: "2025-11-20", awaitingReply: false, isDraft: true },
            { subject: "Sent note", sentAt: "2025-11-19", awaitingReply: false },
          ]}
        />,
      ),
    );
    expect(container.querySelectorAll('[data-testid="badge-email-draft"]').length).toBe(1);
  });
});

describe("EmailDraftBadge", () => {
  it("renders nothing for sent messages", () => {
    act(() => root.render(<EmailDraftBadge row={{ isDraft: false }} />));
    expect(container.textContent).toBe("");
  });
});

describe("past follow-ups", () => {
  const base = {
    status: "confirmed",
    startAt: "2025-11-01T10:00:00Z",
    endAt: "2025-11-01T11:00:00Z",
  } as const;
  it("keeps notes and next steps independent", () => {
    const dismissedSteps = { ...base, hasMeetingNotes: false, hasNextSteps: false, nextStepsNotNeeded: true };
    expect(missingFollowUps(dismissedSteps)).toEqual({ notes: true, nextSteps: false });
    const dismissedNotes = { ...base, hasMeetingNotes: false, hasNextSteps: false, notesNotNeeded: true };
    expect(missingFollowUps(dismissedNotes)).toEqual({ notes: false, nextSteps: true });
  });
  it("drops a meeting only when both are resolved", () => {
    const done = { ...base, hasMeetingNotes: true, hasNextSteps: false, nextStepsNotNeeded: true };
    expect(meetingNeedsFollowUp(done, Date.parse("2025-12-01"))).toBe(false);
  });
});

describe("fundraising brief threshold", () => {
  it("offers the agreed amounts with a $50,000 default", () => {
    expect([...BRIEF_THRESHOLDS]).toEqual([5000, 10000, 25000, 50000, 100000]);
    expect(DEFAULT_BRIEF_THRESHOLD).toBe(50000);
  });
  it("shows known amounts and explains unknown/range handling", () => {
    expect(findingAmountLabel({ opportunityAmount: 75000 })).toContain("75,000");
    expect(findingAmountLabel({ opportunityAmount: null })).toBeNull();
    expect(findingAmountLabel({})).toBeNull();
    expect(BRIEF_THRESHOLD_HINT).toMatch(/unknown amounts are excluded/);
    expect(BRIEF_THRESHOLD_HINT).toMatch(/ceiling/);
  });
});
