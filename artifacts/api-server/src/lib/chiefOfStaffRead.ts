import { db } from "@workspace/db";
import { giftsAndPayments, opportunitiesAndPledges } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";
import { personGivingScope } from "./personGivingScope";
import { personLastContactedExpr } from "./contactLastContact";
import { calendarEventVisibleToCaller } from "./calendarEventSelect";
import { identityVisibleSql } from "./identityVisibility";
import { effectiveProjectedCloseDateSql } from "./effectiveProjectedCloseDate";
import { CHIEF_EMAIL, type ChiefArgs, type ChiefToolName } from "./chiefOfStaffSchemas";
import { readChiefTrips } from "./chiefOfStaffTrips";

export { CHIEF_EMAIL } from "./chiefOfStaffSchemas";
export type ChiefViewer = { id: string; email: string; role: string };
type Row = Record<string, unknown>;
type Reader = (query: SQL) => Promise<Row[]>;
let viewerPromise: Promise<ChiefViewer> | undefined;

export async function resolveViewer(): Promise<ChiefViewer> {
  viewerPromise ??= db.execute(sql`
    SELECT id, email, role::text FROM users
    WHERE lower(email) = ${CHIEF_EMAIL} AND archived_at IS NULL
      AND role::text IN ('admin','team_member')
    LIMIT 2
  `).then((result) => {
    if (result.rows.length !== 1) throw new Error("Chief-of-staff team user unavailable");
    return result.rows[0] as ChiefViewer;
  });
  return viewerPromise;
}

// Hidden identities are omitted, including their emails, not merely renamed.
export function identityVisible(alias: string, viewer: ChiefViewer): SQL {
  if (!["p", "o"].includes(alias)) throw new Error("Invalid identity alias");
  const a = sql.raw(alias);
  return identityVisibleSql(sql`${a}.anonymous`,sql`${a}.owner_user_id`,viewer);
}
function participants(personIds: SQL, orgIds: SQL, v: ChiefViewer): SQL {
  return sql`COALESCE((SELECT jsonb_agg(x) FROM (
    SELECT p.id, p.full_name AS name, 'person' AS type FROM people p
    WHERE p.id=ANY(${personIds}) AND p.archived_at IS NULL AND ${identityVisible("p",v)}
    UNION ALL
    SELECT o.id,o.name,'organization' FROM organizations o
    WHERE o.id=ANY(${orgIds}) AND o.archived_at IS NULL AND ${identityVisible("o",v)}
    LIMIT 100
  ) x), '[]'::jsonb)`;
}
function eventParticipant(eventId: SQL, v: ChiefViewer): SQL {
  return sql`EXISTS(SELECT 1 FROM calendar_events WHERE id=${eventId}
    AND ${calendarEventVisibleToCaller(v.id)}
    AND (calendar_user_id=${v.id} OR lower(organizer_email)=${v.email}
      OR EXISTS(SELECT 1 FROM unnest(attendee_emails) e WHERE lower(e)=${v.email})))`;
}
export function noteVisible(alias: "n" | "m", v: ChiefViewer): SQL {
  const a=sql.raw(alias);
  const author=alias==="m"?sql.raw("m.creator_user_id"):sql.raw("n.author_user_id");
  return sql`(${author}=${v.id} OR ${eventParticipant(sql`${a}.calendar_event_id`,v)})
    AND (${a}.calendar_event_id IS NULL OR EXISTS(SELECT 1 FROM calendar_events
      WHERE id=${a}.calendar_event_id AND ${calendarEventVisibleToCaller(v.id)}))`;
}
function actionItems(value: SQL): SQL {
  return sql`COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'title',left(item->>'title',2000),'dueDate',item->>'dueDate',
    'assigneeName',item->>'assigneeName','taskId',item->>'promotedTaskId'))
    FROM (SELECT value AS item FROM jsonb_array_elements(COALESCE(${value},'[]'::jsonb)) LIMIT 100) items),'[]'::jsonb)`;
}
export function pageRows(rows: Row[], limit: number, offset: number) {
  return { rows: rows.slice(0,limit), limit, offset, nextOffset: rows.length>limit?offset+limit:null };
}

