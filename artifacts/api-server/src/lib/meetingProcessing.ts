import type { Request, Response } from "express";
import { db } from "@workspace/db";
import { calendarEvents, emails, meetingNotes, organizations, people, users, type MeetingActionItem, type MeetingNote } from "@workspace/db/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { getAppUser } from "./appRequest";
import { ActivityMutationError, auditActivityMutation, saveActivityTaskInTransaction } from "./activityMutations";
import { canSeeIdentity } from "./identityVisibility";
import { generateMeetingNextSteps, meetingProfileFields, type MeetingProcessingContext } from "./generateMeetingNextSteps";
import { meetingRelationshipContext, savedMeetingSource, type MeetingLinks } from "./meetingAnalysis";
import { resolveMeetingOwner } from "./meetingTaskOwnership";
import { updatePersonCommand } from "../routes/people";
import { updateOrganizationCommand } from "../routes/organizations";

type Actor = { id: string; role: string };

export async function requireProcessableMeeting(note: Pick<MeetingNote, "calendarEventId">) {
  if (note.calendarEventId) {
    const [event] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, note.calendarEventId));
    // Deliberately exclude private meetings even for their owner.
    if (!event || event.isPrivate) throw new ActivityMutationError(403, "Private meeting sources cannot be processed.");
  }
}

