import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { CHIEF_INSTRUCTIONS, CHIEF_TOOLS, chiefOfStaffSchemas, type ChiefToolName } from "../lib/chiefOfStaffSchemas";
import { readChiefOfStaffTool } from "../lib/chiefOfStaffRead";
import { CHIEF_WRITE_TOOLS, chiefWriteSchemas, writeChiefOfStaffTool, type ChiefWriteName } from "../lib/chiefOfStaffWrites";
import { ActivityMutationError } from "../lib/activityMutations";
import { CHIEF_FEEDBACK_TOOLS, chiefFeedbackSchemas, canUseChiefFeedback, callChiefFeedback, type ChiefFeedbackName } from "../lib/chiefFeedback";

export const CHIEF_MCP_PATH = "/integrations/chief-of-staff/mcp";
const protocol = "2025-06-18";
const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(200), z.number().finite(), z.null()]).optional(),
  method: z.string().max(100),
  params: z.unknown().optional(),
}).strip();
const digest = (s: string) => createHash("sha256").update(s).digest();

export const chiefAuthentication: RequestHandler = (req, res, next) => {
  const configured = process.env.CHIEF_OF_STAFF_MCP_AUTH_TOKEN?.trim();
  if (!configured) {
    res.status(503).json({ error: "chief_of_staff_mcp_not_configured" });
    return;
  }
  const supplied = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
  if (!supplied || !timingSafeEqual(digest(supplied), digest(configured))) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="wfcrm-chief-of-staff"');
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
};

export async function handleChiefOfStaffRequest(body: unknown) {
  const parsed = rpc.safeParse(body);
  if (!parsed.success) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const request = parsed.data;
  const id = request.id ?? null;
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (request.id === undefined) return null;
  if (request.method === "initialize") return result({
    protocolVersion: protocol, capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "wfcrm-chief-of-staff", version: "1.1.0" },
    instructions: CHIEF_INSTRUCTIONS,
  });
  if (request.method === "ping") return result({});
  if (request.method === "tools/list") return result({
    tools: [...CHIEF_TOOLS, ...CHIEF_WRITE_TOOLS, ...(await canUseChiefFeedback() ? CHIEF_FEEDBACK_TOOLS : [])],
  });
  if (request.method !== "tools/call") return error(-32601, "Method not found");
  // MCP clients can attach request metadata (e.g. _meta.progressToken).
  // Ignore envelope extensions, not keys in the actual tool arguments.
  const params = z.object({ name: z.string(), arguments: z.unknown().optional() }).strip().safeParse(request.params);
  if (!params.success || (!Object.hasOwn(chiefOfStaffSchemas, params.data.name) &&
    !Object.hasOwn(chiefWriteSchemas, params.data.name) && !Object.hasOwn(chiefFeedbackSchemas, params.data.name))) {
    return error(-32602, "Unknown tool or invalid parameters");
  }
  if (Object.hasOwn(chiefFeedbackSchemas, params.data.name)) {
    const name = params.data.name as ChiefFeedbackName;
    const args = chiefFeedbackSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefFeedback(name, args.data);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message : name === "update_feedback"
          ? "Write could not be confirmed. Check CRM history before retrying."
          : "Feedback access failed. Confirm Matt's active administrator access and server configuration.",
      }] });
    }
  }
  if (Object.hasOwn(chiefWriteSchemas, params.data.name)) {
    const name = params.data.name as ChiefWriteName;
    const args = chiefWriteSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await writeChiefOfStaffTool(name, args.data);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message : "Write could not be confirmed. Check CRM history before retrying.",
      }] });
    }
  }
  const name = params.data.name as ChiefToolName;
  const args = chiefOfStaffSchemas[name].safeParse(
    params.data.arguments === undefined ? {} : params.data.arguments,
  );
  if (!args.success) return error(-32602, "Tool arguments failed validation");
  try {
    const data = await readChiefOfStaffTool(name, args.data);
    return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  } catch {
    // Do not log bearer headers, SQL, provider errors, or returned CRM content.
    return result({ isError: true, content: [{ type: "text", text:
      "Read failed. Confirm the configured Matt team user exists and is active; check server configuration. No CRM data was changed.",
    }] });
  }
}

const router: IRouter = Router();
router.post(CHIEF_MCP_PATH, chiefAuthentication, rateLimit({
  windowMs: 15 * 60_000, limit: 300, standardHeaders: "draft-7", legacyHeaders: false,
  // All authenticated requests act as the same principal. Do not trust
  // proxy-forwarded client IPs or change the application's trust-proxy policy.
  keyGenerator: () => "chief-of-staff",
}), async (req, res) => {
  const response = await handleChiefOfStaffRequest(req.body);
  res.setHeader("MCP-Protocol-Version", protocol);
  res.setHeader("Cache-Control", "no-store");
  if (response === null) { res.status(202).end(); return; }
  res.json(response);
});
router.all(CHIEF_MCP_PATH, chiefAuthentication, (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ error: "method_not_allowed" });
});
export default router;
