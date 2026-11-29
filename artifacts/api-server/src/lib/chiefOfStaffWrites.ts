import type { Request } from "express";
import { z } from "zod";
import { CreateTaskBody, UpdateTaskBody, CreateInteractionBody, UpdateInteractionBody } from "@workspace/api-zod";
import { ActivityMutationError, guardConnectorEdit, saveActivityInteraction, saveActivityTask } from "./activityMutations";
import { setAppUser } from "./appRequest";
import { resolveViewer } from "./chiefOfStaffRead";
import { inputSchema } from "./chiefOfStaffSchemas";

const id = z.string().trim().min(1).max(300);
// Exact allowlist, derived from the same generated contract as the UI.
// Strict nested objects reject id/actor/source/archive/SQL/route injection.
export const chiefWriteSchemas = {
  create_action_item: z.object({ fields: CreateTaskBody.strict() }).strict(),
  update_action_item: z.object({ id, fields: UpdateTaskBody.strict() }).strict(),
  create_logged_contact: z.object({ fields: CreateInteractionBody.strict() }).strict(),
  update_logged_contact: z.object({ id, fields: UpdateInteractionBody.strict() }).strict(),
};
export type ChiefWriteName = keyof typeof chiefWriteSchemas;
export const CHIEF_WRITE_TOOLS = Object.entries(chiefWriteSchemas).map(([name, schema]) => ({
  name,
  description: name.endsWith("action_item")
    ? "Create/edit one CRM task. Status open/waiting/done supports completion/reopening. No cancellation, field clearing or link removal. Audit history records Matt and connector."
    : "Create/edit one manually logged contact (interaction). Not a meeting-note or Gmail editor. No archive, clearing or link removal. Audit history records Matt and connector.",
  inputSchema: inputSchema(schema),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
}));

export async function writeChiefOfStaffTool(name: ChiefWriteName, raw: unknown) {
  const parsed = chiefWriteSchemas[name].parse(raw);
  // Reject destructive shapes before even resolving the principal.
  guardConnectorEdit(parsed.fields);
  const viewer = await resolveViewer();
  const req = {} as Request;
  setAppUser(req, viewer as Parameters<typeof setAppUser>[1]);
  const recordId = "id" in parsed ? parsed.id : undefined;
  const record = name.endsWith("action_item")
    ? await saveActivityTask(req, parsed.fields, recordId, "chief-of-staff")
    : await saveActivityInteraction(req, parsed.fields, recordId, "chief-of-staff");
  if (!record) throw new ActivityMutationError(404, "Record not found.");
  const entityType = name.endsWith("action_item") ? "task" : "interaction";
  // These entities have no standalone detail screen. Return the real,
  // session-protected record URL and the existing human activity/history pages.
  return { id: record.id, link: `/api/${entityType === "task" ? "tasks" : "interactions"}/${encodeURIComponent(record.id)}`,
    appLink: "/feed", historyLink: `/audit-log?entityType=${entityType}&entityId=${encodeURIComponent(record.id)}`,
    record, history: { entityType, entityId: record.id, source: "chief-of-staff" } };
}
