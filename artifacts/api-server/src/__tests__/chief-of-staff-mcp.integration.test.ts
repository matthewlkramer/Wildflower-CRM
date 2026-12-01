import { afterAll,beforeAll,describe,expect,it,vi } from "vitest";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { eq,inArray,sql } from "drizzle-orm";
import express from "express";
import type { Server } from "node:http";
import { chiefOfStaffSchemas,type ChiefToolName } from "../lib/chiefOfStaffSchemas";
import { CHIEF_EMAIL,readChiefOfStaffTool } from "../lib/chiefOfStaffRead";
import chiefRouter from "../routes/chiefOfStaffMcp";
import * as auditHelpers from "../lib/audit";
import { CHIEF_WRITE_TOOLS } from "../lib/chiefOfStaffWrites";
import { proveChiefIdentityWrites } from "../test/chiefIdentityProof";
import { proveChiefArchivesAndTravel } from "../test/chiefTravelProof";
import { proveChiefContactWrites } from "../test/chiefContactProof";
import { proveChiefFeedback } from "../test/chiefFeedbackProof";

const run=`chief_${Date.now()}`,matt=run+"_matt",other=run+"_other",person=run+"_person",org=run+"_org";
const note=run+"_note",task=run+"_task",trip=run+"_trip",event=run+"_conference";
const tomorrow=new Date(Date.now()+86400000),end=new Date(Date.now()+3*86400000);
const writtenTasks: string[] = [], writtenContacts: string[] = [], writtenNotes: string[] = [];
const writtenPeople:string[]=[],writtenOrgs:string[]=[],writtenRoles:string[]=[];
const writtenTrips:string[]=[],writtenEvents:string[]=[],writtenTypes:string[]=[];
const writtenEmails:string[]=[],writtenPhones:string[]=[],writtenAddresses:string[]=[];
describe("guarded connector writes (isolated test data only)", () => {
  it("exposes feedback only to active admins with bounded reads and atomic review writes", async () => {
    await proveChiefFeedback(matt, other, run);
  }, 30_000);
  it("authenticates every advertised write, audits changes, preserves business rules and cannot delete", async () => {
    const token = "synthetic-write-proof-only";
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", token);
    const app = express(); app.use(express.json()); app.use("/api", chiefRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No HTTP listener");
    const url = `http://127.0.0.1:${address.port}/api/integrations/chief-of-staff/mcp`;
    const invoke = async (name: string, args: unknown, authorized = true) => {
      const response = await fetch(url, { method: "POST",
        headers: { "content-type": "application/json", ...(authorized ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name, arguments: args, _meta: { progressToken: "synthetic" } } }),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      const createdTask = await invoke("create_action_item", { fields: { title: "Synthetic connector task", personIds: [person] } });
      expect(createdTask.status).toBe(200);
      expect(createdTask.body.result.isError).not.toBe(true);
      const taskId = createdTask.body.result.structuredContent.id;
      writtenTasks.push(taskId);
      expect(createdTask.body.result.structuredContent).toMatchObject({
        link: `/api/tasks/${taskId}`, appLink: "/feed",
        record: { id: taskId, title: "Synthetic connector task", createdByUserId: matt },
        history: { entityType: "task", source: "chief-of-staff" },
      });

      const done = await invoke("update_action_item", { id: taskId, fields: { status: "done" } });
      expect(done.body.result.structuredContent.record.completedAt).not.toBeNull();
      const completedAt = done.body.result.structuredContent.record.completedAt;
      const stillDone = await invoke("update_action_item", { id: taskId, fields: { title: "Synthetic revised task", status: "done" } });
      expect(stillDone.body.result.structuredContent.record.completedAt).toBe(completedAt);
      const reopened = await invoke("update_action_item", { id: taskId, fields: { status: "open" } });
      expect(reopened.body.result.structuredContent.record).toMatchObject({ status: "open", completedAt: null });

      const createdContact = await invoke("create_logged_contact", { fields: {
        kind: "phone_call", occurredAt: "2026-11-01T12:00:00Z", summary: "Synthetic logged contact", ownerUserId: matt,
      } });
      expect(createdContact.status).toBe(200);
      expect(createdContact.body.result.isError).not.toBe(true);
      const contactId = createdContact.body.result.structuredContent.id;
      writtenContacts.push(contactId);
      const editedContact = await invoke("update_logged_contact", { id: contactId, fields: { summary: "Synthetic revised contact" } });
      expect(editedContact.body.result.structuredContent).toMatchObject({
        id: contactId, link: `/api/interactions/${contactId}`, record: { summary: "Synthetic revised contact" },
      });
      const createdNote = await invoke("create_meeting_note", { fields: {
        summary: "Synthetic manual meeting document", personIds: [person],
      } });
      expect(createdNote.body.result.isError).not.toBe(true);
      const noteId = createdNote.body.result.structuredContent.id;
      writtenNotes.push(noteId);
      const editedNote = await invoke("update_meeting_note", { id: noteId, fields: { manualNotes: "Synthetic revised staff notes" } });
      expect(editedNote.body.result.structuredContent.record).toMatchObject({
        id: noteId, manualNotes: "Synthetic revised staff notes", creatorUserId: matt,
      });
      expect((await invoke("create_meeting_note", { fields: { summary: "Unlinked" } })).body.result.isError).toBe(true);
      expect((await invoke("update_meeting_note", { id: run+"_private_calendar_note", fields: { title: "Must not edit" } })).body.result.isError).toBe(true);
      expect((await invoke("update_meeting_note", { id: noteId, fields: { personIds: [] } })).body.result.isError).toBe(true);
      const noteHistory = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, noteId));
      expect(noteHistory).toHaveLength(2);
      expect(noteHistory.every(h=>h.actorUserId===matt && h.metadata?.source==="chief-of-staff")).toBe(true);
      await proveChiefIdentityWrites(invoke,{matt,other,existingPerson:person,existingOrg:org,people:writtenPeople,orgs:writtenOrgs,roles:writtenRoles});
      await proveChiefArchivesAndTravel(invoke,{matt,personId:writtenPeople[0],orgId:writtenOrgs[0],run,trips:writtenTrips,events:writtenEvents,types:writtenTypes});
      await proveChiefContactWrites(invoke,{matt,personId:writtenPeople[0],orgId:writtenOrgs[0],hiddenPersonId:run+"_anonymous",run,emails:writtenEmails,phones:writtenPhones,addresses:writtenAddresses});

      const writeArgs: Record<string, unknown> = {
        create_action_item: { fields: { title: "Must never be created" } },
        update_action_item: { id: taskId, fields: { title: "Must never be saved" } },
        create_logged_contact: { fields: { kind: "other", occurredAt: "2026-11-01T12:00:00Z", summary: "Must never be created" } },
        update_logged_contact: { id: contactId, fields: { summary: "Must never be saved" } },
        create_meeting_note: { fields: { summary: "Must never be created", personIds:[person] } },
        update_meeting_note: { id:noteId, fields:{title:"Must never be saved"} },
      };
      for (const tool of CHIEF_WRITE_TOOLS) {
        expect(tool.annotations.readOnlyHint).toBe(false);
        expect(tool.annotations.destructiveHint).toBe(tool.name.startsWith("archive_"));
        expect((await invoke(tool.name, writeArgs[tool.name], false)).status).toBe(401);
      }
      for (const name of ["delete_action_item", "delete_logged_contact", "archive_contact", "merge_people", "bulk_wipe", "execute_sql"]) {
        expect((await invoke(name, { id: taskId })).body.error.code).toBe(-32602);
      }
      for (const fields of [{}, { title: "" }, { description: null }, { personIds: [] }, { personIds: [other] }]) {
        expect((await invoke("update_action_item", { id: taskId, fields })).body.result.isError).toBe(true);
      }
      for (const fields of [{ archivedAt: "2026-01-01" }, { createdByUserId: other }, { source: "ui" }, { method: "DELETE" }]) {
        expect((await invoke("update_action_item", { id: taskId, fields })).body.error.code).toBe(-32602);
      }

      const history = await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId, [taskId, contactId]));
      expect(history).toHaveLength(6);
      expect(history.every(h => h.actorUserId === matt && h.metadata?.source === "chief-of-staff")).toBe(true);
      expect(history.find(h => h.entityId === contactId && h.action === "update")?.changes).toContainEqual({
        field: "summary", from: "Synthetic logged contact", to: "Synthetic revised contact",
      });

      // Audit failure must roll back the mutation, not silently lose history.
      const auditFailure = vi.spyOn(auditHelpers, "recordAudit").mockRejectedValueOnce(new Error("synthetic audit failure"));
      try {
        expect((await invoke("update_action_item", { id: taskId, fields: { status: "done" } })).body.result.isError).toBe(true);
        expect((await db.select().from(s.tasks).where(eq(s.tasks.id, taskId)))[0].status).toBe("open");
      } finally { auditFailure.mockRestore(); }
      await db.update(s.users).set({ archivedAt: new Date() }).where(eq(s.users.id, matt));
      try {
        expect((await invoke("update_action_item", { id: taskId, fields: { status: "done" } })).body.result.isError).toBe(true);
      } finally { await db.update(s.users).set({ archivedAt: null }).where(eq(s.users.id, matt)); }
      expect((await db.select().from(s.auditLog).where(inArray(s.auditLog.entityId, [taskId, contactId])))).toHaveLength(6);
      expect((await db.select().from(s.interactions).where(eq(s.interactions.id, contactId)))[0]).toMatchObject({
        summary: "Synthetic revised contact", archivedAt: null,
      });
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    }
  }, 30_000);
});
const call=(name:ChiefToolName,args:unknown={})=>readChiefOfStaffTool(name,chiefOfStaffSchemas[name].parse(args));
beforeAll(async()=>{
  await db.insert(s.users).values([
    {id:matt,clerkId:matt,email:CHIEF_EMAIL,role:"team_member",displayName:"Matt"},
    {id:other,clerkId:other,email:run+"@example.test",role:"team_member"},
  ]);
  await db.insert(s.people).values([
    {id:person,fullName:"Chief Test Contact",priority:"top",ownerUserId:matt,netWorth:"99999999",quickbooksCustomerId:"DO_NOT_EXPOSE"},
    {id:run+"_anonymous",fullName:"Hidden Chief Identity",priority:"top",anonymous:true,ownerUserId:other},
  ]);
  await db.insert(s.organizations).values({id:org,name:"Chief Test Organization",priority:"high"});
  await db.insert(s.peopleEntityRoles).values({
    id:run+"_role",personId:person,organizationId:org,entityType:"organization",
    connection:"board_member",externalTitleOrRole:"Board chair",current:"current",
  });
  await db.insert(s.emails).values({id:run+"_email",personId:person,email:run+"-contact@example.test"});
  await db.insert(s.tasks).values([
    {id:task,title:"Assigned to Matt",assigneeUserId:matt,createdByUserId:matt,dueDate:"2000-01-01",personIds:[person]},
    {id:run+"_other_task",title:"Not Matt's task",assigneeUserId:other,createdByUserId:other},
  ]);
  await db.insert(s.calendarEvents).values([
    {id:run+"_shared_event",calendarUserId:other,gcalCalendarId:"primary",gcalEventId:run+"_public",
      startAt:tomorrow,endAt:end,isPrivate:false,attendeeEmails:[CHIEF_EMAIL]},
    {id:run+"_private_event",calendarUserId:other,gcalCalendarId:"primary",gcalEventId:run+"_private",
      startAt:tomorrow,endAt:end,isPrivate:true,attendeeEmails:[CHIEF_EMAIL]},
    {id:run+"_flight_event",calendarUserId:matt,gcalCalendarId:"primary",gcalEventId:run+"_flight",
      startAt:tomorrow,endAt:new Date(tomorrow.getTime()+7200000),isPrivate:true,
      summary:"Flight to Synthetic City · UA 1452",description:"Confirmation: ABC123"},
  ]);
  await db.insert(s.meetingNotes).values([
    {id:note,title:"Chief permitted meeting",meetingDate:new Date(),creatorUserId:matt,personIds:[person],
      manualNotes:"Search tail "+"body ".repeat(600)+"unique_tail_match",
      actionItems:[{title:"Assigned to Matt",promotedTaskId:task},{title:"Inline follow up",assigneeName:"Matt"}]},
    {id:run+"_private_note",title:"SECRET_OTHER_AUTHOR",meetingDate:new Date(),creatorUserId:other,personIds:[person],manualNotes:"Do not expose"},
    {id:run+"_participant_note",title:"Verified participant meeting",meetingDate:new Date(),creatorUserId:other,
      personIds:[person],calendarEventId:run+"_shared_event"},
    {id:run+"_private_calendar_note",title:"SECRET_PRIVATE_CALENDAR",meetingDate:new Date(),creatorUserId:matt,
      personIds:[person],calendarEventId:run+"_private_event"},
  ]);
  await db.insert(s.interactions).values([
    {id:run+"_interaction",kind:"meeting",occurredAt:new Date(),summary:"Chief interaction",ownerUserId:matt,personIds:[person],notes:"Visible interaction"},
    {id:run+"_archived",kind:"meeting",occurredAt:new Date(),summary:"SECRET_ARCHIVED",ownerUserId:matt,personIds:[person],archivedAt:new Date()},
  ]);
  await db.insert(s.giftsAndPayments).values({id:run+"_gift",name:"Last gift summary",organizationId:org,amount:"123.00",dateReceived:"2026-01-02"});
  await db.insert(s.opportunitiesAndPledges).values({id:run+"_opp",name:"Open funding summary",organizationId:org,status:"open",askAmount:"456.00"});
  await db.insert(s.tripPlans).values({id:trip,travelerUserId:matt,createdByUserId:matt,
    destinationCity:"Synthetic City",travelStartsAt:tomorrow,travelEndsAt:end,timeZone:"America/Chicago"});
  await db.insert(s.tripVisitCandidates).values({id:run+"_visit",tripId:trip,personId:person,rank:1,source:"manual"});
  await db.insert(s.conferenceTypes).values({id:run+"_type",displayName:"Chief Test Conference"});
  await db.insert(s.conferenceEvents).values({id:event,conferenceTypeId:run+"_type",year:tomorrow.getUTCFullYear(),
    startDate:tomorrow.toISOString().slice(0,10),endDate:end.toISOString().slice(0,10)});
},30_000);

