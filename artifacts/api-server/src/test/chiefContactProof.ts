import { expect,vi } from "vitest";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { and,eq,inArray } from "drizzle-orm";
import * as audit from "../lib/audit";
type Invoke=(name:string,args:unknown,authorized?:boolean)=>Promise<{status:number;body:any}>;
export async function proveChiefContactWrites(invoke:Invoke,ctx:{
  matt:string;personId:string;orgId:string;hiddenPersonId:string;run:string;
  emails:string[];phones:string[];addresses:string[];
}) {
  const addEmail=async (suffix:string)=>{
    const response=await invoke("create_email",{fields:{personId:ctx.personId,email:`${ctx.run}-${suffix}@example.test`,isPreferred:true}});
    expect(response.body.result.isError).not.toBe(true);
    const row=response.body.result.structuredContent;
    ctx.emails.push(row.id);
    expect(row.link).toBe(`/individuals/${ctx.personId}`);
    return row;
  };
  const first=await addEmail("first"),second=await addEmail("second");
  expect((await db.select().from(s.emails).where(eq(s.emails.id,first.id)))[0].isPreferred).toBe(false);
  const demotions=await db.select().from(s.auditLog).where(eq(s.auditLog.entityId,first.id));
  expect(demotions.some(h=>h.action==="update" && h.metadata?.tool==="create_email" && h.changes?.some(c=>c.field==="isPreferred" && c.to===false))).toBe(true);
  // Concurrent editors must not create two preferred addresses or lose history.
  await Promise.all([addEmail("concurrent-a"),addEmail("concurrent-b")]);
  expect(await db.select().from(s.emails).where(and(eq(s.emails.personId,ctx.personId),eq(s.emails.isPreferred,true)))).toHaveLength(1);

  const changed=`${ctx.run}-changed@example.test`,calId=ctx.run+"_contact_history_event";
  await db.insert(s.calendarEvents).values({id:calId,calendarUserId:ctx.matt,gcalEventId:calId,gcalCalendarId:"primary",
    startAt:new Date("2098-01-01T12:00:00Z"),endAt:new Date("2098-01-01T13:00:00Z"),attendeeEmails:[changed],matchedPersonIds:[]});
  try {
    const spy=vi.spyOn(audit,"recordAudit").mockRejectedValueOnce(new Error("synthetic contact audit refusal"));
    try {
      expect((await invoke("update_email",{id:second.id,fields:{email:changed}})).body.result.isError).toBe(true);
      expect((await db.select().from(s.emails).where(eq(s.emails.id,second.id)))[0].email).toBe(`${ctx.run}-second@example.test`);
      expect((await db.select().from(s.calendarEvents).where(eq(s.calendarEvents.id,calId)))[0].matchedPersonIds).toEqual([]);
    } finally {spy.mockRestore();}
    const edited=await invoke("update_email",{id:second.id,fields:{email:changed,type:"work"}});
    expect(edited.body.result.structuredContent.record.email).toBe(changed);
    expect((await db.select().from(s.calendarEvents).where(eq(s.calendarEvents.id,calId)))[0].matchedPersonIds).toContain(ctx.personId);
  } finally {await db.delete(s.calendarEvents).where(eq(s.calendarEvents.id,calId));}
  expect((await invoke("create_email",{fields:{organizationId:ctx.orgId,email:changed}})).body.result.isError).toBe(true);
  const phone=await invoke("create_phone_number",{fields:{personId:ctx.personId,phoneNumber:"+1-202-555-0100",type:"work"}});
  expect(phone.body.result.isError).not.toBe(true);
  const phoneId=phone.body.result.structuredContent.id;ctx.phones.push(phoneId);
  expect((await invoke("update_phone_number",{id:phoneId,fields:{phoneNumber:"+1-202-555-0101",validity:"valid"}})).body.result.structuredContent.record.validity).toBe("valid");
  const address=await invoke("create_address",{fields:{organizationId:ctx.orgId,street:"1 Synthetic Street",cityName:"Test",country:"US"}});
  expect(address.body.result.isError).not.toBe(true);
  const addressId=address.body.result.structuredContent.id;ctx.addresses.push(addressId);
  const editedAddress=await invoke("update_address",{id:addressId,fields:{postalCode:"00000",isCurrent:false}});
  expect(editedAddress.body.result.structuredContent.record).toMatchObject({postalCode:"00000",isCurrent:false});
  expect(editedAddress.body.result.structuredContent.link).toBe(`/organizations/${ctx.orgId}`);
  expect((await invoke("create_phone_number",{fields:{personId:ctx.hiddenPersonId,phoneNumber:"+1-202-555-0102"}})).body.result.isError).toBe(true);
  expect((await invoke("create_address",{fields:{personId:ctx.personId,organizationId:ctx.orgId,street:"Synthetic"}})).body.result.isError).toBe(true);
  expect((await invoke("update_phone_number",{id:phoneId,fields:{phoneNumber:""}})).body.result.isError).toBe(true);
  expect((await invoke("update_address",{id:addressId,fields:{personId:ctx.personId}})).body.error.code).toBe(-32602);
  expect((await invoke("create_email",{fields:{paymentIntermediaryId:"unsupported",email:changed}})).body.error.code).toBe(-32602);
  for(const [name,id] of [["delete_email",second.id],["delete_phone_number",phoneId],["delete_address",addressId]]) {
    expect((await invoke(name,{id})).body.error.code).toBe(-32602);
  }
  const history=await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId,[...ctx.emails,phoneId,addressId]));
  expect(history.length).toBeGreaterThanOrEqual(12);
  expect(history.every(h=>h.actorUserId===ctx.matt && h.metadata?.source==="chief-of-staff")).toBe(true);
}
