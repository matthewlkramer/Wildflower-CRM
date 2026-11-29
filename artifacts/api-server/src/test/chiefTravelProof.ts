import { expect,vi } from "vitest";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { eq,inArray } from "drizzle-orm";
import * as audit from "../lib/audit";
type Invoke=(name:string,args:unknown,authorized?:boolean)=>Promise<{status:number;body:any}>;
export async function proveChiefArchivesAndTravel(invoke:Invoke,ctx:{
  matt:string;personId:string;orgId:string;run:string;trips:string[];events:string[];types:string[];
}) {
  for(const [kind,id] of [["person",ctx.personId],["organization",ctx.orgId]] as const) {
    const archived=await invoke(`archive_${kind}`,{id});
    expect(archived.body.result.structuredContent.record.archivedAt).not.toBeNull();
    expect((await invoke(`restore_${kind}`,{id})).body.result.isError).toBe(true);
  }
  expect((await invoke("create_conference_type",{fields:{displayName:"Must require admin"}})).body.result.isError).toBe(true);
  // Only isolated fixture access changes; no real user or permissions change.
  await db.update(s.users).set({role:"admin"}).where(eq(s.users.id,ctx.matt));
  try {
    for(const [kind,id] of [["person",ctx.personId],["organization",ctx.orgId]] as const) {
      expect((await invoke(`restore_${kind}`,{id})).body.result.structuredContent.record.archivedAt).toBeNull();
    }
    const type=await invoke("create_conference_type",{fields:{displayName:"Synthetic conference "+ctx.run}});
    expect(type.body.result.isError).not.toBe(true);
    const typeId=type.body.result.structuredContent.id;ctx.types.push(typeId);
    expect((await invoke("update_conference_type",{id:typeId,fields:{organizer:"Synthetic organizer"}})).body.result.structuredContent.record.organizer).toBe("Synthetic organizer");
  } finally {await db.update(s.users).set({role:"team_member"}).where(eq(s.users.id,ctx.matt));}
  const event=await invoke("create_conference",{fields:{
    conferenceTypeId:ctx.types[0],year:2098,datesUnknown:true,location:"Synthetic city",
  }});
  expect(event.body.result.isError).not.toBe(true);
  const eventId=event.body.result.structuredContent.id;ctx.events.push(eventId);
  expect((await invoke("update_conference",{id:eventId,fields:{nameOverride:"Synthetic updated conference"}})).body.result.structuredContent.record.nameOverride).toBe("Synthetic updated conference");
  expect((await invoke("update_conference",{id:eventId,fields:{datesUnknown:true}})).body.error.code).toBe(-32602);
  const trip=await invoke("create_trip",{fields:{
    travelerUserId:ctx.matt,title:"Synthetic connector trip",timeZone:"America/New_York",
    travelStartsAt:"2098-05-01T12:00:00Z",travelEndsAt:"2098-05-04T12:00:00Z",conferenceEventId:eventId,
  }});
  expect(trip.body.result.isError).not.toBe(true);
  const tripId=trip.body.result.structuredContent.id;ctx.trips.push(tripId);
  expect((await invoke("update_trip",{id:tripId,fields:{title:"Synthetic updated trip",notes:"Synthetic travel notes"}})).body.result.structuredContent.record.title).toBe("Synthetic updated trip");
  expect((await invoke("update_trip",{id:tripId,fields:{travelEndsAt:"2098-04-01T12:00:00Z"}})).body.result.isError).toBe(true);
  expect((await invoke("archive_trip",{id:tripId})).body.result.structuredContent.record.archivedAt).not.toBeNull();
  expect((await invoke("restore_trip",{id:tripId})).body.result.isError).toBe(true);
  await db.update(s.users).set({role:"admin"}).where(eq(s.users.id,ctx.matt));
  try {
    expect((await invoke("restore_trip",{id:tripId})).body.result.structuredContent.record.archivedAt).toBeNull();
  } finally {await db.update(s.users).set({role:"team_member"}).where(eq(s.users.id,ctx.matt));}
  const spy=vi.spyOn(audit,"recordAudit").mockRejectedValueOnce(new Error("synthetic audit refusal"));
  try {
    expect((await invoke("archive_trip",{id:tripId})).body.result.isError).toBe(true);
    expect((await db.select().from(s.tripPlans).where(eq(s.tripPlans.id,tripId)))[0].archivedAt).toBeNull();
  } finally {spy.mockRestore();}
  const history=await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId,[tripId,eventId,...ctx.types]));
  expect(history.length).toBeGreaterThanOrEqual(8);
  expect(history.every(h=>h.actorUserId===ctx.matt && h.metadata?.source==="chief-of-staff")).toBe(true);
  expect((await db.select().from(s.people).where(eq(s.people.id,ctx.personId)))).toHaveLength(1);
}
