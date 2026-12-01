import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db, pool, people, users, savedViews, regions, organizations, peopleEntityRoles, giftsAndPayments, opportunitiesAndPledges, conferenceTypes, conferenceEvents, conferenceAttendance } from "@workspace/db";
import { eq, like } from "drizzle-orm";
import { regionDisplayName, userDisplayName } from "@workspace/api-zod";

const fixture = vi.hoisted(() => ({ user: "list_perf_user", other: "list_perf_other" }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => {
    req.appUser = { id: req.headers["x-test-user"] ?? fixture.user, role: req.headers["x-test-role"] ?? "admin" };
    next();
  },
}));
import peopleRouter from "../routes/people";
import savedViewsRouter from "../routes/savedViews";

const prefix = "isolated_list_perf_";
const orderPrefix = "isolated_order_";
let server: Server;
let base: string;
let responseMetrics = { handlerBeforeJsonMs: 0, jsonAndSendMs: 0 };
async function request(path: string, user = fixture.user) {
  const start = performance.now();
  const response = await fetch(`${base}${path}`, { headers: { "x-test-user": user } });
  const text = await response.text();
  expect(response.status, text.slice(0, 200)).toBe(200);
  return { body: JSON.parse(text), bytes: Buffer.byteLength(text), ms: performance.now() - start };
}

