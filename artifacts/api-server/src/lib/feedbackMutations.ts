import type { Request } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { appFeedback, db } from "@workspace/db";
import { isAdmin } from "./archive";
import { ActivityMutationError, auditActivityMutation, requireMutationActor, type MutationOrigin } from "./activityMutations";

export const FeedbackStatus = z.enum(["open", "in_progress", "resolved", "dismissed"]);
// Shared with the admin screen. MCP adds strict unknown-key rejection.
export const FeedbackUpdateFields = z.object({
  status: FeedbackStatus.optional(),
  adminNotes: z.string().trim().max(20_000).nullable().optional(),
});
export const UpdateFeedbackBody = FeedbackUpdateFields.refine(
  value => value.status !== undefined || value.adminNotes !== undefined,
  { message: "At least one feedback field must be updated." },
);

export function assertFeedbackAdmin(req: Request) {
  // Same server-side role predicate as requireAdmin on the feedback screen.
  if (!isAdmin(req)) throw new ActivityMutationError(403, "Admin role required.");
}

/** The UI and connector use one transition authority; history and edit commit together. */
export async function saveFeedback(req: Request, id: string, input: unknown, origin: MutationOrigin = "ui") {
  const body = UpdateFeedbackBody.parse(input);
  return db.transaction(async tx => {
    const actor = await requireMutationActor(tx, req, origin);
    assertFeedbackAdmin(req);
    const [current] = await tx.select().from(appFeedback).where(eq(appFeedback.id, id)).for("update");
    if (!current) throw new ActivityMutationError(404, "Feedback item not found.");
    const nextStatus = body.status ?? current.status;
    const terminal = nextStatus === "resolved" || nextStatus === "dismissed";
    const [row] = await tx.update(appFeedback).set({
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.adminNotes !== undefined ? { adminNotes: body.adminNotes } : {}),
      resolvedByUserId: terminal ? actor.id : null,
      resolvedAt: terminal ? new Date() : null,
      updatedAt: new Date(),
    }).where(eq(appFeedback.id, id)).returning();
    // Audit only changed review fields, not original report/context/fingerprint.
    const review = (r: typeof row) => ({
      id: r.id, status: r.status, adminNotes: r.adminNotes,
      resolvedByUserId: r.resolvedByUserId, resolvedAt: r.resolvedAt,
    });
    await auditActivityMutation(tx, req, origin, "app_feedback", review(current), review(row), undefined, "update_feedback");
    return row;
  });
}
