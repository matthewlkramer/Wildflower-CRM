import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db } from "@workspace/db";
import { auditLog, calendarEvents, developmentAgenda, developmentAgendaTasks, meetingNextStepSettings, meetingNotes, people, tasks, users } from "@workspace/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createDevelopmentMeeting } from "../lib/developmentMeetings";
import { readFileSync } from "node:fs";

const state = vi.hoisted(() => ({ actor: "", role: "admin", proposals: [] as Record<string, unknown>[] }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: unknown }, _res: unknown, next: () => void) => {
    req.appUser = { id: state.actor, role: state.role, email: "meeting-process@example.test" }; next();
  },
}));
vi.mock("@workspace/integrations-anthropic-ai", () => ({
  anthropic: { messages: { create: vi.fn(async () => ({ content: [{ type: "text", text: JSON.stringify({ proposals: state.proposals }) }] })) } },
  withRateLimitRetry: (fn: () => unknown) => fn(),
}));
const prefix = `meeting-process-${process.pid}`;
const ownerId = `${prefix}-owner`, otherId = `${prefix}-other`, personId = `${prefix}-person`, noteId = `${prefix}-note`, eventId = `${prefix}-event`;
let base = "", server: Server;
let previousSetting: typeof meetingNextStepSettings.$inferSelect | undefined;
let agendaId = "";
async function request(path: string, body?: unknown, method = "POST") {
  const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}
