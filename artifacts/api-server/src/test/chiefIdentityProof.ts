import { expect, vi } from "vitest";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import * as audit from "../lib/audit";

type Invoke=(name:string,args:unknown,authorized?:boolean)=>Promise<{status:number;body:any}>;
export async function proveChiefIdentityWrites(invoke:Invoke,ctx:{
  matt:string;other:string;existingPerson:string;existingOrg:string;
  people:string[];orgs:string[];roles:string[];
}) {
  const created=await invoke("create_person",{fields:{fullName:"Synthetic connector identity",ownerUserId:ctx.matt,priority:"high"}});
  expect(created.body.result.isError).not.toBe(true);
  const personId=created.body.result.structuredContent.id;ctx.people.push(personId);
  const edited=await invoke("update_person",{id:personId,fields:{priority:"top",ownerUserId:ctx.other,connectionStatus:"connected"}});
  expect(edited.body.result.structuredContent.record).toMatchObject({priority:"top",ownerUserId:ctx.other,connectionStatus:"connected"});
  const org=await invoke("create_organization",{fields:{name:"Synthetic connector organization",ownerUserId:ctx.matt,priority:"high"}});
  expect(org.body.result.isError).not.toBe(true);
  const orgId=org.body.result.structuredContent.id;ctx.orgs.push(orgId);
  const updatedOrg=await invoke("update_organization",{id:orgId,fields:{priority:"top",ownerUserId:ctx.other,connectionStatus:"connected"}});
  expect(updatedOrg.body.result.structuredContent.record).toMatchObject({priority:"top",ownerUserId:ctx.other});
  const role=await invoke("create_affiliation",{fields:{personId,organizationId:orgId,connection:"board_member",primaryContact:true}});
  expect(role.body.result.isError).not.toBe(true);
  const roleId=role.body.result.structuredContent.id;ctx.roles.push(roleId);
  const updatedRole=await invoke("update_affiliation",{id:roleId,fields:{externalTitleOrRole:"Synthetic board chair"}});
  expect(updatedRole.body.result.structuredContent.record.externalTitleOrRole).toBe("Synthetic board chair");
  const replacement=await invoke("create_affiliation",{fields:{personId:ctx.existingPerson,organizationId:orgId,primaryContact:true}});
  expect(replacement.body.result.isError).not.toBe(true);
  ctx.roles.push(replacement.body.result.structuredContent.id);
  expect((await db.select().from(s.peopleEntityRoles).where(eq(s.peopleEntityRoles.id,roleId)))[0].primaryContact).toBe(false);
  const demotion=(await db.select().from(s.auditLog).where(eq(s.auditLog.entityId,roleId))).find(a=>a.changes?.some(c=>c.field==="primaryContact" && c.to===false));
  expect(demotion?.metadata?.source).toBe("chief-of-staff");

  const spy=vi.spyOn(audit,"recordAudit").mockRejectedValueOnce(new Error("synthetic audit refusal"));
  try {
    expect((await invoke("update_person",{id:personId,fields:{priority:"low",connectionStatus:"no_connection"}})).body.result.isError).toBe(true);
    expect((await db.select().from(s.people).where(eq(s.people.id,personId)))[0]).toMatchObject({priority:"top",connectionStatus:"connected"});
    const tracked=await db.select().from(s.connectionEnthusiasmHistory).where(eq(s.connectionEnthusiasmHistory.entityId,personId));
    expect(tracked).toHaveLength(1);
  } finally {spy.mockRestore();}
  expect((await invoke("create_person",{fields:{ownerUserId:ctx.matt}})).body.result.isError).toBe(true);
  expect((await invoke("update_person",{id:personId,fields:{archivedAt:"2026-01-01"}})).body.error.code).toBe(-32602);
  expect((await invoke("create_affiliation",{fields:{personId,organizationId:orgId,entityType:"household"}})).body.error.code).toBe(-32602);
  expect((await invoke("update_person",{id:personId,fields:{anonymous:true,ownerUserId:ctx.other}})).body.result.isError).toBe(true);
  const history=await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId,[personId,orgId,roleId]));
  expect(history.every(a=>a.actorUserId===ctx.matt && a.metadata?.source==="chief-of-staff")).toBe(true);
}
