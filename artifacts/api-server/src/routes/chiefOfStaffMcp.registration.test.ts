import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ tool: vi.fn() }));
vi.mock("../lib/chiefOfStaffRead", () => ({ readChiefOfStaffTool: reads.tool }));
vi.mock("../lib/chiefFeedback", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/chiefFeedback")>(),
  canUseChiefFeedback: async () => false,
}));

// Deliberately import the production router, not just chiefOfStaffMcp.
// Removing its registration, or mounting it after an auth-gated subrouter,
// must fail these HTTP checks even if the standalone MCP tests still pass.
import apiRouter from "./index";
import { CHIEF_WRITE_TOOLS } from "../lib/chiefOfStaffWrites";

let server: Server;
let url: string;
const token = "synthetic-registration-test-only";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api", apiRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test listener");
  url = `http://127.0.0.1:${address.port}/api/integrations/chief-of-staff/mcp`;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
afterAll(() => new Promise<void>((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

describe("chief-of-staff registration before session guards", () => {
  it("serves initialize, tools/list and tools/call without any session", async () => {
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", token);
    const data = { rows: [], limit: 25, offset: 0, nextOffset: null };
    reads.tool.mockResolvedValue(data);
    const calls = [
      ["initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "registration-proof", version: "1" },
      }],
      ["tools/list", {}],
      ["tools/call", {
        name: "list_my_action_items",
        arguments: {},
        _meta: { progressToken: "registration-proof" },
      }],
    ] as const;
    for (const [method, params] of calls) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
      });
      expect(response.status, `${method} must be reached before session auth`).toBe(200);
      const body = await response.json();
      expect(body.error).toBeUndefined();
      expect(body.result.isError).not.toBe(true);
      if (method === "tools/list") expect(body.result.tools).toHaveLength(6+CHIEF_WRITE_TOOLS.length);
      if (method === "tools/call") expect(body.result.structuredContent).toEqual(data);
    }
    expect(reads.tool).toHaveBeenCalledExactlyOnceWith("list_my_action_items", {
      status: "open", limit: 25, offset: 0,
    });
  });

  it("reaches the dedicated 401 bearer guard, not the normal login guard", async () => {
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", token);
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="wfcrm-chief-of-staff"');
    expect(reads.tool).not.toHaveBeenCalled();
  });

  it("fails closed at its own 503 guard when no integration secret is configured", async () => {
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", "");
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "chief_of_staff_mcp_not_configured" });
    expect(reads.tool).not.toHaveBeenCalled();
  });
});