export async function buildMeetingProposals(
  note: MeetingLinks & { id?: string; creatorUserId: string; meetingDate: Date; calendarEventId?: string | null },
  source: string, actor: Actor,
): Promise<MeetingActionItem[]> {
  await requireProcessableMeeting({ calendarEventId: note.calendarEventId ?? null });
  const profiles: MeetingProcessingContext["profiles"] = [];
  for (const [table, ids, kind] of [
    [people, note.personIds ?? [], "person_update"],
    [organizations, note.organizationIds ?? [], "organization_update"],
  ] as const) {
    if (!ids.length) continue;
    const rows = await db.select().from(table).where(and(inArray(table.id, [...ids]), isNull(table.archivedAt))).limit(100);
    for (const row of rows) {
      if (!canSeeIdentity(row, actor)) continue;
      const fields = Object.fromEntries(meetingProfileFields[kind].map(field => [field, (row as unknown as Record<string, string | null>)[field] ?? null]));
      profiles.push({ id: row.id, kind, name: "fullName" in row ? row.fullName ?? "" : row.name, fields });
    }
  }
  const team = await db.select().from(users).where(and(isNull(users.archivedAt), inArray(users.role, ["admin", "team_member", "finance"])));
  let host = note.creatorUserId;
  if (note.calendarEventId) {
    const [event] = await db.select({ owner: calendarEvents.calendarUserId }).from(calendarEvents).where(eq(calendarEvents.id, note.calendarEventId));
    host = event?.owner ?? host;
  }
  const owner = await resolveMeetingOwner(db, team.some(u => u.id === host) ? host : null);
  const personIds = profiles.filter(p => p.kind === "person_update").map(p => p.id);
  const recipients = personIds.length ? await db.select({ email: emails.email }).from(emails).where(and(inArray(emails.personId, personIds),
    inArray(emails.validity, ["valid", "unknown"]))).limit(30) : [];
  const visibleLinks = { personIds,
    organizationIds: profiles.filter(p => p.kind === "organization_update").map(p => p.id), householdIds: note.householdIds };
  const relationship = await meetingRelationshipContext(visibleLinks, note.meetingDate, note.id, true);
  const generated = await generateMeetingNextSteps(source, relationship, {
    profiles, team: team.map(u => ({ id: u.id, name: u.displayName || [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email })),
    meetingOwnerId: owner.user.id, recipients: recipients.map(r => r.email), afterMeeting: note.meetingDate <= new Date(),
  });
  return Promise.all(generated.map(async p => {
    const ownership = await resolveMeetingOwner(db, p.assigneeUserId);
    return { ...p, assigneeUserId: ownership.user.id, assigneeName: ownership.user.displayName ?? ownership.user.email,
      assignmentDate: new Date().toISOString().slice(0, 10), assignmentNeedsReview: ownership.assignmentNeedsReview };
  }));
}

/** Same domain commands as profile editing, with an expected-value check under
 * their row lock. No arbitrary routes, SQL, fields or lifecycle changes. */
async function applyProfile(req: Request, proposal: MeetingActionItem) {
  const kind = proposal.kind;
  if (kind !== "person_update" && kind !== "organization_update") return;
  if (!proposal.field || !(meetingProfileFields[kind] as readonly string[]).includes(proposal.field) || !proposal.targetId || !proposal.newValue?.trim())
    throw new ActivityMutationError(400, "Unsupported profile change. Use a task to review it in the CRM.");
  const child = Object.assign(Object.create(req), { body: { [proposal.field]: proposal.newValue }, params: { id: proposal.targetId } }) as Request;
  let status = 200;
  const response = { status(code: number) { status = code; return this; }, json(value: unknown) { return value; } } as Response;
  const command = kind === "person_update" ? updatePersonCommand : updateOrganizationCommand;
  await command(child, response, "ui", { field: proposal.field, value: proposal.currentValue ?? null });
  if (status >= 400) throw new ActivityMutationError(status, "The CRM refused this profile edit. Review the record and process the notes again.");
}

export async function applyMeetingProposals(req: Request, noteId: string, proposals: MeetingActionItem[]) {
  const actor = getAppUser(req);
  if (!actor || actor.role === "read_only") throw new ActivityMutationError(403, "Write access required.");
  if (proposals.some(p => !p.id || !p.title.trim() || !p.assigneeUserId))
    throw new ActivityMutationError(400, "Every checked proposal needs an ID, title and active team owner.");
  for (const p of proposals) {
    await db.transaction(async tx => {
      const [note] = await tx.select().from(meetingNotes).where(eq(meetingNotes.id, noteId)).for("update");
      if (!note) throw new ActivityMutationError(404, "Meeting note not found.");
      await requireProcessableMeeting(note);
      const items = (note.actionItems ?? []) as MeetingActionItem[];
      const prior = items.find((item, index) => item.id === p.id || (!item.id && `${note.id}:${index}` === p.id))
        ?? items.find(item => !item.id && (!item.kind || item.kind === "task") && (!p.kind || p.kind === "task") &&
          item.title.trim().toLowerCase() === p.title.trim().toLowerCase());
      if (prior?.appliedAt || prior?.promotedTaskId) return;
      const ownership = await resolveMeetingOwner(tx, p.assigneeUserId);
      const proposal: MeetingActionItem = { ...p, assigneeUserId: ownership.user.id, promotedTaskId: undefined,
        appliedAt: new Date().toISOString(), staffEdited: true };
      if (!p.kind || p.kind === "task") {
        const task = await saveActivityTaskInTransaction(tx, req, {
          title: p.title, description: p.description ?? undefined, dueDate: p.dueDate ?? undefined,
          assigneeUserId: ownership.user.id, sourceMeetingNoteId: note.id,
          personIds: note.personIds, organizationIds: note.organizationIds, householdIds: note.householdIds,
        }, undefined, "ui", !!p.assignmentNeedsReview);
        proposal.promotedTaskId = task.id;
      } else if (p.kind === "person_update" || p.kind === "organization_update") {
        const ids = p.kind === "person_update" ? note.personIds : note.organizationIds;
        if (!p.targetId || !ids.includes(p.targetId)) throw new ActivityMutationError(400, "Profile edits must target a linked meeting record.");
        const table = p.kind === "person_update" ? people : organizations;
        const [row] = await tx.select().from(table).where(eq(table.id, p.targetId));
        if (!row || row.archivedAt || !canSeeIdentity(row, actor)) throw new ActivityMutationError(403, "Profile is unavailable.");
        if ((row as unknown as Record<string, unknown>)[p.field ?? ""] !== p.newValue) await applyProfile(req, p);
      } else if (p.kind === "email") {
        if (!p.body?.trim() || !p.subject?.trim()) throw new ActivityMutationError(400, "A follow-up draft needs a subject and body.");
        // This saves a reviewed draft in the existing proposal, not Gmail.
      } else if (p.kind === "answer" && !p.answer?.trim()) throw new ActivityMutationError(400, "Answer is empty.");
      const next = prior ? items.map(item => item === prior ? proposal : item) : [...items, proposal];
      const [updated] = await tx.update(meetingNotes).set({ actionItems: next, updatedAt: new Date() }).where(eq(meetingNotes.id, noteId)).returning();
      await auditActivityMutation(tx, req, "ui", "meeting_note", note, updated);
    });
  }
  return (await db.select().from(meetingNotes).where(eq(meetingNotes.id, noteId)))[0];
}