async function actionList(read: Reader, v: ChiefViewer, a: Extract<ChiefArgs,{status: unknown}>) {
  return read(sql`WITH assigned AS (SELECT t.id,t.title,t.due_date::text AS "dueDate",t.status::text AS status,
    t.created_at AS "createdAt",${participants(sql`t.person_ids`,sql`t.organization_ids`,v)} AS related,
    (SELECT m.id FROM meeting_notes m WHERE ${noteVisible("m",v)}
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(m.action_items) item
        WHERE item->>'promotedTaskId'=t.id) ORDER BY m.id LIMIT 1) AS "sourceNoteId"
    FROM tasks t WHERE t.assignee_user_id=${v.id}
    UNION ALL
    SELECT m.id||':'||item.ordinality,left(item.value->>'title',2000),
      item.value->>'dueDate','open',m.created_at,
      ${participants(sql`m.person_ids`,sql`m.organization_ids`,v)},m.id
    FROM meeting_notes m CROSS JOIN LATERAL jsonb_array_elements(m.action_items) WITH ORDINALITY item
    WHERE ${noteVisible("m",v)} AND nullif(item.value->>'promotedTaskId','') IS NULL
      AND lower(btrim(item.value->>'assigneeName')) IN ('matt','matthew','matt kramer','matthew kramer',${v.email})
    )
    SELECT * FROM assigned WHERE (${a.status}='all' OR status='open')
      AND (${a.status}<>'overdue' OR "dueDate"<CURRENT_DATE::text)
      AND (${a.dueBefore??null}::text IS NULL OR "dueDate"<${a.dueBefore??null})
    ORDER BY "dueDate" ASC NULLS LAST,id LIMIT ${a.limit+1} OFFSET ${a.offset}`);
}

export function noteQuery(v: ChiefViewer, args: {
  query?: string; personName?: string; organizationName?: string; from?: string; to?: string;
  maxCharacters: number; limit: number; offset: number; personId?: string; organizationId?: string;
}): SQL {
  const participant = sql`EXISTS(SELECT 1 FROM people p JOIN emails e ON e.person_id=p.id
    WHERE p.id=ANY(i.person_ids) AND lower(e.email)=${v.email})`;
  return sql`WITH visible_notes AS (
    SELECT m.id,'meeting' AS type,m.meeting_date::timestamptz AS date,m.title,
      concat_ws(E'\\n\\n',m.manual_notes,m.raw_transcript,m.ai_summary) AS body,
      m.person_ids,m.organization_ids,${actionItems(sql`m.action_items`)} AS "actionItems"
    FROM meeting_notes m WHERE ${noteVisible("m",v)}
    UNION ALL
    SELECT i.id,'interaction',i.occurred_at,i.summary,coalesce(i.notes,''),
      i.person_ids,i.organization_ids,'[]'::jsonb FROM interactions i
      WHERE i.archived_at IS NULL AND (i.owner_user_id=${v.id} OR ${participant})
    UNION ALL
    SELECT n.id,'note',n.created_at,'Note',n.body,
      n.person_ids,n.organization_ids,'[]'::jsonb FROM notes n
      WHERE n.archived_at IS NULL AND ${noteVisible("n",v)}
  )
  SELECT id,type,date,title,left(body,${args.maxCharacters}) AS body,"actionItems",${participants(sql`x.person_ids`,sql`x.organization_ids`,v)} AS participants
  FROM visible_notes x WHERE
    (${args.from??null}::date IS NULL OR x.date>=${args.from??null}::date)
    AND (${args.to??null}::date IS NULL OR x.date<${args.to??null}::date+INTERVAL '1 day')
    AND (${args.query??null}::text IS NULL OR x.title ILIKE '%'||${args.query??null}||'%' OR x.body ILIKE '%'||${args.query??null}||'%')
    AND (${args.personId??null}::text IS NULL OR ${args.personId??null}=ANY(x.person_ids))
    AND (${args.organizationId??null}::text IS NULL OR ${args.organizationId??null}=ANY(x.organization_ids))
    AND (${args.personName??null}::text IS NULL OR EXISTS(SELECT 1 FROM people p WHERE
      p.id=ANY(x.person_ids) AND ${identityVisible("p",v)} AND p.full_name ILIKE '%'||${args.personName??null}||'%'))
    AND (${args.organizationName??null}::text IS NULL OR EXISTS(SELECT 1 FROM organizations o WHERE
      o.id=ANY(x.organization_ids) AND ${identityVisible("o",v)} AND o.name ILIKE '%'||${args.organizationName??null}||'%'))
  ORDER BY date DESC,id,type LIMIT ${args.limit+1} OFFSET ${args.offset}`;
}