describe("meeting proposal application and ownership", () => {
  beforeAll(async () => {
    state.actor = ownerId;
    await db.insert(users).values([
      { id: ownerId, clerkId: ownerId, email: `${ownerId}@example.test`, displayName: "Review Owner", role: "admin" },
      { id: otherId, clerkId: otherId, email: `${otherId}@example.test`, displayName: "Other Owner", role: "team_member" },
    ]);
    [previousSetting] = await db.select().from(meetingNextStepSettings).where(eq(meetingNextStepSettings.id, "singleton"));
    await db.insert(meetingNextStepSettings).values({ id: "singleton", assigneeUserId: ownerId })
      .onConflictDoUpdate({ target: meetingNextStepSettings.id, set: { assigneeUserId: ownerId } });
    await db.insert(people).values({ id: personId, fullName: "Synthetic Meeting Guest", details: "Original detail" });
    await db.insert(calendarEvents).values({ id: eventId, calendarUserId: ownerId, gcalCalendarId: "primary", gcalEventId: eventId,
      startAt: new Date("2026-11-01T12:00:00Z"), endAt: new Date("2026-11-01T13:00:00Z") });
    await db.insert(meetingNotes).values({ id: noteId, creatorUserId: ownerId, calendarEventId: eventId, personIds: [personId],
      meetingDate: new Date("2026-11-01T12:00:00Z"), manualNotes: "Original notes" });
    const router = (await import("../routes/meetingNotes")).default;
    const taskRouter = (await import("../routes/tasks")).default;
    const app = express(); app.use(express.json()); app.use(router); app.use(taskRouter);
    app.use((err: { status?: number; message: string }, _req: unknown, res: express.Response, _next: unknown) => res.status(err.status ?? 500).json({ error: err.message }));
    server = app.listen(0); await new Promise<void>(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (agendaId) { await db.delete(developmentAgendaTasks).where(inArray(developmentAgendaTasks.agendaItemId,
      db.select({ id: developmentAgenda.id }).from(developmentAgenda).where(eq(developmentAgenda.meetingId, agendaId))));
      await db.delete(developmentAgenda).where(eq(developmentAgenda.meetingId, agendaId)); }
    await db.delete(tasks).where(eq(tasks.sourceMeetingNoteId, noteId));
    await db.delete(auditLog).where(sql`${auditLog.entityId} LIKE ${prefix + "%"}`);
    await db.delete(meetingNotes).where(inArray(meetingNotes.id, [noteId, ...(agendaId ? [agendaId] : [])]));
    await db.delete(calendarEvents).where(eq(calendarEvents.id, eventId));
    await db.delete(people).where(eq(people.id, personId));
    if (previousSetting) await db.update(meetingNextStepSettings).set(previousSetting).where(eq(meetingNextStepSettings.id, "singleton"));
    else await db.delete(meetingNextStepSettings).where(eq(meetingNextStepSettings.id, "singleton"));
    await db.delete(users).where(inArray(users.id, [ownerId, otherId]));
  });
  let proposed: Record<string, unknown>[];
  it("previews unsaved notes without saving notes, tasks, profiles or drafts", async () => {
    state.proposals = [{ kind: "task", title: "Research enrollment", evidence: "Please research enrollment", requiresInformation: true }];
    const result = await request("/meeting-notes/process", { meetingNoteId: noteId, manualNotes: "Please research enrollment.", personIds: [personId] });
    expect(result.status).toBe(200);
    proposed = result.body.proposals;
    expect(proposed[0]).toMatchObject({ assigneeUserId: ownerId, assignmentNeedsReview: true });
    expect((await db.select().from(tasks).where(eq(tasks.sourceMeetingNoteId, noteId)))).toHaveLength(0);
    expect((await db.select().from(meetingNotes).where(eq(meetingNotes.id, noteId)))[0].manualNotes).toBe("Original notes");
    expect((await db.select().from(people).where(eq(people.id, personId)))[0].details).toBe("Original detail");
  });
  it("requires an owner and applies each selected task once, with provenance and audit", async () => {
    expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: [{ ...proposed[0], assigneeUserId: null }] })).status).toBe(400);
    for (let i = 0; i < 2; i++) expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: [proposed[0]] })).status).toBe(200);
    const rows = await db.select().from(tasks).where(eq(tasks.sourceMeetingNoteId, noteId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ assigneeUserId: ownerId, assignmentNeedsReview: true });
    expect(await db.select().from(auditLog).where(eq(auditLog.entityId, rows[0].id))).toHaveLength(1);
  });
  it("applies profile edits through the normal command and rejects stale or unsupported changes", async () => {
    const proposal = { id: `${prefix}-profile`, title: "Update profile", kind: "person_update", assigneeUserId: ownerId,
      targetId: personId, field: "details", currentValue: "Original detail", newValue: "Original detail. New office." };
    expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: [proposal] })).status).toBe(200);
    expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: [{ ...proposal, id: `${prefix}-stale`, newValue: "Wrong replacement" }] })).status).toBe(409);
    expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: [{ ...proposal, id: `${prefix}-invalid`, field: "anonymous", newValue: "true" }] })).status).toBe(400);
    expect((await db.select().from(people).where(eq(people.id, personId)))[0].details).toBe(proposal.newValue);
  });
  it("refuses private sources and read-only application", async () => {
    await db.update(calendarEvents).set({ isPrivate: true }).where(eq(calendarEvents.id, eventId));
    expect((await request("/meeting-notes/process", { meetingNoteId: noteId, manualNotes: "Please research enrollment." })).status).toBe(403);
    await db.update(calendarEvents).set({ isPrivate: false }).where(eq(calendarEvents.id, eventId));
    state.role = "read_only";
    expect((await request(`/meeting-notes/${noteId}/apply-next-steps`, { proposals: proposed })).status).toBe(403);
    state.role = "admin";
  });
  it("routes a cleared meeting owner back to the fallback, and quick reassignment clears the review flag", async () => {
    const [task] = await db.select().from(tasks).where(eq(tasks.sourceMeetingNoteId, noteId));
    let result = await request(`/tasks/${task.id}`, { assigneeUserId: null }, "PATCH");
    expect(result.body).toMatchObject({ assigneeUserId: ownerId, assignmentNeedsReview: true });
    result = await request(`/tasks/${task.id}`, { assigneeUserId: otherId }, "PATCH");
    expect(result.body).toMatchObject({ assigneeUserId: otherId, assignmentNeedsReview: false });
  });
  it("uses one slipping rule in task reads and idempotent weekly agenda population", async () => {
    const [task] = await db.select().from(tasks).where(eq(tasks.sourceMeetingNoteId, noteId));
    await db.update(tasks).set({ dueDate: null, createdAt: sql`now()-interval '8 days'` }).where(eq(tasks.id, task.id));
    const result = await request(`/tasks?assigneeUserId=${otherId}&slippingMeetingOnly=true`, undefined, "GET");
    expect(result.body.data.find((row: { id: string }) => row.id === task.id)).toMatchObject({ slippingMeetingStep: true });
    agendaId = await createDevelopmentMeeting("2099-02-02", ownerId, false);
    await createDevelopmentMeeting("2099-02-02", ownerId, false);
    const links = await db.select().from(developmentAgendaTasks).innerJoin(developmentAgenda,
      eq(developmentAgenda.id, developmentAgendaTasks.agendaItemId)).where(and(eq(developmentAgenda.meetingId, agendaId), eq(developmentAgendaTasks.taskId, task.id)));
    expect(links).toHaveLength(1);
    await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, task.id));
    const completed = await request(`/tasks?assigneeUserId=${otherId}&slippingMeetingOnly=true`, undefined, "GET");
    expect(completed.body.data.some((row: { id: string }) => row.id === task.id)).toBe(false);
  });
  it("rehearses the exact human backfill twice in isolated temporary tables, preserving assigned owners", async () => {
    const file = readFileSync(new URL("../../../../lib/db/migrations/0288_backfill_unassigned_meeting_steps.sql", import.meta.url), "utf8");
    await db.transaction(async tx => {
      // Temp tables shadow public only in this transaction; no other fixture or
      // development row can be swept by a whole-file backfill rehearsal.
      await tx.execute(sql.raw(["users", "meeting_next_step_settings", "calendar_events", "meeting_notes", "tasks", "audit_log"]
        .map(name => `CREATE TEMP TABLE ${name} (LIKE public.${name} INCLUDING ALL) ON COMMIT DROP;`).join("\n")));
      await tx.insert(users).values([
        { id: "fallback", clerkId: "fallback", email: "fallback@example.test", displayName: "Erica Cantoni", role: "team_member" },
        { id: "kept", clerkId: "kept", email: "kept@example.test", displayName: "Kept Owner", role: "team_member" },
      ]);
      await tx.insert(meetingNotes).values({ id: "backfill-note", creatorUserId: "kept", personIds: ["synthetic-person"], actionItems: [
        { title: "Previously promoted unassigned", promotedTaskId: "unassigned" },
        { title: "Already owned", promotedTaskId: "owned" },
        { title: "Pending unknown owner" },
      ] });
      await tx.insert(tasks).values([
        { id: "unassigned", title: "Previously promoted unassigned", createdByUserId: "kept" },
        { id: "owned", title: "Already owned", createdByUserId: "kept", assigneeUserId: "kept" },
      ]);
      await tx.execute(sql.raw(file));
      const once = await tx.select().from(tasks).orderBy(tasks.id);
      expect(once).toHaveLength(3);
      expect(once.find(t => t.id === "owned")).toMatchObject({ assigneeUserId: "kept", assignmentNeedsReview: false });
      expect(once.find(t => t.id === "unassigned")).toMatchObject({ assigneeUserId: "fallback", assignmentNeedsReview: true });
      const auditCount = (await tx.select().from(auditLog)).length;
      await tx.execute(sql.raw(file));
      expect(await tx.select().from(tasks).orderBy(tasks.id)).toEqual(once);
      expect((await tx.select().from(auditLog)).length).toBe(auditCount);
    });
  });
});
