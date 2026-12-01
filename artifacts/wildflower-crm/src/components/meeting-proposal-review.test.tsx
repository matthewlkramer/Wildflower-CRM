import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { MeetingNextStepProposal } from "@workspace/api-client-react";
vi.mock("@workspace/api-client-react", async importOriginal => ({
  ...await importOriginal<typeof import("@workspace/api-client-react")>(),
  useListUsers: () => ({ data: [{ id: "host", displayName: "Host", role: "team_member" }, { id: "researcher", displayName: "Researcher", role: "team_member" },
    { id: "reader", displayName: "Read Only", role: "read_only" }] }),
}));
import { MeetingNextStepsProposalDialog } from "./meeting-notes-panel";
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("existing meeting proposal review", () => {
  it("blocks unowned steps, lets staff uncheck them, and applies only checked proposals", async () => {
    const host = document.createElement("div"), root = createRoot(host), confirm = vi.fn(async (_proposals: MeetingNextStepProposal[]) => {});
    const proposals: MeetingNextStepProposal[] = [
      { id: "a", title: "Owned step", assigneeUserId: "host" },
      { id: "b", title: "Unowned step", assigneeUserId: null },
    ];
    await act(async () => root.render(<MeetingNextStepsProposalDialog inline open proposals={proposals} onOpenChange={() => {}} onConfirm={confirm} />));
    const apply = host.querySelector<HTMLButtonElement>('[data-testid="button-confirm-create-next-steps"]')!;
    expect(apply.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Apply proposal 2"]')!.click());
    expect(apply.disabled).toBe(false);
    await act(async () => apply.click());
    expect(confirm).toHaveBeenCalledWith([proposals[0]]);
    expect(host.querySelector<HTMLOptionElement>('option[value="reader"]')!.disabled).toBe(true);
    await act(async () => root.unmount());
  });
  it("updates the real owner ID rather than only a display name, and shows profile differences", async () => {
    const host = document.createElement("div"), root = createRoot(host), confirm = vi.fn(async (_proposals: MeetingNextStepProposal[]) => {});
    const proposals: MeetingNextStepProposal[] = [{
      id: "profile", kind: "person_update", title: "Update profile", assigneeUserId: "host",
      assignmentNeedsReview: true, field: "details", currentValue: "Current fact", newValue: "Current fact. New fact.", evidence: "New fact from source",
    }];
    await act(async () => root.render(<MeetingNextStepsProposalDialog inline open proposals={proposals} onOpenChange={() => {}} onConfirm={confirm} />));
    expect(host.textContent).toContain("Current fact →");
    expect(host.textContent).toContain("New fact from source");
    const select = host.querySelector<HTMLSelectElement>("select")!;
    await act(async () => { select.value = "researcher"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="button-confirm-create-next-steps"]')!.click());
    expect(confirm.mock.calls[0][0][0]).toMatchObject({ assigneeUserId: "researcher", assignmentNeedsReview: false });
    await act(async () => root.unmount());
  });
});
