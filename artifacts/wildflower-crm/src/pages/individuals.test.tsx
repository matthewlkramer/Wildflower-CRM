import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Individuals from "./individuals";

const state = vi.hoisted(() => ({
  params: {} as any, bulkIds: [] as string[], exportParams: {} as any,
  views: {} as any, update: vi.fn(), error: false,
  detailFail: false, mergeRecords: [] as any[],
}));
vi.mock("@workspace/api-client-react", async (original) => ({
  ...await original<any>(),
  useGetCurrentUser: () => ({ data: { id: "viewer", role: "admin" } }),
  useListUsers: () => ({ data: [] }),
  useListRegions: () => ({ data: { data: [] } }),
  useUpdatePerson: () => ({ mutateAsync: state.update, isPending: false }),
  getGetPersonQueryOptions: (id: string, options: any) => ({
    ...options.query, retry: false,
    queryFn: async () => {
      if (state.detailFail && id === "person-2") throw new Error("Unavailable");
      return { id, details: "Full detail" };
    },
  }),
  useListPeople: (params: any) => {
    state.params = params;
    const start = (params.page - 1) * params.limit;
    return {
      data: state.error ? undefined : {
        data: Array.from({ length: Math.min(params.limit, Math.max(0, 123 - start)) }, (_, i) => ({
          id: `person-${start + i}`, fullName: `Person ${start + i}`,
          deceased: false, anonymous: false, newsletter: false, unsubscribedToNewsletter: false,
          createdAt: "", updatedAt: "",
        })),
        pagination: { total: 123, page: params.page, limit: params.limit },
      }, isLoading: false, isError: state.error, error: state.error ? new Error("Request failed") : null,
    };
  },
}));
vi.mock("@/hooks/use-saved-views", () => ({
  useSavedViews: (options: any) => {
    state.views = options;
    return { views: [], activeId: null, pinnedId: null, isModified: false, currentUserId: "viewer", clearActive: vi.fn() };
  },
}));
vi.mock("@/components/conference-attendance-filter", () => ({ ConferenceAttendanceFilter: () => null }));
vi.mock("@/components/create-person-dialog", () => ({ CreatePersonDialog: () => null }));
vi.mock("@/components/merge-dialog", () => ({
  MergeDialog: (props: any) => { state.mergeRecords = props.records; return <div data-testid="merge-ready" />; },
}));
vi.mock("@/components/bulk-archive-dialog", () => ({ BulkArchiveDialog: () => null }));
vi.mock("@/components/bulk-edit-dialog", () => ({
  BulkEditDialog: (props: any) => { state.bulkIds = props.selectedIds; return null; },
}));
vi.mock("@/components/export-csv-dialog", () => ({
  ExportCsvDialog: (props: any) => { state.exportParams = props.filteredParams; return null; },
}));
vi.mock("@/components/entity-kanban", () => ({
  EntityKanban: (props: any) => <div data-testid="board">{props.rows.length}</div>,
  DraggableCard: () => null,
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement, client: QueryClient;
async function click(selector: string) {
  const node = host.querySelector<HTMLElement>(selector);
  expect(node, selector).not.toBeNull();
  await act(async () => node!.click());
}
// Rendering the real table under the full parallel regression suite is slower
// than an isolated run; don't mistake CPU contention for a paging failure.
describe("Individuals server-paged table", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    localStorage.clear(); sessionStorage.clear(); state.error = false; state.detailFail = false; state.mergeRecords = []; state.update.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><Individuals /></QueryClientProvider>));
  }, 20_000);
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear(); host.remove();
  }, 20_000);

  it("requests one trimmed page, preserves cross-page selection and resets paging when sorting", async () => {
    expect(state.params).toMatchObject({ page: 1, limit: 50, projection: "list" });
    await click('[data-testid="checkbox-select-person-0"]');
    await click('[aria-label="Go to next page"]');
    expect(state.params.page).toBe(2);
    await click('[data-testid="checkbox-select-person-50"]');
    expect(state.bulkIds).toEqual(["person-0", "person-50"]);
    expect(host.querySelector('[data-testid="row-person-person-0"]')).toBeNull();
    await click('[data-testid="sort-priorityTier"]');
    expect(state.params).toMatchObject({ page: 1, limit: 50, projection: "list", sortBy: "priorityTier", sortDirection: "asc" });
    await click('[data-testid="sort-priorityTier"]');
    expect(state.params.sortDirection).toBe("desc");
    expect(state.bulkIds).toEqual(["person-0", "person-50"]);
  });

  it("restores saved filters/sort to server parameters without changing export scope", async () => {
    await act(async () => state.views.apply({
      search: "", prioritySel: ["top"], sort: { key: "lifetimeGiving", dir: "desc" },
      connectionStatusSel: ["connected"],
    }));
    expect(state.params).toMatchObject({ page: 1, limit: 50, projection: "list", priority: ["top"], connectionStatus: ["connected"], sortBy: "lifetimeGiving", sortDirection: "desc" });
    expect(state.exportParams).toMatchObject({ priority: ["top"], connectionStatus: ["connected"] });
    expect(host.querySelector('a[href="/individuals/person-0"]')).not.toBeNull();
  });

  it("keeps the existing bounded Kanban request", async () => {
    await click('[aria-label="Switch to kanban view"]');
    expect(state.params).toMatchObject({ page: 1, limit: 500, projection: "list" });
    expect(state.params.sortBy).toBeUndefined();
    expect(host.querySelector('[data-testid="board"]')?.textContent).toBe("123");
  });

  it("edits only fields present in trimmed rows, without fetching full lists or overwriting details", async () => {
    const row = host.querySelector('[data-testid="row-person-person-0"]')!;
    await click('[data-testid="row-person-person-0"] td:nth-child(4)');
    const save = row.querySelector<HTMLElement>('[data-testid*="save"]');
    expect(save).not.toBeNull();
    await act(async () => save!.click());
    expect(state.update).toHaveBeenCalledWith({ id: "person-0", data: {
      priority: null, capacityRating: null, connectionStatus: null, enthusiasm: null,
    } });
    expect(state.params.limit).toBe(50);
  });

  it("clamps a stale saved page using the server total and shows request failures explicitly", async () => {
    await act(async () => root.unmount());
    sessionStorage.setItem("wf.list.people.page", "99");
    root = createRoot(host);
    await act(async () => root.render(<QueryClientProvider client={client}><Individuals /></QueryClientProvider>));
    expect(state.params.page).toBe(3);
    expect(host.querySelectorAll('[data-testid^="row-person-"]')).toHaveLength(23);
    state.error = true;
    await act(async () => root.render(<QueryClientProvider client={client}><Individuals /></QueryClientProvider>));
    expect(host.textContent).toContain("Request failed");
    expect(host.textContent).not.toContain("No people match");
  });

  it("does not open a partial merge when any selected detail fails to load", async () => {
    state.detailFail = true;
    for (const id of [0, 1, 2]) await click(`[data-testid="checkbox-select-person-${id}"]`);
    await click('[data-testid="button-bulk-merge"]');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(host.textContent).toContain("Could not load all selected people");
    expect(host.querySelector('[data-testid="merge-ready"]')).toBeNull();
    state.detailFail = false;
    const retry = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
    await act(async () => { retry.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(state.mergeRecords.map((r) => r.id)).toEqual(["person-0", "person-1", "person-2"]);
    expect(state.mergeRecords[0].details).toBe("Full detail");
  });
});