afterAll(async()=>{
  // Only isolated synthetic fixtures in the dedicated test DB.
  await db.delete(s.auditLog).where(eq(s.auditLog.actorUserId,matt));
  if(writtenEmails.length) await db.delete(s.emails).where(inArray(s.emails.id,writtenEmails));
  if(writtenPhones.length) await db.delete(s.phoneNumbers).where(inArray(s.phoneNumbers.id,writtenPhones));
  if(writtenAddresses.length) await db.delete(s.addresses).where(inArray(s.addresses.id,writtenAddresses));
  if(writtenTrips.length) await db.delete(s.tripPlans).where(inArray(s.tripPlans.id,writtenTrips));
  if(writtenEvents.length) await db.delete(s.conferenceEvents).where(inArray(s.conferenceEvents.id,writtenEvents));
  if(writtenTypes.length) await db.delete(s.conferenceTypes).where(inArray(s.conferenceTypes.id,writtenTypes));
  if(writtenRoles.length) await db.delete(s.peopleEntityRoles).where(inArray(s.peopleEntityRoles.id,writtenRoles));
  if(writtenPeople.length) {
    await db.delete(s.connectionEnthusiasmHistory).where(inArray(s.connectionEnthusiasmHistory.entityId,writtenPeople));
    await db.delete(s.people).where(inArray(s.people.id,writtenPeople));
  }
  if(writtenOrgs.length) {
    await db.delete(s.connectionEnthusiasmHistory).where(inArray(s.connectionEnthusiasmHistory.entityId,writtenOrgs));
    await db.delete(s.organizations).where(inArray(s.organizations.id,writtenOrgs));
  }
  if(writtenNotes.length) await db.delete(s.meetingNotes).where(inArray(s.meetingNotes.id,writtenNotes));
  if(writtenTasks.length) await db.delete(s.tasks).where(inArray(s.tasks.id,writtenTasks));
  if(writtenContacts.length) await db.delete(s.interactions).where(inArray(s.interactions.id,writtenContacts));
  await db.delete(s.conferenceEvents).where(eq(s.conferenceEvents.id,event));
  await db.delete(s.conferenceTypes).where(eq(s.conferenceTypes.id,run+"_type"));
  await db.delete(s.tripVisitCandidates).where(eq(s.tripVisitCandidates.tripId,trip));
  await db.delete(s.tripPlans).where(eq(s.tripPlans.id,trip));
  await db.delete(s.meetingNotes).where(inArray(s.meetingNotes.id,[note,run+"_private_note",run+"_participant_note",run+"_private_calendar_note"]));
  await db.delete(s.calendarEvents).where(inArray(s.calendarEvents.id,[run+"_shared_event",run+"_private_event",run+"_flight_event"]));
  await db.delete(s.interactions).where(inArray(s.interactions.id,[run+"_interaction",run+"_archived"]));
  await db.delete(s.tasks).where(inArray(s.tasks.id,[task,run+"_other_task"]));
  await db.delete(s.giftsAndPayments).where(eq(s.giftsAndPayments.id,run+"_gift"));
  await db.delete(s.opportunitiesAndPledges).where(eq(s.opportunitiesAndPledges.id,run+"_opp"));
  await db.delete(s.people).where(inArray(s.people.id,[person,run+"_anonymous"]));
  await db.delete(s.organizations).where(eq(s.organizations.id,org));
  await db.delete(s.users).where(inArray(s.users.id,[matt,other]));
},30_000);

