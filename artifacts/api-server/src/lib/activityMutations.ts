import type { Request } from "express";
import { db } from "@workspace/db";
import { interactions, tasks, users } from "@workspace/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { CreateTaskBody, UpdateTaskBody, CreateInteractionBody, UpdateInteractionBody } from "@workspace/api-zod";
import { getAppUser } from "./appRequest";
import { diffChanges, recordAudit } from "./audit";
import { newId } from "./helpers";

export type MutationOrigin = "ui" | "chief-of-staff";
export class ActivityMutationError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

/** Connector edits may replace values, but never clear fields or remove links.
 * UI edits retain their existing semantics. No user-supplied route/method/SQL.
 */
export function guardConnectorEdit(body: Record<string, unknown>, before?: Record<string, unknown>) {
  if (!Object.keys(body).length) throw new ActivityMutationError(400, "Empty edits are not permitted.");
  for (const [key, value] of Object.entries(body)) {
    if (value === null || value === undefined ||
      (typeof value === "string" && (!value.trim() || value.length > 40_000)) ||
      (Array.isArray(value) && (!value.length || value.length > 100 ||
        value.some(v => typeof v !== "string" || !v.trim() || v.length > 300)))) {
      throw new ActivityMutationError(400, "Clearing fields or links is not permitted.");
    }
    if (Array.isArray(value) && Array.isArray(before?.[key]) &&
      (before[key] as unknown[]).some(v => !value.includes(v))) {
      throw new ActivityMutationError(400, "Removing existing links is not permitted.");
    }
  }
  if (body.status === "cancelled") throw new ActivityMutationError(400, "Use open, waiting or done; cancellation is not exposed.");
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function actor(tx: Tx, req: Request, origin: MutationOrigin) {
  const user = getAppUser(req);
  if (!user) throw new ActivityMutationError(401, "Authentication required.");
  // Revalidate access on every machine mutation, not just the cached resolver.
  if (origin === "chief-of-staff") {
    const [active] = await tx.select().from(users).where(and(eq(users.id, user.id), isNull(users.archivedAt)));
    if (!active || active.email.toLowerCase() !== "matthew.kramer@wildflowerschools.org" ||
      !["admin", "team_member"].includes(active.role)) {
      throw new ActivityMutationError(403, "Configured Matt team user is unavailable.");
    }
  }
  return user;
}
async function audit(tx: Tx, req: Request, origin: MutationOrigin, entityType: string,
  before: Record<string, unknown> | undefined, row: Record<string, unknown>) {
  const changes = diffChanges(before, row, Object.keys(row).filter(k => !["updatedAt", "createdAt"].includes(k)));
  await recordAudit(tx, req, {
    action: before ? "update" : "create", entityType, entityId: String(row.id),
    summary: `${before ? "Updated" : "Created"} ${entityType}${origin === "chief-of-staff" ? " through chief-of-staff connector" : ""}`,
    changes, metadata: { source: origin, tool: origin === "chief-of-staff" ? `${before ? "update" : "create"}_${entityType === "task" ? "action_item" : "logged_contact"}` : null },
  });
}

/** Shared by the session UI and MCP; mutation + field-level history are atomic. */
export async function saveActivityTask(req: Request, input: unknown, id?: string, origin: MutationOrigin = "ui") {
  const body = id ? UpdateTaskBody.parse(input) : CreateTaskBody.parse(input);
  return db.transaction(async tx => {
    const user = await actor(tx, req, origin);
    const before = id ? (await tx.select().from(tasks).where(eq(tasks.id, id)).for("update"))[0] : undefined;
    if (id && !before) throw new ActivityMutationError(404, "Task not found.");
    if (origin === "chief-of-staff") guardConnectorEdit(body, before);
    const completedAt = body.status === "done"
      ? (before?.status === "done" ? before.completedAt : new Date())
      : body.status ? null : before?.completedAt ?? null;
    const [row] = id
      ? await tx.update(tasks).set({ ...body, completedAt, updatedAt: new Date() }).where(eq(tasks.id, id)).returning()
      : await tx.insert(tasks).values({ ...CreateTaskBody.parse(body), id: newId(), createdByUserId: user.id, completedAt }).returning();
    await audit(tx, req, origin, "task", before, row);
    return row;
  });
}

export async function saveActivityInteraction(req: Request, input: unknown, id?: string, origin: MutationOrigin = "ui") {
  const body = id ? UpdateInteractionBody.parse(input) : CreateInteractionBody.parse(input);
  return db.transaction(async tx => {
    await actor(tx, req, origin);
    const before = id ? (await tx.select().from(interactions).where(eq(interactions.id, id)).for("update"))[0] : undefined;
    if (id && (!before || (origin === "chief-of-staff" && before.archivedAt))) throw new ActivityMutationError(404, "Contact not found.");
    if (origin === "chief-of-staff") guardConnectorEdit(body, before);
    const { occurredAt, ...rest } = body;
    const [row] = id
      ? await tx.update(interactions).set({ ...rest, ...(occurredAt !== undefined ? { occurredAt: new Date(occurredAt) } : {}), updatedAt: new Date() }).where(eq(interactions.id, id)).returning()
      : await tx.insert(interactions).values({ ...CreateInteractionBody.parse(body), id: newId(), occurredAt: new Date(occurredAt!) }).returning();
    await audit(tx, req, origin, "interaction", before, row);
    return row;
  });
}
