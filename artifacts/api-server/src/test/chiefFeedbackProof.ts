import express from "express";
import { expect, vi } from "vitest";
import { appFeedback, auditLog, db, users } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import chiefRouter from "../routes/chiefOfStaffMcp";
import * as audit from "../lib/audit";

/** Runs against the existing MCP suite's isolated Matt/reporter fixtures. */
export async function proveChiefFeedback(matt: string, reporter: string, run: string) {
  const ids = ["open","in_progress","resolved","dismissed"].map(status => `${run}_feedback_${status}`);
  const token = "synthetic-feedback-proof-only";
  vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", token);
  const app = express(); app.use(express.json()); app.use("/api", chiefRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test listener");
  const url = `http://127.0.0.1:${address.port}/api/integrations/chief-of-staff/mcp`;
  const rpc = async (method: string, params: unknown = {}, authorized = true) => {
    const r = await fetch(url, { method:"POST", headers: { "content-type":"application/json",
      ...(authorized ? {authorization:`Bearer ${token}`} : {}) },
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),
    });
    return {status:r.status,body:await r.json()};
  };
  const call = async (name: string, args: unknown, authorized = true) =>
    rpc("tools/call",{name,arguments:args,_meta:{progressToken:"feedback-proof"}},authorized);
  try {
    await db.insert(appFeedback).values(ids.map((id,i) => ({
      id, createdByUserId:reporter, category:"bug", message:`Synthetic report ${i}`,
      status:["open","in_progress","resolved","dismissed"][i],
      createdAt:new Date(Date.UTC(2098,0,4-i)), pagePath:"/synthetic", pageTitle:"Synthetic page",
      pageUrl:"https://example.test/synthetic", adminNotes:"Original admin notes",
      screenshotUrl:"/api/storage/objects/PRIVATE_SCREENSHOT", screenshotFilename:"PRIVATE_FILE",
      context:{pathname:"/synthetic",activeTabs:["Feedback"],browser:{userAgent:"PRIVATE_AGENT",platform:"PRIVATE_PLATFORM"},
        controls:[{label:"Filter",value:"Open",kind:"select"}],nested:{fingerprint:"PRIVATE_FINGERPRINT"}},
    })));
    // Team membership alone is insufficient, including guessed tool names.
    expect((await rpc("tools/list")).body.result.tools.some((t:{name:string}) => t.name === "list_feedback")).toBe(false);
    for (const [name,args] of [
      ["list_feedback",{}],["get_feedback",{id:ids[0]}],
      ["update_feedback",{id:ids[0],fields:{status:"resolved"}}],
    ] as const) {
      expect((await call(name,args)).body.result).toMatchObject({isError:true});
      expect((await call(name,args,false)).status).toBe(401);
    }
    expect((await db.select().from(appFeedback).where(eq(appFeedback.id,ids[0])))[0].status).toBe("open");
    await db.update(users).set({role:"admin"}).where(eq(users.id,matt));
    const listed = (await rpc("tools/list")).body.result.tools;
    expect(listed.filter((t:{name:string}) => t.name.endsWith("_feedback")).map((t:{name:string}) => t.name))
      .toEqual(["list_feedback","get_feedback","update_feedback"]);
    const first = (await call("list_feedback",{limit:1})).body.result.structuredContent;
    expect(first).toMatchObject({rows:[{id:ids[0],reporter:{id:reporter},hasScreenshot:true}],limit:1,offset:0,nextOffset:1});
    expect(first.rows[0]).not.toHaveProperty("context");
    const second = (await call("list_feedback",{limit:1,offset:first.nextOffset})).body.result.structuredContent;
    expect(second.rows[0].id).toBe(ids[1]);
    // Verify exact terminal filters, all and default exclusion of terminal records.
    for (const status of ["resolved","dismissed"]) {
      const result = (await call("list_feedback",{status})).body.result.structuredContent;
      expect(result.rows.every((r:{status:string})=>r.status===status)).toBe(true);
      expect(result.rows.some((r:{id:string})=>r.id===ids[status==="resolved"?2:3])).toBe(true);
    }
    expect((await call("list_feedback",{status:"all"})).body.result.structuredContent.rows
      .filter((r:{id:string})=>ids.includes(r.id))).toHaveLength(4);
    const detail = (await call("get_feedback",{id:ids[0]})).body.result.structuredContent;
    expect(detail.context).toMatchObject({pathname:"/synthetic",activeTabs:["Feedback"],controls:[{label:"Filter",value:"Open"}]});
    expect(detail).toMatchObject({id:ids[0],message:"Synthetic report 0",hasScreenshot:true});
    expect(JSON.stringify(detail)).not.toMatch(/PRIVATE_|screenshotUrl|screenshotFilename|userAgent|fingerprint/i);
    expect((await call("get_feedback",{id:run+"_missing"})).body.result.isError).toBe(true);
    const updated = (await call("update_feedback",{id:ids[0],fields:{status:"resolved",adminNotes:"Reviewed by connector"}})).body.result;
    expect(updated.isError).not.toBe(true);
    expect(updated.structuredContent.record).toMatchObject({
      status:"resolved",adminNotes:"Reviewed by connector",resolvedByUserId:matt,message:"Synthetic report 0",
    });
    const history = await db.select().from(auditLog).where(eq(auditLog.entityId,ids[0]));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({actorUserId:matt,entityType:"app_feedback",
      metadata:{source:"chief-of-staff",tool:"update_feedback"}});
    expect(history[0].changes).toEqual(expect.arrayContaining([expect.objectContaining({field:"status",from:"open",to:"resolved"})]));
    expect(JSON.stringify(history)).not.toMatch(/PRIVATE_|Synthetic report/);
    const reopened = (await call("update_feedback",{id:ids[0],fields:{status:"in_progress",adminNotes:null}})).body.result;
    expect(reopened.structuredContent.record).toMatchObject({status:"in_progress",resolvedAt:null,resolvedByUserId:null,adminNotes:null});
    // An audit failure rolls the review edit back.
    const spy = vi.spyOn(audit,"recordAudit").mockRejectedValueOnce(new Error("Synthetic audit failure"));
    try { expect((await call("update_feedback",{id:ids[0],fields:{status:"dismissed"}})).body.result.isError).toBe(true); }
    finally { spy.mockRestore(); }
    expect((await db.select().from(appFeedback).where(eq(appFeedback.id,ids[0])))[0].status).toBe("in_progress");
    for (const fields of [{message:"replace"},{context:{}},{status:"deleted"},{archivedAt:"now"},{}, {adminNotes:"x".repeat(20001)}]) {
      expect((await call("update_feedback",{id:ids[0],fields})).body.error.code).toBe(-32602);
    }
    expect((await call("delete_feedback",{id:ids[0]})).body.error.code).toBe(-32602);
    // A cached administrator is not enough after demotion or deactivation.
    await db.update(users).set({role:"team_member"}).where(eq(users.id,matt));
    expect((await call("get_feedback",{id:ids[0]})).body.result.isError).toBe(true);
    expect((await rpc("tools/list")).body.result.tools.some((t:{name:string})=>t.name==="get_feedback")).toBe(false);
    await db.update(users).set({role:"admin",archivedAt:new Date()}).where(eq(users.id,matt));
    expect((await call("update_feedback",{id:ids[0],fields:{status:"resolved"}})).body.result.isError).toBe(true);
    expect((await rpc("tools/list")).body.result.tools.some((t:{name:string})=>t.name==="get_feedback")).toBe(false);
  } finally {
    await db.update(users).set({role:"team_member",archivedAt:null}).where(eq(users.id,matt));
    await db.delete(auditLog).where(inArray(auditLog.entityId,ids));
    await db.delete(appFeedback).where(inArray(appFeedback.id,ids));
    vi.unstubAllEnvs();
    await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
  }
}
