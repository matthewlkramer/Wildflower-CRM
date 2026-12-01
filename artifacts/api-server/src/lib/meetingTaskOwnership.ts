import { db } from "@workspace/db";
import { meetingNextStepSettings, tasks, users } from "@workspace/db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ActivityMutationError } from "./activityMutations";

export type MeetingTaskTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<MeetingTaskTx, "select">;
const writableRoles = ["admin", "team_member", "finance"] as const;

export async function requireMeetingOwner(tx: Reader, id: string) {
  const [user] = await tx.select().from(users).where(and(eq(users.id, id),
    isNull(users.archivedAt), inArray(users.role, [...writableRoles])));
  if (!user) throw new ActivityMutationError(400, "Choose an active team member as next-step owner.");
  return user;
}

/** The default is a product policy, not a hard-coded account ID. Ambiguity fails closed. */
export async function meetingFallbackOwner(tx: Reader = db) {
  const [setting] = await tx.select().from(meetingNextStepSettings).where(eq(meetingNextStepSettings.id, "singleton"));
  if (setting) return requireMeetingOwner(tx, setting.assigneeUserId);
  const matches = await tx.select().from(users).where(and(isNull(users.archivedAt),
    inArray(users.role, [...writableRoles]), sql`lower(trim(coalesce(nullif(${users.displayName}, ''), concat_ws(' ', ${users.firstName}, ${users.lastName})))) = 'erica cantoni'`)).limit(2);
  if (matches.length !== 1) throw new ActivityMutationError(409, 'Set "Unassigned next steps go to" to one active team member in Admin.');
  return matches[0];
}

export async function resolveMeetingOwner(tx: Reader, id?: string | null, name?: string | null) {
  if (id) return { user: await requireMeetingOwner(tx, id), assignmentNeedsReview: false };
  if (name?.trim()) {
    const matches = await tx.select().from(users).where(and(isNull(users.archivedAt),
      inArray(users.role, [...writableRoles]),
      sql`lower(trim(coalesce(nullif(${users.displayName}, ''), concat_ws(' ', ${users.firstName}, ${users.lastName})))) = ${name.trim().toLowerCase()}`)).limit(2);
    if (matches.length === 1) return { user: matches[0], assignmentNeedsReview: false };
  }
  return { user: await meetingFallbackOwner(tx), assignmentNeedsReview: true };
}

/** Single SQL authority, used by task reads and weekly agenda inclusion. Chicago dates match task due-date semantics. */
export function slippingMeetingStepSql() {
  return sql<boolean>`(${tasks.sourceMeetingNoteId} IS NOT NULL
    AND ${tasks.status} IN ('open', 'waiting')
    AND ((${tasks.dueDate} IS NOT NULL AND ${tasks.dueDate} < (now() AT TIME ZONE 'America/Chicago')::date)
      OR (${tasks.dueDate} IS NULL AND ${tasks.createdAt} <= now() - interval '7 days')))`;
}