describe("people list performance and compatibility", () => {
  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) throw new Error("Requires isolated test database");
    for (const id of [fixture.user, fixture.other]) {
      await db.insert(users).values({ id, clerkId: id, email: `${id}@example.invalid`, displayName: id === fixture.user ? "Zulu" : "Alpha" });
    }
    for (let start = 0; start < 3214; start += 200) {
      await db.insert(people).values(Array.from({ length: Math.min(200, 3214 - start) }, (_, j) => ({
        id: `${prefix}${String(start + j).padStart(5, "0")}`,
        fullName: `${prefix}${String(Math.floor((3213 - start - j) / 2)).padStart(5, "0")}`,
        details: "Synthetic benchmark notes. ".repeat(12),
        ownerUserId: fixture.user,
        priority: (start + j) % 3 === 0 ? "top" as const : "low" as const,
        newsletter: (start + j) % 2 === 0,
      })));
    }
    await db.insert(savedViews).values([
      { id: `${prefix}team`, listKey: prefix, name: "Team", visibility: "team", creatorUserId: fixture.user, state: { sort: { key: "priorityTier", dir: "desc" } } },
      { id: `${prefix}private`, listKey: prefix, name: "Private", visibility: "individual", creatorUserId: fixture.user, state: {} },
    ]);
    await db.insert(regions).values([
      { id: `${orderPrefix}r1`, name: "Zulu", displayPath: "United States, Zulu", type: "state" },
      { id: `${orderPrefix}r2`, name: "Alpha", displayPath: "United States, Alpha", type: "state" },
    ]);
    await db.insert(organizations).values({ id: `${orderPrefix}org`, name: "Synthetic affiliation", anonymous: true });
    await db.insert(people).values(Array.from({ length: 123 }, (_, i) => ({
      id: `${orderPrefix}${String(i).padStart(3, "0")}`,
      fullName: `${orderPrefix}${String(Math.floor((122 - i) / 2)).padStart(3, "0")}`,
      nickname: i % 7 === 0 ? "Preferred" : null,
      lastName: i % 7 === 0 ? `${orderPrefix}${i}` : null,
      deceased: i % 7 === 0, anonymous: i % 9 === 0,
      ownerUserId: i % 3 === 0 ? null : i % 3 === 1 ? fixture.user : fixture.other,
      currentHomeRegionId: i % 3 === 0 ? null : `${orderPrefix}r${i % 3}`,
      regionIds: i % 2 === 0 ? [`${orderPrefix}r1`] : [],
      capacityRating: (["tier_1k_10k", null, "tier_1m_plus", "tier_50k_250k"] as const)[i % 4],
      priority: (["top", "high", null, "medium", "low"] as const)[i % 5],
      connectionStatus: (["connected", "no_connection", null, "have_a_connector"] as const)[i % 4],
      enthusiasm: (["7-advocate", "1-hostile", null, "5-warm"] as const)[i % 4],
      newsletter: i % 2 === 0, unsubscribedToNewsletter: i % 5 === 0,
      lastContacted: i % 3 ? `2026-01-${String(i % 28 + 1).padStart(2, "0")}` : null,
      details: "Full detail must only load on demand",
    })));
    await db.insert(people).values({ id: `${orderPrefix}archived`, fullName: `${orderPrefix}archived`, archivedAt: new Date() });
    await db.insert(conferenceTypes).values({ id: `${orderPrefix}conference`, displayName: `${orderPrefix}conference` });
    await db.insert(conferenceEvents).values({ id: `${orderPrefix}event`, conferenceTypeId: `${orderPrefix}conference`, year: 2026 });
    await db.insert(conferenceAttendance).values({ id: `${orderPrefix}attendance`, conferenceEventId: `${orderPrefix}event`, personId: `${orderPrefix}003` });
    for (const i of [0, 3, 20, 76]) {
      const personId = `${orderPrefix}${String(i).padStart(3, "0")}`;
      await db.insert(peopleEntityRoles).values({ id: `${orderPrefix}role${i}`, personId, organizationId: `${orderPrefix}org`, entityType: "organization", current: "current", connection: "principal" });
      await db.insert(giftsAndPayments).values({ id: `${orderPrefix}gift${i}`, individualGiverPersonId: personId, amount: String(i + 10), dateReceived: `2026-02-${String(i % 28 + 1).padStart(2, "0")}` });
      await db.insert(opportunitiesAndPledges).values({ id: `${orderPrefix}opp${i}`, individualGiverPersonId: personId, status: "open" });
    }
    const app = express();
    app.use((_req, res, next) => {
      const start = performance.now();
      const json = res.json.bind(res);
      res.json = (body) => {
        const handlerBeforeJsonMs = performance.now() - start;
        const serializeStart = performance.now();
        const result = json(body);
        responseMetrics = { handlerBeforeJsonMs, jsonAndSendMs: performance.now() - serializeStart };
        return result;
      };
      next();
    });
    app.use(express.json(), peopleRouter, savedViewsRouter);
    app.use((err: Error, _req: any, res: any, _next: any) => res.status(500).json({ message: err.message }));
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await db.delete(savedViews).where(like(savedViews.id, `${prefix}%`));
    await db.delete(conferenceEvents).where(like(conferenceEvents.id, `${orderPrefix}%`));
    await db.delete(conferenceTypes).where(like(conferenceTypes.id, `${orderPrefix}%`));
    await db.delete(opportunitiesAndPledges).where(like(opportunitiesAndPledges.id, `${orderPrefix}%`));
    await db.delete(giftsAndPayments).where(like(giftsAndPayments.id, `${orderPrefix}%`));
    await db.delete(peopleEntityRoles).where(like(peopleEntityRoles.id, `${orderPrefix}%`));
    await db.delete(people).where(like(people.id, `${orderPrefix}%`));
    await db.delete(organizations).where(like(organizations.id, `${orderPrefix}%`));
    await db.delete(regions).where(like(regions.id, `${orderPrefix}%`));
    await db.delete(people).where(like(people.id, `${prefix}%`));
    for (const id of [fixture.user, fixture.other]) await db.delete(users).where(eq(users.id, id));
  });

  it("records repeatable HTTP timings without constituent data", async () => {
    const originalQuery = pool.query.bind(pool) as (...args: any[]) => Promise<unknown>;
    const sqlSpans: number[] = [];
    const querySpy = vi.spyOn(pool, "query").mockImplementation(((...args: any[]) => {
      const start = performance.now();
      return originalQuery(...args).finally(() => sqlSpans.push(performance.now() - start));
    }) as typeof pool.query);
    const paths = {
      legacy: `/people?search=${prefix}&limit=10000`,
      legacyPage: `/people?search=${prefix}&limit=50`,
      bounded: `/people?search=${prefix}&limit=50&projection=list&sortBy=priorityTier&sortDirection=desc`,
      boundedGiving: `/people?search=${prefix}&limit=50&projection=list&sortBy=lifetimeGiving&sortDirection=desc`,
      boundedContact: `/people?search=${prefix}&limit=50&projection=list&sortBy=lastContacted&sortDirection=desc`,
      savedViews: `/saved-views?listKey=${prefix}`,
    };
    try {
      for (const [label, path] of Object.entries(paths)) {
        await request(path); // warm-up
        const samples = [];
        for (let i = 0; i < 5; i++) {
          sqlSpans.length = 0;
          const r = await request(path);
          samples.push({
            ms: Number(r.ms.toFixed(2)), bytes: r.bytes, rows: r.body.data.length,
            handlerMs: Number(responseMetrics.handlerBeforeJsonMs.toFixed(2)),
            jsonAndSendMs: Number(responseMetrics.jsonAndSendMs.toFixed(2)),
            longestSqlMs: Number(Math.max(...sqlSpans).toFixed(2)), sqlQueries: sqlSpans.length,
          });
        }
        console.info("ISOLATED_LIST_BENCHMARK", JSON.stringify({ label, samples }));
      }
    } finally { querySpy.mockRestore(); }
  }, 120_000);

  it("sorts every supported column across the complete matching dataset before paging", async () => {
    const all = (await request(`/people?search=${orderPrefix}&limit=500`)).body.data;
    const regionRows = await db.select().from(regions);
    const byRegion = new Map(regionRows.map((r) => [r.id, r]));
    const regionLabels = new Map(regionRows.map((r) => [r.id, regionDisplayName(r, byRegion)]));
    const userRows = await db.select().from(users);
    const userLabels = new Map(userRows.map((r) => [r.id, userDisplayName(r).toLowerCase()]));
    const keys: Record<string, (r: any) => any> = {
      name: (r) => r.nickname ? `${r.nickname} ${r.lastName ?? ""}`.trim().toLowerCase() : r.fullName.toLowerCase(),
      priority: (r) => r.priority === "top" ? 1 : 0,
      status: (r) => Number(r.deceased),
      region: (r) => regionLabels.get(r.currentHomeRegionId) ?? null,
      capacity: (r) => r.capacityRating == null ? null : ["tier_1k_10k", "tier_10k_50k", "tier_50k_250k", "tier_250k_1m", "tier_1m_plus"].indexOf(r.capacityRating),
      priorityTier: (r) => ({ top: 4, high: 3, medium: 2, low: 1 })[r.priority as "top"] ?? null,
      lastContacted: (r) => r.lastContacted,
      lifetimeGiving: (r) => Number(r.lifetimeGiving),
      lastGift: (r) => r.mostRecentGiftDate,
      openAsks: (r) => r.openOpportunityCount,
      activeFunders: (r) => r.activeOrganizationNames?.length || null,
      connectionStatus: (r) => r.connectionStatus,
      enthusiasm: (r) => r.enthusiasm,
      newsletter: (r) => r.unsubscribedToNewsletter ? 0 : r.newsletter ? 2 : 1,
      owner: (r) => userLabels.get(r.ownerUserId) ?? null,
    };
    expect(all).toHaveLength(123);
    for (const [key, value] of Object.entries(keys)) {
      for (const direction of ["asc", "desc"]) {
        const expected = [...all].sort((a, b) => {
          const x = value(a), y = value(b);
          const order = x == null && y == null ? 0 : x == null ? 1 : y == null ? -1
            : (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en", { sensitivity: "base" })) * (direction === "asc" ? 1 : -1);
          return order || a.id.localeCompare(b.id);
        }).map((r) => r.id);
        const ids: string[] = [];
        for (const page of [1, 2, 3]) {
          const r = await request(`/people?search=${orderPrefix}&projection=list&limit=50&page=${page}&sortBy=${key}&sortDirection=${direction}`);
          expect(r.body.pagination.total).toBe(123);
          expect(r.body.data.length).toBe(page === 3 ? 23 : 50);
          ids.push(...r.body.data.map((row: any) => row.id));
        }
        expect(ids, `${key} ${direction}`).toEqual(expected);
      }
    }
  }, 120_000);

  it("caps projections, preserves detail reads and exports all filtered rows", async () => {
    const page = await request(`/people?search=${prefix}&projection=list&limit=10000&page=2`);
    expect(page.body.data).toHaveLength(500);
    expect(page.body.pagination).toEqual({ limit: 500, page: 2, total: 3214 });
    expect(page.body.data[0]).not.toHaveProperty("details");
    expect(page.body.data[0]).not.toHaveProperty("aboutMe");
    const detail = await request(`/people/${prefix}00000`);
    expect(detail.body.details).toContain("Synthetic benchmark notes");
    const csv = await fetch(`${base}/people/export.csv?search=${prefix}&projection=list&limit=50&priority=top`);
    expect(csv.status).toBe(200);
    const text = await csv.text();
    expect(text.split("\n").filter(Boolean)).toHaveLength(1073); // header + 1,072 matching rows
    const filtered = await request(`/people?search=${prefix}&projection=list&limit=50&priority=top&newsletterStatus=subscribed&sortBy=priorityTier&sortDirection=desc`);
    expect(filtered.body.pagination.total).toBe(536);
    expect(filtered.body.data.every((r: any) => r.priority === "top" && r.newsletter)).toBe(true);
  });

  it("applies all existing scalar, array and presence filters before paging", async () => {
    const all = (await request(`/people?search=${orderPrefix}&limit=500`)).body.data;
    const checks: [string, (row: any) => boolean][] = [
      ["deceased=false", (r) => !r.deceased],
      ["deceased=true", (r) => r.deceased],
      ["capacityRating=tier_1k_10k,tier_1m_plus", (r) => ["tier_1k_10k", "tier_1m_plus"].includes(r.capacityRating)],
      ["connectionStatus=connected", (r) => r.connectionStatus === "connected"],
      ["enthusiasm=7-advocate", (r) => r.enthusiasm === "7-advocate"],
      [`ownerUserId=${fixture.user}`, (r) => r.ownerUserId === fixture.user],
      ["priority=top,high", (r) => ["top", "high"].includes(r.priority)],
      [`regionId=${orderPrefix}r1`, (r) => r.currentHomeRegionId === `${orderPrefix}r1`],
      [`regionIds=${orderPrefix}r1`, (r) => r.regionIds?.includes(`${orderPrefix}r1`)],
      [`conferenceTypeId=${orderPrefix}conference`, (r) => r.id === `${orderPrefix}003`],
      [`conferenceEventId=${orderPrefix}event`, (r) => r.id === `${orderPrefix}003`],
      ["showFoundationPartners=false", () => true],
      ["newsletterStatus=unsubscribed", (r) => r.unsubscribedToNewsletter],
      ["newsletterStatus=subscribed", (r) => r.newsletter && !r.unsubscribedToNewsletter],
      ["newsletterStatus=not_subscribed", (r) => !r.newsletter && !r.unsubscribedToNewsletter],
      ["lifetimeGivingPresence=has", (r) => Number(r.lifetimeGiving) > 0],
      ["lifetimeGivingPresence=blank", (r) => Number(r.lifetimeGiving) <= 0],
      ["lastGiftPresence=has", (r) => r.mostRecentGiftDate != null],
      ["lastGiftPresence=blank", (r) => r.mostRecentGiftDate == null],
      ["openAsksPresence=has", (r) => r.openOpportunityCount > 0],
      ["openAsksPresence=blank", (r) => r.openOpportunityCount === 0],
      ["activeAffiliationPresence=has", (r) => !!r.activeOrganizationNames?.length],
      ["activeAffiliationPresence=blank", (r) => !r.activeOrganizationNames?.length],
      ["lastContactedPresence=has", (r) => r.lastContacted != null],
      ["lastContactedPresence=blank", (r) => r.lastContacted == null],
    ];
    for (const [query, predicate] of checks) {
      const response = await request(`/people?search=${orderPrefix}&${query}&projection=list&limit=7&sortBy=name&page=2`);
      const expected = all.filter(predicate);
      expect(response.body.pagination.total, query).toBe(expected.length);
      expect(response.body.data.every(predicate), query).toBe(true);
      expect(response.body.data.length, query).toBe(Math.max(0, Math.min(7, expected.length - 7)));
    }
    const archived = await request(`/people?search=${orderPrefix}&includeArchived=true&projection=list&limit=500`);
    expect(archived.body.pagination.total).toBe(124);
    expect(archived.body.data.some((r: any) => r.id === `${orderPrefix}archived`)).toBe(true);
  });

  it("rejects unknown sorts and orders anonymous names by their visible label for non-owners", async () => {
    expect((await fetch(`${base}/people?sortBy=details`)).status).toBe(400);
    const response = await fetch(`${base}/people?search=${orderPrefix}&projection=list&sortBy=name&sortDirection=asc&limit=500`, {
      headers: { "x-test-role": "team_member", "x-test-user": fixture.other },
    });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const anonymous = data.filter((r: any) => r.anonymous && r.ownerUserId !== fixture.other);
    expect(data.slice(0, anonymous.length).map((r: any) => r.id)).toEqual(anonymous.map((r: any) => r.id).sort());
    expect(data.find((r: any) => r.activeOrganizationNames?.length)?.activeOrganizationNames).toEqual(["Anonymous"]);
    const end = await request(`/people?search=${orderPrefix}&projection=list&sortBy=name&limit=50&page=4`);
    expect(end.body.data).toEqual([]);
    expect(end.body.pagination.total).toBe(123);
  });

  it("does not expose private views across users and enforces creator-only writes", async () => {
    const own = await request(`/saved-views?listKey=${prefix}`);
    expect(own.body.data).toHaveLength(2);
    const other = await request(`/saved-views?listKey=${prefix}`, fixture.other);
    expect(other.body.data.map((v: any) => v.id)).toEqual([`${prefix}team`]);
    for (const method of ["PATCH", "DELETE"]) {
      const response = await fetch(`${base}/saved-views/${prefix}team`, {
        method, headers: { "x-test-user": fixture.other, "content-type": "application/json" }, body: method === "PATCH" ? JSON.stringify({ name: "No" }) : undefined,
      });
      expect(response.status).toBe(403);
    }
  });
});
