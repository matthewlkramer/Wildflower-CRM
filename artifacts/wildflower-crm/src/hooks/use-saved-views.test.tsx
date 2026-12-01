import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery, useMutation } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSavedViews, type UseSavedViewsResult } from "./use-saved-views";

const state = vi.hoisted(() => ({
  userId: "alice", sessionId: "session-a", signedIn: true,
  calls: 0, fail: false,
  records: [] as any[],
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => ({ userId: state.userId, sessionId: state.sessionId, isLoaded: true, isSignedIn: state.signedIn }),
}));
vi.mock("@workspace/api-client-react", () => ({
  getListSavedViewsQueryKey: (params: unknown) => ["/api/saved-views", params],
  useGetCurrentUser: () => ({ data: { id: state.userId } }),
  useListSavedViews: (params: unknown, options: any) => useQuery({
    queryFn: async () => {
      state.calls++;
      if (state.fail) throw new Error("offline");
      return { data: state.records.filter((v) => v.visibility === "team" || v.creatorUserId === state.userId) };
    },
    ...options.query,
  }),
  useCreateSavedView: (options: any) => useMutation({
    mutationFn: async ({ data }: any) => {
      const row = { ...data, id: "created", creatorUserId: state.userId };
      state.records.push(row);
      return row;
    }, ...options.mutation,
  }),
  useUpdateSavedView: (options: any) => useMutation({
    mutationFn: async ({ id, data }: any) => {
      state.records = state.records.map((row) => row.id === id ? { ...row, ...data } : row);
      return state.records.find((row) => row.id === id);
    }, ...options.mutation,
  }),
  useDeleteSavedView: (options: any) => useMutation({
    mutationFn: async ({ id }: any) => { state.records = state.records.filter((row) => row.id !== id); },
    ...options.mutation,
  }),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let client: QueryClient;
let result: UseSavedViewsResult<any>;
let current: any;
const apply = vi.fn();
function Harness({ listKey = "individuals" }: { listKey?: string }) {
  result = useSavedViews({ listKey, current, apply, isDefault: (value) => !value.search });
  return <span>{result.views.map((v) => v.id).join(",")}</span>;
}
async function render(listKey = "individuals") {
  await act(async () => {
    root.render(<QueryClientProvider client={client}><Harness listKey={listKey} /></QueryClientProvider>);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}
async function remount(listKey = "individuals") {
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  await render(listKey);
}
describe("saved-view reuse and isolation", () => {
  beforeEach(() => {
    state.userId = "alice"; state.sessionId = "session-a"; state.signedIn = true;
    state.calls = 0; state.fail = false; current = {}; apply.mockReset();
    state.records = [
      { id: "private-a", name: "Mine", creatorUserId: "alice", visibility: "individual", state: { search: "name", sort: { key: "priorityTier", dir: "desc" } } },
      { id: "team", name: "Team", creatorUserId: "alice", visibility: "team", state: {} },
    ];
    localStorage.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear(); vi.restoreAllMocks();
  });

  it.each(["individuals", "funding-entities", "opportunities:all", "gifts"])("reuses %s after 61 seconds and refetches after five minutes", async (listKey) => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await render(listKey);
    expect(state.calls).toBe(1);
    clock += 61_000;
    await remount(listKey);
    expect(state.calls).toBe(1);
    clock += 240_000;
    await remount(listKey);
    expect(state.calls).toBe(2);
  });

  it("never reuses another account or session's private response", async () => {
    await render();
    expect(result.views.map((v) => v.id)).toContain("private-a");
    state.userId = "bob"; state.sessionId = "session-b";
    await render();
    expect(result.views.map((v) => v.id)).toEqual(["team"]);
    expect(state.calls).toBe(2);
    state.userId = "alice"; state.sessionId = "session-a-new";
    await render();
    expect(state.calls).toBe(3);
    state.signedIn = false; state.userId = ""; state.sessionId = "";
    await render();
    expect(result.views).toEqual([]);
    expect(state.calls).toBe(3);
  });

  it("restores a pinned sort/filter blob and preserves old null-default compatibility", async () => {
    localStorage.setItem("wfcrm.savedViews.pinned.alice.individuals", "private-a");
    await render();
    expect(apply).toHaveBeenCalledWith(state.records[0].state);
    current = { ...state.records[0].state, columns: null, filters: null };
    await render();
    expect(result.activeId).toBe("private-a");
    expect(result.isModified).toBe(false);
    state.userId = "bob"; state.sessionId = "b";
    await render();
    expect(result.pinnedId).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("invalidates immediately after create, update and delete despite freshness", async () => {
    await render();
    await act(async () => { await result.saveAs("New view", "individual"); });
    await render();
    expect(result.views.some((v) => v.id === "created")).toBe(true);
    current = { search: "changed" };
    await render();
    await act(async () => { await result.updateActive(); });
    await render();
    expect(result.views.find((v) => v.id === "created")?.state).toEqual(current);
    await act(async () => { await result.remove("created"); });
    await render();
    expect(result.views.some((v) => v.id === "created")).toBe(false);
    expect(state.calls).toBe(4);
  });

  it("does not discard a valid pinned ID on request failure", async () => {
    localStorage.setItem("wfcrm.savedViews.pinned.alice.individuals", "private-a");
    state.fail = true;
    await render();
    expect(result.pinnedId).toBe("private-a");
    expect(apply).not.toHaveBeenCalled();
  });

  it("migrates an old pinned preference only after its authorized list loads", async () => {
    localStorage.setItem("wfcrm.savedViews.pinned.individuals", "private-a");
    state.userId = "bob"; state.sessionId = "b";
    await render();
    expect(result.pinnedId).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    state.userId = "alice"; state.sessionId = "session-a";
    await render();
    expect(result.pinnedId).toBe("private-a");
    expect(apply).toHaveBeenCalledWith(state.records[0].state);
    expect(localStorage.getItem("wfcrm.savedViews.pinned.alice.individuals")).toBe("private-a");
    expect(localStorage.getItem("wfcrm.savedViews.pinned.individuals")).toBeNull();
  });
});