function entityQuery(v: ChiefViewer): SQL {
  return sql`WITH entities AS (
    SELECT p.id,'person' AS type,p.full_name AS name,p.priority::text,p.owner_user_id,
      ${personLastContactedExpr(sql`p.id`,sql`p.last_contacted`)} AS last_contacted,
      EXISTS(SELECT 1 FROM people_entity_roles r WHERE r.person_id=p.id AND r.current='current'
        AND r.connection::text='board_member') AS board,
      EXISTS(SELECT 1 FROM people_entity_roles r WHERE r.person_id=p.id AND r.current='current'
        AND r.connection::text='principal') AS leadership,
      EXISTS(SELECT 1 FROM people_entity_roles r JOIN organizations o ON o.id=r.organization_id
        WHERE r.person_id=p.id AND r.current='current' AND o.archived_at IS NULL
          AND ${identityVisible("o",v)} AND o.priority::text IN ('top','high')) AS affiliated_priority
    FROM people p WHERE p.archived_at IS NULL AND ${identityVisible("p",v)}
    UNION ALL
    SELECT o.id,'organization',o.name,o.priority::text,o.owner_user_id,o.last_contacted,
      false,
      false,false FROM organizations o WHERE o.archived_at IS NULL AND ${identityVisible("o",v)}
  )`;
}
function donorScope(id: string, type: string, table: typeof giftsAndPayments | typeof opportunitiesAndPledges): SQL {
  return type==="person"?personGivingScope(id,table):sql`${table.organizationId}=${id}`;
}
const aliasedOpportunityDonor = {
  individualGiverPersonId:sql`op.individual_giver_person_id`,
  householdId:sql`op.household_id`,organizationId:sql`op.organization_id`,
};
async function entities(read: Reader,v: ChiefViewer,a: ChiefArgs, vip: boolean) {
  const c=a as Extract<ChiefArgs,{type:unknown}>;
  const f=a as Extract<ChiefArgs,{noContactInDays?:unknown}>;
  return read(sql`${entityQuery(v)} SELECT e.id,e.type,e.name,e.priority,e.board,e.leadership,
    e.affiliated_priority AS "affiliatedHighPriority",e.last_contacted AS "lastContactDate",
    e.owner_user_id AS "ownerId",u.display_name AS owner,
    coalesce((SELECT jsonb_agg(address) FROM (SELECT em.email AS address FROM emails em
      WHERE (e.type='person' AND em.person_id=e.id) OR (e.type='organization' AND em.organization_id=e.id)
      ORDER BY em.id LIMIT 100) q),'[]'::jsonb) AS emails,
    EXISTS(SELECT 1 FROM opportunities_and_pledges op WHERE op.archived_at IS NULL
      AND op.status::text IN ('open','pledge') AND
      ((e.type='person' AND ${personGivingScope(sql`e.id`,aliasedOpportunityDonor)})
        OR (e.type='organization' AND op.organization_id=e.id))) AS "openFunding",
    COALESCE((SELECT jsonb_agg(x) FROM (SELECT o.id,o.name,o.priority::text AS priority
      FROM people_entity_roles r JOIN organizations o ON o.id=r.organization_id
      WHERE e.type='person' AND r.person_id=e.id AND r.current='current'
        AND o.archived_at IS NULL AND ${identityVisible("o",v)}
      ORDER BY o.name,o.id LIMIT 100) x),'[]'::jsonb) AS organizations
    FROM entities e LEFT JOIN users u ON u.id=e.owner_user_id WHERE
    (${vip} OR
      ((${c.type??"both"}='both' OR e.type=${c.type??"both"})
      AND (${c.personId??null}::text IS NULL OR (e.type='person' AND e.id=${c.personId??null}))
      AND (${c.organizationId??null}::text IS NULL OR (e.type='organization' AND e.id=${c.organizationId??null}))
      AND (${c.name??null}::text IS NULL OR e.name ILIKE '%'||${c.name??null}||'%')
      AND (${c.email??null}::text IS NULL OR EXISTS(SELECT 1 FROM emails em WHERE
        lower(em.email)=lower(${c.email??null}) AND
        ((e.type='person' AND em.person_id=e.id) OR (e.type='organization' AND em.organization_id=e.id))))))
    AND (${f.since??null}::date IS NULL OR e.last_contacted>=${f.since??null}::date)
    AND (${f.noContactInDays??null}::integer IS NULL OR e.last_contacted IS NULL
      OR e.last_contacted<CURRENT_DATE-${f.noContactInDays??null}::integer)
    ${vip?sql`AND (e.board OR e.priority IN ('top','high') OR e.affiliated_priority OR EXISTS(
      SELECT 1 FROM opportunities_and_pledges op WHERE op.archived_at IS NULL AND op.status::text IN ('open','pledge')
      AND ((e.type='person' AND ${personGivingScope(sql`e.id`,aliasedOpportunityDonor)})
        OR (e.type='organization' AND op.organization_id=e.id))))`:sql``}
    ORDER BY e.name,e.type,e.id LIMIT ${a.limit+1} OFFSET ${a.offset}`);
}

