import type { Request, Response } from "express";
import { ActivityMutationError, type MutationOrigin } from "./activityMutations";

export type ChiefCommand = (req: Request, res: Response, origin: MutationOrigin) => Promise<unknown>;

/** Adapts an explicitly imported JSON-only domain command, not a router or HTTP
 * endpoint. There is no user-controlled URL, verb, command, actor or executor.
 * The normal UI calls the very same command and generated validators.
 */
export async function invokeChiefCommand(command: ChiefCommand, req: Request) {
  let status = 200;
  let payload: unknown;
  const response = {
    get headersSent() { return payload !== undefined; },
    status(code: number) { status = code; return response; },
    json(value: unknown) { payload = value; return response; },
  };
  await command(req, response as Response, "chief-of-staff");
  if (status >= 400) throw new ActivityMutationError(status, "The app refused this change. Check record visibility, required fields and concurrent edits.");
  if (!payload || typeof payload !== "object" || !("id" in payload)) {
    throw new Error("Domain command did not return a record.");
  }
  return payload as Record<string, unknown> & { id: string };
}

export async function activityCommandResponse(res: Response, command: () => Promise<unknown>) {
  try { await command(); }
  catch (error) {
    if (!(error instanceof ActivityMutationError)) throw error;
    res.status(error.status).json({ error: error.message });
  }
}
