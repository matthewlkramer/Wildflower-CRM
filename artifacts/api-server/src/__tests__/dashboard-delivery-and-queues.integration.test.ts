import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { db } from "@workspace/db";
import {
  users, people, organizations, peopleEntityRoles, emailMessages, emails,
  giftsAndPayments, giftAllocations, auditLog,
} from "@workspace/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import { recentEmailThreadsExpr, gmailIsDraft } from "../lib/emailDeliveryState";
import { personLastContactedExpr } from "../lib/contactLastContact";
import { opportunityFindingAmount, meetsOpportunityThreshold } from "../lib/fundraisingOpportunityAmount";

const auth = vi.hoisted(() => ({ id: `dashboard_delivery_${Date.now()}`, role: "team_member" }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: unknown }, _res: unknown, next: () => void) => {
    req.appUser = { ...auth }; next();
  },
}));
vi.mock("@clerk/express", () => ({ clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

describe("dashboard delivery and opportunity sizing", () => {
  it("uses Gmail DRAFT, never From or SENT alone, as the draft fact", () => {
    expect(gmailIsDraft(["DRAFT"])).toBe(true);
    expect(gmailIsDraft(["DRAFT", "SENT"])).toBe(true);
    expect(gmailIsDraft(["SENT"])).toBe(false);
    expect(gmailIsDraft()).toBe(false);
  });
  it("filters opportunity size, not unrelated news or gifts, and leaves unknown amounts unknown", () => {
    expect(opportunityFindingAmount("$50,000")).toBe(50000);
    expect(opportunityFindingAmount("$25k–$100k")).toBe(100000);
    expect(opportunityFindingAmount("up to $1 million")).toBe(1000000);
    expect(opportunityFindingAmount("not disclosed")).toBeNull();
    expect(meetsOpportunityThreshold({ category: "funding_opportunity", opportunityAmount: 49999 }, 50000)).toBe(false);
    expect(meetsOpportunityThreshold({ category: "funding_opportunity", opportunityAmount: 50000 }, 50000)).toBe(true);
    expect(meetsOpportunityThreshold({ category: "funding_opportunity", opportunityAmount: null }, 50000)).toBe(false);
    expect(meetsOpportunityThreshold({ category: "general_news", opportunityAmount: null }, 50000)).toBe(true);
    expect(meetsOpportunityThreshold({ category: "funding_opportunity", opportunityAmount: null })).toBe(true);
  });
});

const run = auth.id;
const ids = { person: `${run}_person`, government: `${run}_government`, family: `${run}_family`, other: `${run}_other` };
let server: Server;
let base = "";
const hasDatabase = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("test:test@localhost:5432/test");
const giftIds = ["government", "family", "sent", "dismissed"].map(suffix => `${run}_${suffix}_gift`);
const mailIds = ["incoming", "draft", "private", "outreach"].map(suffix => `${run}_${suffix}_mail`);

describe.skipIf(!hasDatabase)("dashboard metadata and queue routes", () => {
  beforeAll(async () => {
    await db.insert(users).values([
      { id: run, clerkId: run, email: `${run}@wildflowerschools.org`, role: "team_member" },
      { id: ids.other, clerkId: ids.other, email: `${ids.other}@wildflowerschools.org`, role: "team_member" },
    ]);
    await db.insert(organizations).values([
      { id: ids.government, name: "Ordinary public funder", entityType: "government", ownerUserId: run },
      { id: ids.family, name: "Government-sounding family foundation", entityType: "family_foundation", ownerUserId: run },
    ]);
    await db.insert(people).values({ id: ids.person, fullName: `Synthetic ${run}`, priority: "top", ownerUserId: run });
    await db.insert(emails).values({ id: `${run}_address`, personId: ids.person, email: `${run}@outside.example` });
    await db.insert(peopleEntityRoles).values({ id: `${run}_role`, personId: ids.person, entityType: "organization", organizationId: ids.family });
    await db.insert(emailMessages).values([
      { id: mailIds[0], gmailMessageId: mailIds[0], gmailThreadId: `${run}_thread`, mailboxUserId: run, direction: "received", fromEmail: `${run}@outside.example`, sentAt: new Date("2026-11-26T12:00:00Z"), matchedPersonIds: [ids.person], matchedOrganizationIds: [ids.family], subject: "Synthetic donor reply" },
      { id: mailIds[1], gmailMessageId: mailIds[1], gmailThreadId: `${run}_thread`, mailboxUserId: run, direction: "sent", isDraft: true, sentAt: new Date("2026-11-29T12:00:00Z"), matchedPersonIds: [ids.person], matchedOrganizationIds: [ids.family], subject: "Synthetic unsent reply" },
      { id: mailIds[2], gmailMessageId: mailIds[2], gmailThreadId: `${run}_private_thread`, mailboxUserId: ids.other, direction: "received", sentAt: new Date("2026-11-25T12:00:00Z"), matchedPersonIds: [ids.person], subject: "Private synthetic subject", isPrivate: true },
    ]);
    await db.insert(giftsAndPayments).values(giftIds.map((id, index) => ({
      id, organizationId: index === 0 ? ids.government : ids.family, name: "Direct payment",
      ownerUserId: run, amount: "25000", dateReceived: "2026-12-01",
      thankYouSentAt: index === 2 ? "2026-12-01" : null, thankYouNotNeeded: index === 3,
    })));
    await db.insert(giftAllocations).values(giftIds.map(id => ({ id: `${id}_allocation`, giftId: id, amount: "25000" })));
    const { default: app } = await import("../app");
    server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  }, 60_000);
  afterAll(async () => {
    auth.role = "team_member";
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await db.delete(auditLog).where(inArray(auditLog.entityId, giftIds));
    await db.delete(giftAllocations).where(inArray(giftAllocations.giftId, giftIds));
    await db.delete(giftsAndPayments).where(inArray(giftsAndPayments.id, giftIds));
    await db.delete(emailMessages).where(inArray(emailMessages.id, mailIds));
    await db.delete(emails).where(eq(emails.id, `${run}_address`));
    await db.delete(peopleEntityRoles).where(eq(peopleEntityRoles.id, `${run}_role`));
    await db.delete(people).where(eq(people.id, ids.person));
    await db.delete(organizations).where(inArray(organizations.id, [ids.government, ids.family]));
    await db.delete(users).where(inArray(users.id, [run, ids.other]));
  }, 30_000);
  it("shows a draft but keeps the underlying donor reply unanswered and excludes the draft from contact dates", async () => {
    const [row] = await db.select({
      threads: recentEmailThreadsExpr("matched_person_ids", sql.raw('"people"."id"'), run),
      contact: personLastContactedExpr(),
    }).from(people).where(eq(people.id, ids.person));
    expect(row.threads).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "Synthetic unsent reply", isDraft: true, awaitingReply: true }),
      expect.objectContaining({ subject: "Private email thread", awaitingReply: false }),
    ]));
    expect(String(row.contact)).toBe("2026-11-26");
    const [funder] = await db.select({
      threads: recentEmailThreadsExpr("matched_organization_ids", sql.raw('"organizations"."id"'), run),
    }).from(organizations).where(eq(organizations.id, ids.family));
    expect(funder.threads).toEqual(expect.arrayContaining([
      expect.objectContaining({ isDraft: true, awaitingReply: true }),
    ]));
    const response = await fetch(`${base}/email-messages?personId=${ids.person}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.find((m: { id: string }) => m.id === mailIds[1])).toMatchObject({ isDraft: true });
    expect(body.data.some((m: { id: string }) => m.id === mailIds[2])).toBe(false);
  });
  it("clears stale reply flags with real later outreach, including another thread, not by changing dates", async () => {
    await db.insert(emailMessages).values({
      id: mailIds[3], gmailMessageId: mailIds[3], gmailThreadId: `${run}_new_thread`, mailboxUserId: run,
      direction: "sent", toEmails: [`${run}@outside.example`], sentAt: new Date("2026-11-27T12:00:00Z"), matchedPersonIds: [ids.person], matchedOrganizationIds: [ids.family],
    });
    const [row] = await db.select({ threads: recentEmailThreadsExpr("matched_person_ids", sql.raw('"people"."id"'), run) })
      .from(people).where(eq(people.id, ids.person));
    expect(row.threads).toEqual(expect.arrayContaining([expect.objectContaining({ isDraft: true, awaitingReply: false })]));
    const [incoming] = await db.select().from(emailMessages).where(eq(emailMessages.id, mailIds[0]));
    expect(incoming.sentAt.toISOString()).toBe("2026-11-26T12:00:00.000Z");
    const response = await fetch(`${base}/top-priorities`);
    const body = await response.json();
    expect(body.individuals.find((p: { id: string }) => p.id === ids.person).organizations)
      .toEqual([{ organizationId: ids.family, organizationName: "Government-sounding family foundation" }]);
  });
  it("filters thank-yous by organization type, never name, and supports audited reversible dismissal without a sent date", async () => {
    const queue = async () => {
      const response = await fetch(`${base}/gifts-and-payments?needsThankYou=true&ownerUserId=${run}`);
      expect(response.status).toBe(200);
      return (await response.json()).data.map((gift: { id: string }) => gift.id);
    };
    expect(await queue()).toEqual([giftIds[1]]);
    const update = (needed: boolean) => fetch(`${base}/gifts-and-payments/${giftIds[1]}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thankYouNotNeeded: needed }),
    });
    auth.role = "read_only";
    expect((await update(true)).status).toBe(403);
    auth.role = "team_member";
    expect((await update(true)).status).toBe(200);
    expect(await queue()).toEqual([]);
    const [gift] = await db.select().from(giftsAndPayments).where(eq(giftsAndPayments.id, giftIds[1]));
    expect(gift.thankYouSentAt).toBeNull();
    expect(Number(gift.amount)).toBe(25000);
    expect((await db.select().from(auditLog).where(eq(auditLog.entityId, giftIds[1]))).length).toBeGreaterThan(0);
    expect((await update(false)).status).toBe(200);
    expect(await queue()).toEqual([giftIds[1]]);
  });
  it("validates threshold choices rather than accepting arbitrary values", async () => {
    expect((await fetch(`${base}/fundraising/brief?minimumOpportunityAmount=123`)).status).toBe(400);
  });
  it("keeps the reviewed legacy-draft repair idempotent and fails closed on ambiguous matches", async () => {
    const repair = readFileSync(new URL("../../../../lib/db/migrations/0291_reviewed_nancy_draft_correction.sql", import.meta.url), "utf8");
    await db.transaction(async tx => {
      await tx.execute(sql.raw(`CREATE TEMP TABLE people ON COMMIT DROP AS SELECT id,full_name,first_name,last_name FROM public.people WITH NO DATA;
        CREATE TEMP TABLE email_messages ON COMMIT DROP AS SELECT id,sent_at,direction,subject,matched_person_ids,is_draft FROM public.email_messages WITH NO DATA;`));
      await tx.execute(sql`INSERT INTO people(id,full_name) VALUES ('reviewed-fixture-person','Nancy Peretsman')`);
      await tx.execute(sql`INSERT INTO email_messages(id,sent_at,direction,subject,matched_person_ids,is_draft)
        VALUES ('reviewed-fixture-draft','2026-11-29 23:53:06+00','sent','Re: Checking back in',ARRAY['reviewed-fixture-person'],false)`);
      await tx.execute(sql.raw(repair));
      await tx.execute(sql.raw(repair));
      const result = await tx.execute<{ drafts: number }>(sql`SELECT count(*)::int AS drafts FROM email_messages WHERE is_draft`);
      expect(result.rows[0].drafts).toBe(1);
      await tx.execute(sql.raw("SAVEPOINT ambiguous_repair"));
      await tx.execute(sql`INSERT INTO email_messages SELECT 'ambiguous-fixture-copy',sent_at,direction,subject,matched_person_ids,false FROM email_messages`);
      await expect(tx.execute(sql.raw(repair))).rejects.toThrow();
      await tx.execute(sql.raw("ROLLBACK TO SAVEPOINT ambiguous_repair"));
      expect((await tx.execute<{ drafts: number }>(sql`SELECT count(*)::int AS drafts FROM email_messages WHERE is_draft`)).rows[0].drafts).toBe(1);
    });
  });
});