async function contextDetails(read: Reader,v: ChiefViewer,e: Row,limit: number,offset: number) {
  const id=String(e.id), type=String(e.type);
  const roles=await read(sql`SELECT p.id AS "personId",p.full_name AS "personName",
    o.id AS "organizationId",o.name AS organization,o.priority::text AS "organizationPriority",
    r.connection::text AS role,r.external_title_or_role AS title,r.primary_contact AS "primaryContact"
    FROM people_entity_roles r JOIN people p ON p.id=r.person_id
      JOIN organizations o ON o.id=r.organization_id
    WHERE r.current='current' AND p.archived_at IS NULL AND o.archived_at IS NULL
      AND ${identityVisible("p",v)} AND ${identityVisible("o",v)}
      AND (${type}='person' AND r.person_id=${id} OR ${type}='organization' AND r.organization_id=${id})
    ORDER BY r.primary_contact DESC,r.id LIMIT ${limit+1} OFFSET ${offset}`);
  const opportunities=await read(sql`SELECT ${opportunitiesAndPledges.id} AS id,
    ${opportunitiesAndPledges.name} AS name,${opportunitiesAndPledges.stage}::text AS stage,
    ${opportunitiesAndPledges.status}::text AS status,${opportunitiesAndPledges.askAmount} AS "askAmount",
    ${opportunitiesAndPledges.awardedAmount} AS "committedAmount",
    ${effectiveProjectedCloseDateSql(opportunitiesAndPledges.projectedCloseDate,opportunitiesAndPledges.projectedCloseMonthsOut)} AS "expectedDate"
    FROM ${opportunitiesAndPledges} WHERE ${opportunitiesAndPledges.archivedAt} IS NULL
      AND ${opportunitiesAndPledges.status}::text IN ('open','pledge')
      AND ${donorScope(id,type,opportunitiesAndPledges)}
    ORDER BY ${opportunitiesAndPledges.id} LIMIT ${limit+1} OFFSET ${offset}`);
  const gifts=await read(sql`SELECT ${giftsAndPayments.dateReceived} AS date,${giftsAndPayments.amount} AS amount
    FROM ${giftsAndPayments} WHERE ${giftsAndPayments.archivedAt} IS NULL
      AND ${donorScope(id,type,giftsAndPayments)}
    ORDER BY ${giftsAndPayments.dateReceived} DESC NULLS LAST,${giftsAndPayments.id} LIMIT 1`);
  const notes=await read(noteQuery(v,{limit:3,offset:0,maxCharacters:2000,
    ...(type==="person"?{personId:id}:{organizationId:id})}));
  const channels=await read(sql`SELECT channel FROM (
    SELECT i.kind::text AS channel,i.occurred_at AS at FROM interactions i
      WHERE i.archived_at IS NULL AND ${id}=ANY(i.person_ids) AND i.occurred_at<=NOW()
    UNION ALL SELECT 'email',m.sent_at FROM email_messages m
      WHERE ${id}=ANY(m.matched_person_ids) AND m.sent_at<=NOW() AND (NOT m.is_private OR m.mailbox_user_id=${v.id})
    UNION ALL SELECT 'calendar',calendar_events.start_at FROM calendar_events
      WHERE ${id}=ANY(matched_person_ids) AND start_at<=NOW() AND status IS DISTINCT FROM 'cancelled'
        AND ${calendarEventVisibleToCaller(v.id)}
  ) contacts WHERE at::date=${e.lastContactDate??null}::date ORDER BY at DESC,channel LIMIT 1`);
  return {...e,ownedByMatt:e.ownerId===v.id,
    roles:roles.slice(0,limit),rolesNextOffset:roles.length>limit?offset+limit:null,
    opportunities:opportunities.slice(0,limit),opportunitiesNextOffset:opportunities.length>limit?offset+limit:null,
    lastGift:gifts[0]??null,lastContactChannel:channels[0]?.channel??null,
    recentNotes:notes.slice(0,3)};
}