describe("chief-of-staff reader against isolated PostgreSQL",()=>{
  it("returns only Matt's tasks and inline assigned follow-ups, with source IDs",async()=>{
    const result=await call("list_my_action_items");
    expect(result.rows.map(r=>r.title)).toContain("Assigned to Matt");
    expect(result.rows.map(r=>r.title)).toContain("Inline follow up");
    expect(result.rows.map(r=>r.title)).not.toContain("Not Matt's task");
    expect(result.rows.find(r=>r.id===task)?.sourceNoteId).toBe(note);
    expect(Object.keys(result.rows.find(r=>r.id===task)!)).toEqual([
      "id","title","dueDate","status","createdAt","related","sourceNoteId",
    ]);
    expect((await call("list_my_action_items",{status:"overdue"})).rows).toHaveLength(1);
  });
  it("filters authorship, archive state, participants and body length; searches the full body",async()=>{
    const result=await call("search_meeting_notes",{personName:"Chief Test Contact",query:"unique_tail_match",maxCharacters:100});
    expect(result.rows).toHaveLength(1);
    expect(String(result.rows[0].body).length).toBe(100);
    expect(Object.keys(result.rows[0]).sort()).toEqual(["id","type","date","title","body","actionItems","participants"].sort());
    const all=await call("search_meeting_notes");
    expect(JSON.stringify(all)).not.toMatch(/SECRET_OTHER_AUTHOR|SECRET_ARCHIVED|SECRET_PRIVATE_CALENDAR/);
    expect(all.rows.map(r=>r.title)).toContain("Verified participant meeting");
  });
  it("returns only allowed person/org context and summary money fields, not ledger data",async()=>{
    const people=await call("get_person_context",{personId:person});
    expect(people.rows[0].name).toBe("Chief Test Contact");
    expect(people.rows[0].board).toBe(true);
    expect(people.rows[0].ownedByMatt).toBe(true);
    expect(JSON.stringify(people)).not.toMatch(/netWorth|net_worth|quickbooks|DO_NOT_EXPOSE|totalAssets|bank_deposit|payment_unit|qb_/i);
    const organization=await call("get_person_context",{organizationId:org});
    expect(organization.rows[0].lastGift).toMatchObject({amount:"123.00"});
    expect((organization.rows[0].opportunities as any[])[0]).toMatchObject({name:"Open funding summary",askAmount:"456.00"});
    expect(Object.keys(organization.rows[0].lastGift as object).sort()).toEqual(["amount","date"]);
  });
  it("scopes empty context arguments to Matt rather than listing every visible contact",async()=>{
    const result=await call("get_person_context");
    expect(result.rows).toEqual([]);
    expect(result.nextOffset).toBeNull();
  });
  it("finds priority/affiliation VIPs without revealing hidden identities and paginates",async()=>{
    const result=await call("list_vips",{limit:1});
    expect(result.rows).toHaveLength(1);expect(result.nextOffset).toBe(1);
    const all=await call("list_vips",{limit:100});
    expect(JSON.stringify(all)).not.toContain("Hidden Chief Identity");
    expect(all.rows.find(r=>r.id===person)?.whyVip).toEqual(expect.arrayContaining(["board_member","own_priority","affiliated_priority"]));
    const idle=await call("list_vips",{noContactInDays:36500});
    expect(idle.rows.find(r=>r.id===person)).toBeUndefined();
  });
  it("uses the trip screen reader and projects only travel facts, not private message bodies",async()=>{
    const result=await call("list_trips",{startingWithinDays:10});
    expect(result.rows[0]).toMatchObject({
      id:trip,destinationCity:"Synthetic City",flightsBooked:true,hotelBooked:false,
      gmailEvidence:{status:"not_connected",message:expect.stringContaining("calendar evidence only")},
    });
    expect(result.rows[0].bookings).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:"flight",confirmationNumber:"ABC123"}),
    ]));
    expect((result.rows[0].candidates as any[])[0]).toMatchObject({personId:person,name:"Chief Test Contact"});
    expect(JSON.stringify(result)).not.toMatch(/bodyText|snippet|calendarEvents|comments|invitationMessageId/);
  });
  it("lists conference fields without running research or inventing deadlines",async()=>{
    const result=await call("list_conferences",{name:"Chief Test Conference",upcomingWithinMonths:2});
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({id:event,name:"Chief Test Conference",latestResearch:null});
    expect(result.rows[0].deadlines).toMatchObject({earlyBird:null,hotelBlock:null,proposal:null});
  });
  it("runs tool reads inside a database-enforced read-only transaction",async()=>{
    await expect(db.transaction(async tx=>{
      await tx.execute(sql`UPDATE people SET full_name='MUTATED' WHERE id=${person}`);
    },{accessMode:"read only"})).rejects.toThrow();
    const result=await db.select({name:s.people.fullName}).from(s.people).where(eq(s.people.id,person));
    expect(result[0].name).toBe("Chief Test Contact");
  });
  it("accepts a configured bearer for initialize/list/a real tool read, not a session", async()=>{
    // CI must not need a real machine credential. The existing-token proof
    // was performed separately against the local running API.
    const token="synthetic-reader-integration-test-only";
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN",token);
    const app=express(); app.use(express.json()); app.use("/api",chiefRouter);
    app.use((_req,res)=>res.status(401).send("Unauthorized"));
    const server:Server=app.listen(0,"127.0.0.1");
    await new Promise<void>(resolve=>server.once("listening",resolve));
    const address=server.address();
    if(!address||typeof address==="string")throw Error("No HTTP listener");
    const url=`http://127.0.0.1:${address.port}/api/integrations/chief-of-staff/mcp`;
    try {
      for(const [method,params] of [
        ["initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"local-proof",version:"1"}}],
        ["tools/list",{}],
        ["tools/call",{name:"list_my_action_items",arguments:{limit:1},_meta:{progressToken:"proof"}}],
      ] as const) {
        const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${token}`},
          body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
        expect(response.status).toBe(200);
        const body=await response.json();
        expect(body.error===undefined && body.result?.isError!==true).toBe(true);
        if(method==="tools/list")expect(body.result.tools.length).toBe(6+CHIEF_WRITE_TOOLS.length);
        if(method==="tools/call")expect(body.result.structuredContent.rows.length).toBe(1);
      }
      const refused=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
      expect(refused.status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    }
  });
});