async function conferences(read: Reader,v: ChiefViewer,a: Extract<ChiefArgs,{upcomingWithinMonths?:unknown}>) {
  return read(sql`SELECT e.id,coalesce(e.name_override,t.display_name) AS name,e.start_date AS "startDate",
    e.end_date AS "endDate",e.location AS city,t.website_url AS website,
    NULL::text AS "registrationUrl",e.attendee_site_url AS "attendeeSiteUrl",
    e.status AS "wildflowerAttendance",left(e.notes,2000) AS notes,
    (SELECT jsonb_agg(x) FROM (SELECT a.status,a.registration_listed AS "registrationListed"
      FROM conference_attendance a JOIN emails em ON em.person_id=a.person_id
      WHERE a.conference_event_id=e.id AND lower(em.email)=${v.email} LIMIT 1) x) AS "mattAttendance",
    (SELECT jsonb_build_object('status',r.status,'completedAt',r.completed_at,
      'summary',left(r.evidence::text,2000)) FROM conference_research_requests r
      WHERE r.conference_event_id=e.id AND r.status='completed'
      ORDER BY r.completed_at DESC,r.id DESC LIMIT 1) AS "latestResearch",
    jsonb_build_object('earlyBird',null,'hotelBlock',null,'proposal',null,
      'availability','No structured deadline fields; see notes and research') AS deadlines
    FROM conference_events e JOIN conference_types t ON t.id=e.conference_type_id
    WHERE t.active AND (${a.name??null}::text IS NULL OR coalesce(e.name_override,t.display_name) ILIKE '%'||${a.name??null}||'%')
      AND (${a.upcomingWithinMonths??null}::integer IS NULL OR
        e.start_date BETWEEN CURRENT_DATE AND CURRENT_DATE+${a.upcomingWithinMonths??null}*INTERVAL '1 month')
    ORDER BY e.start_date ASC NULLS LAST,e.id LIMIT ${a.limit+1} OFFSET ${a.offset}`);
}

export async function readChiefOfStaffTool(name: ChiefToolName,args: ChiefArgs): Promise<ReturnType<typeof pageRows>> {
  const viewer=await resolveViewer();
  // PostgreSQL enforces CRM read-only access, not just MCP annotations.
  // The trip reader's shared Google token store maintains only Matt's own
  // credentials through the global connection, outside this transaction.
  return db.transaction(async tx=>{
    await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
    const read: Reader=async query=>(await tx.execute(query)).rows as Row[];
    if(name==="list_trips") return readChiefTrips(read,viewer,args as Parameters<typeof readChiefTrips>[2]);
    let rows: Row[];
    if(name==="list_my_action_items") rows=await actionList(read,viewer,args as Parameters<typeof actionList>[2]);
    else if(name==="search_meeting_notes") rows=await read(noteQuery(viewer,args as Parameters<typeof noteQuery>[1]));
    else if(name==="list_conferences") rows=await conferences(read,viewer,args as Parameters<typeof conferences>[2]);
    else {
      rows=await entities(read,viewer,args,name==="list_vips");
      rows=await Promise.all(rows.slice(0,args.limit+1).map(async row=>{
        if(name==="get_person_context") return contextDetails(read,viewer,row,args.limit,
          (args as Extract<ChiefArgs,{relatedOffset:unknown}>).relatedOffset);
        return {...row,whyVip:[
          ...(row.board?["board_member"]:[]),...(["top","high"].includes(String(row.priority))?["own_priority"]:[]),
          ...(row.affiliatedHighPriority?["affiliated_priority"]:[]),...(row.openFunding?["open_opportunity_or_pledge"]:[]),
        ]};
      }));
    }
    return pageRows(rows,args.limit,args.offset);
  },{accessMode:"read only",isolationLevel:"repeatable read"});
}
