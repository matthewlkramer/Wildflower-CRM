import { personPrincipalOrganizations } from "../lib/personGivingScope";
import { recordNewsletterPreference } from "../lib/newsletterPreferences";
import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import {
  people,
  peopleEntityRoles,
  emails,
  phoneNumbers,
  addresses,
  connectionEnthusiasmHistory,
  households,
  regions,
  users,
} from "@workspace/db/schema";
import { getAppUser } from "../lib/appRequest";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  ilike,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  ListPeopleQueryParams,
  CreatePersonBody,
  UpdatePersonBody,
  BulkUpdatePeopleBody,
  BulkArchivePeopleBody,
  regionDisplayName,
  userDisplayName,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { personLastContactedExpr } from "../lib/contactLastContact";
import { expandRegionIdsForFilter } from "../lib/regionContainment";
import {
  asyncHandler,
  newId,
  normalizeArrayQuery,
  notFound,
  parseBoolQuery,
  parseOrBadRequest,
  parsePagination,
  paramId,
  splitBlank,
} from "../lib/helpers";
import { auditCreate, auditUpdate } from "../lib/audit";
import { executeBulkUpdate, reconcileArrayColumns } from "../lib/bulkUpdate";
import {
  activeOnlyUnlessAdmin,
  archiveOne,
  executeBulkArchive,
  requireAdmin,
  unarchiveOne,
} from "../lib/archive";
import { mergeEntity, PERSON_MERGE_CONFIG } from "../lib/mergeEntities";
import { inArray } from "drizzle-orm";
import {
  peopleEntityRolesQuery,
  maskPeopleEntityRoles,
} from "../lib/peopleRolesSelect";
import { ANON_LABEL, canSeeIdentity, getViewer, maskName, type Viewer } from "../lib/identityVisibility";
import { ActivityMutationError, auditActivityMutation, guardConnectorEdit, requireMutationActor, requireVisibleReferences, type MutationOrigin } from "../lib/activityMutations";
import { activityCommandResponse } from "../lib/chiefCommand";
import { isFlaggedForResearch } from "../lib/flaggedForResearch";
import { csvFilename, csvLine } from "../lib/csvExport";
import {
  EXPORT_BATCH_SIZE,
  loadExportContext,
  parseFieldsParam,
  PEOPLE_EXPORT_FIELDS,
  selectExportFields,
} from "../lib/csvExportFields";
import { syncPersonToFlodeskInBackground } from "../lib/flodeskSync";
import { generateRelationshipSummary } from "../lib/relationshipSummary";
import { userPickerVisibility } from "../lib/userDirectory";

// JSON object shape carried by the active/past organization-name aggregates so
// the consumer can mask anonymous org names server-side (see maskOrgNameList).
type OrgNameAgg = {
  id: string;
  name: string | null;
  anonymous: boolean | null;
  ownerUserId: string | null;
};

// Map an aggregated list of orgs back to the public string[] shape, replacing
// anonymous orgs the viewer can't see with "Anonymous". Preserves null (the
// ARRAY_AGG/JSONB_AGG "no rows" sentinel) so the response shape is unchanged.
function maskOrgNameList(
  list: OrgNameAgg[] | null,
  viewer: Viewer,
): string[] | null {
  if (!list) return null;
  return list
    .map((o) =>
      maskName(
        o.name,
        { anonymous: o.anonymous, ownerUserId: o.ownerUserId },
        viewer,
      ),
    )
    .filter((n): n is string => n !== null);
}

// Replace the active/past organization-name aggregates on a peopleListSelect
// row with the masked string[] shape.
function maskPersonRow<
  T extends {
    activeOrganizationNames: OrgNameAgg[] | null;
    pastOrganizationNames: OrgNameAgg[] | null;
  },
>(row: T, viewer: Viewer) {
  return {
    ...row,
    activeOrganizationIds:
      row.activeOrganizationNames?.map((organization) => organization.id) ??
      null,
    activeOrganizationNames: maskOrgNameList(
      row.activeOrganizationNames,
      viewer,
    ),
    pastOrganizationNames: maskOrgNameList(row.pastOrganizationNames, viewer),
  };
}

const PEOPLE_ARRAY_PARAMS = [
  "capacityRating",
  "connectionStatus",
  "enthusiasm",
  "ownerUserId",
  "priority",
  "regionIds",
  "newsletterStatus",
] as const;

// Derived newsletter status WHERE fragments. `unsubscribed` wins over
// the `newsletter` flag (matches the detail-page display + Flodesk
// precedence), so the three statuses are mutually exclusive and cover
// every row.
const NEWSLETTER_STATUS_SQL: Record<string, SQL> = {
  subscribed: sql`(${people.newsletter} = true AND ${people.unsubscribedToNewsletter} = false)`,
  unsubscribed: sql`${people.unsubscribedToNewsletter} = true`,
  not_subscribed: sql`(${people.newsletter} = false AND ${people.unsubscribedToNewsletter} = false)`,
};

const router: IRouter = Router();
router.use(requireAuth);

async function primaryHouseholdIsAvailable(id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: households.id, archivedAt: households.archivedAt })
    .from(households)
    .where(eq(households.id, id))
    .limit(1);
  return Boolean(row && !row.archivedAt);
}

// Server-computed aggregates appended to every list row. Each is a
// correlated subquery scoped to `people.id` so we get one number per
// row without an explicit GROUP BY (and without needing CTEs that
// would force two round-trips). Lifetime giving and most-recent gift
// both fold in gifts to households the person is a member of — per
// the agreed rule, members claim the full household amount with no
// splitting. See replit.md "lifetime giving" decision.
//
// NB: the outer-scope reference must be written as the raw fragment
// `"people"."id"` rather than `${people.id}`. Drizzle inlines column
// objects as bare `"id"` here, which Postgres flags as ambiguous in
// any subquery whose own FROM table also has an `id` column
// (people_entity_roles, opportunities_and_pledges, funders, …).
const PEOPLE_ID = sql.raw(`"people"."id"`);

// The imported last_contacted date is historical baseline evidence. New
// Gmail, Calendar, and logged interactions do not write back to that column,
// so derive the visible date here instead of adding sync-time write paths.
// Private communication contributes to the date for everyone, while its
// message/event details remain protected by their normal read permissions.
function peopleLastContactedExpr(): SQL {
  return personLastContactedExpr(PEOPLE_ID);
}

// Rollup expressions are defined once and reused by both the SELECT
// (cast/aliased) and the presence WHERE filters so the two can never
// drift. Each is a correlated fragment scoped to `people.id`.
// Look up the person's credited organizations first, so Postgres can use
// the gift organization index instead of evaluating attribution for each gift.
const peopleOrgCreditGifts = sql`
  FROM (${personPrincipalOrganizations(PEOPLE_ID)}) credited
  JOIN gifts_and_payments g ON g.organization_id = credited.organization_id
  WHERE "people"."archived_at" IS NULL AND g.archived_at IS NULL
`;
const peopleLifetimeGivingExpr = sql`(
  COALESCE(
    (SELECT SUM(amount) FROM gifts_and_payments
      WHERE individual_giver_person_id = ${PEOPLE_ID} AND archived_at IS NULL),
    0
  ) + COALESCE(
    (SELECT SUM(amount) FROM gifts_and_payments
      WHERE archived_at IS NULL
        AND household_id = ${sql.raw(`"people"."primary_household_id"`)}),
    0
  ) + COALESCE(
    (SELECT SUM(g.amount) ${peopleOrgCreditGifts}),
    0
  )
)`;
const peopleMostRecentGiftExpr = sql`(
  SELECT MAX(d) FROM (
    SELECT MAX(date_received) AS d FROM gifts_and_payments
      WHERE individual_giver_person_id = ${PEOPLE_ID} AND archived_at IS NULL
    UNION ALL
    SELECT MAX(date_received) AS d FROM gifts_and_payments
      WHERE archived_at IS NULL
        AND household_id = ${sql.raw(`"people"."primary_household_id"`)}
    UNION ALL
    SELECT MAX(g.date_received) AS d ${peopleOrgCreditGifts}
  ) AS _gift_dates
)`;
const peopleOpenOppCountExpr = sql`(
  SELECT COUNT(*)::int FROM opportunities_and_pledges
    WHERE individual_giver_person_id = ${PEOPLE_ID} AND status = 'open'
)`;
// Funders are organizations; the retired funder_id column no longer exists.
// True when the person holds at least one current organization role.
const peopleActiveAffiliationExists = sql`EXISTS (
  SELECT 1 FROM people_entity_roles per
  WHERE per.person_id = ${PEOPLE_ID}
    AND per.current = 'current'
    AND per.organization_id IS NOT NULL
)`;

// The Wildflower Foundation organization (name "Wildflower Foundation", email
// domain wildflowerschools.org). People with a *current* role here are internal
// staff ("foundation partners"); the individuals list hides them by default via
// the showFoundationPartners toggle. The org PK is an Airtable record id (stable
// across dev/prod since both seed from the same base).
const FOUNDATION_ORG_ID = "rec6Imee3i0zIjcJ8";
const peopleCurrentFoundationRoleExists = sql`EXISTS (
  SELECT 1 FROM people_entity_roles per
  WHERE per.person_id = ${PEOPLE_ID}
    AND per.current = 'current'
    AND per.organization_id = ${FOUNDATION_ORG_ID}
)`;

// Default list sort key. Mirrors the client's personDisplayName() so the
// server-paginated order matches the name shown in the UI (the full
// "First Last" name), instead of the old last_name,first_name order — which
// looked unsorted next to the displayed name and disagreed with the
// click-to-sort "Name" order. Uses the same fallback chain as
// personDisplayName (preferred(nickname)+last → full name → first+last →
// "Person <id>").
const peopleDisplayNameOrder = sql`lower(coalesce(
  case when nullif(btrim("people"."nickname"), '') is not null
       then nullif(btrim(concat_ws(' ', "people"."nickname", "people"."last_name")), '') end,
  nullif(btrim("people"."full_name"), ''),
  nullif(btrim(concat_ws(' ', "people"."first_name", "people"."last_name")), ''),
  'Person ' || "people"."id"
))`;

const peopleListSelect = {
  ...getTableColumns(people),
  lastContacted: sql<string | null>`${peopleLastContactedExpr()}`.as("last_contacted"),
  lifetimeGiving: sql<string | null>`${peopleLifetimeGivingExpr}::text`.as(
    "lifetime_giving",
  ),
  // Postgres GREATEST returns NULL if any arg is NULL, which is wrong
  // here (a person with only direct gifts and no household gifts would
  // get NULL). Take MAX over a UNION of both sources instead — MAX
  // naturally ignores NULLs.
  mostRecentGiftDate: sql<string | null>`${peopleMostRecentGiftExpr}`.as(
    "most_recent_gift_date",
  ),
  openOpportunityCount: sql<number>`${peopleOpenOppCountExpr}`.as(
    "open_opportunity_count",
  ),
  // DISTINCT to dedupe in case a person has multiple current role rows
  // at the same organization (different role titles, etc.). We aggregate
  // JSON objects carrying name + anonymous + owner so the consumer can mask
  // anonymous org names (see maskOrgNameList); the DISTINCT happens in the
  // derived table (DISTINCT + ORDER BY can't coexist inside JSONB_AGG) and
  // the public response is mapped back to string[].
  activeOrganizationNames: sql<OrgNameAgg[] | null>`(
    SELECT JSONB_AGG(
      JSONB_BUILD_OBJECT('id', o.id, 'name', o.name, 'anonymous', o.anonymous, 'ownerUserId', o.owner_user_id)
      ORDER BY o.name
    )
    FROM (
      SELECT DISTINCT o.id, o.name, o.anonymous, o.owner_user_id
      FROM people_entity_roles per
      JOIN organizations o ON o.id = per.organization_id
      WHERE per.person_id = ${PEOPLE_ID}
        AND per.current = 'current'
        AND per.organization_id IS NOT NULL
    ) o
  )`.as("active_organization_names"),
  // Past organization roles — fallback in the list column.
  pastOrganizationNames: sql<OrgNameAgg[] | null>`(
    SELECT JSONB_AGG(
      JSONB_BUILD_OBJECT('id', o.id, 'name', o.name, 'anonymous', o.anonymous, 'ownerUserId', o.owner_user_id)
      ORDER BY o.name
    )
    FROM (
      SELECT DISTINCT o.id, o.name, o.anonymous, o.owner_user_id
      FROM people_entity_roles per
      JOIN organizations o ON o.id = per.organization_id
      WHERE per.person_id = ${PEOPLE_ID}
        AND per.current = 'past'
        AND per.organization_id IS NOT NULL
    ) o
  )`.as("past_organization_names"),
};

// Deliberate allowlist: future person/detail fields never enter table payloads.
const peopleTableSelect = {
  id: people.id, firstName: people.firstName, lastName: people.lastName,
  nickname: people.nickname, fullName: people.fullName,
  anonymous: people.anonymous, deceased: people.deceased,
  archivedAt: people.archivedAt, createdAt: people.createdAt, updatedAt: people.updatedAt,
  ownerUserId: people.ownerUserId, currentHomeRegionId: people.currentHomeRegionId,
  priority: people.priority, capacityRating: people.capacityRating,
  connectionStatus: people.connectionStatus, enthusiasm: people.enthusiasm,
  newsletter: people.newsletter, unsubscribedToNewsletter: people.unsubscribedToNewsletter,
  interestsAges: people.interestsAges, interestsThematic: people.interestsThematic,
  interestsGovModels: people.interestsGovModels, regionIds: people.regionIds,
  lastContacted: peopleListSelect.lastContacted,
  lifetimeGiving: peopleListSelect.lifetimeGiving,
  mostRecentGiftDate: peopleListSelect.mostRecentGiftDate,
  openOpportunityCount: peopleListSelect.openOpportunityCount,
  activeOrganizationNames: peopleListSelect.activeOrganizationNames,
  pastOrganizationNames: peopleListSelect.pastOrganizationNames,
};

async function peopleListOrder(q: ReturnType<typeof ListPeopleQueryParams.parse>, viewer: Viewer) {
  const name = (q.nameOrder || q.sortBy === "name" || q.projection === "list") && viewer.role !== "admin"
    ? sql`case when ${people.anonymous} and ${people.ownerUserId} is distinct from ${viewer.id}
        then ${ANON_LABEL.toLowerCase()} else ${peopleDisplayNameOrder} end`
    : peopleDisplayNameOrder;
  let expression: SQL = name;
  const expressions: Record<string, SQL> = {
    name,
    priority: sql`case when ${people.priority} = 'top' then 1 else 0 end`,
    priorityTier: sql`case ${people.priority} when 'top' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 end`,
    status: sql`case when ${people.deceased} then 1 else 0 end`,
    capacity: sql`case ${people.capacityRating} when 'tier_1k_10k' then 0 when 'tier_10k_50k' then 1 when 'tier_50k_250k' then 2 when 'tier_250k_1m' then 3 when 'tier_1m_plus' then 4 end`,
    lastContacted: peopleLastContactedExpr(),
    lifetimeGiving: peopleLifetimeGivingExpr,
    lastGift: peopleMostRecentGiftExpr,
    openAsks: peopleOpenOppCountExpr,
    activeFunders: sql`nullif((select count(distinct per.organization_id) from people_entity_roles per where per.person_id = ${PEOPLE_ID} and per.current = 'current'), 0)`,
    connectionStatus: sql`nullif(${people.connectionStatus}::text, '')`,
    enthusiasm: sql`nullif(${people.enthusiasm}::text, '')`,
    newsletter: sql`case when ${people.unsubscribedToNewsletter} then 0 when ${people.newsletter} then 2 else 1 end`,
  };
  if (q.sortBy === "region" || q.sortBy === "owner") {
    // Only small reference tables are read in memory, never the matching people.
    // Share display-label authorities rather than ordering by opaque foreign IDs.
    const labels = q.sortBy === "region"
      ? await db.select().from(regions).where(isNull(regions.archivedAt)).then((rows) => {
          const byId = new Map(rows.map((r) => [r.id, r]));
          return rows.map((r) => [r.id, regionDisplayName(r, byId)] as const);
        })
      : await db.select({ id: users.id, displayName: users.displayName, firstName: users.firstName, lastName: users.lastName, email: users.email }).from(users).where(userPickerVisibility).then((rows) => rows.map((r) => [r.id, userDisplayName(r).toLowerCase()] as const));
    const column = q.sortBy === "region" ? people.currentHomeRegionId : people.ownerUserId;
    expression = labels.length
      ? sql`lower(nullif(case ${column} ${sql.join(labels.map(([id, label]) => sql`when ${id} then ${label}`), sql` `)} else ${column} end, ''))`
      : sql`lower(nullif(${column}, ''))`;
  } else {
    expression = expressions[q.sortBy ?? "name"];
  }
  const direction = q.sortBy ? q.sortDirection : q.nameOrder;
  return [direction === "desc" ? sql`${expression} desc nulls last` : sql`${expression} asc nulls last`, asc(people.id)];
}

// Build the WHERE clause for the people list from the request's query params.
// Shared verbatim by the JSON list endpoint and the CSV export endpoint so
// exports can never drift from the on-screen filters/archive rules.
// Returns null after responding 400 when the query params are invalid.
async function buildPeopleListWhere(
  req: Request,
  res: Response,
): Promise<{
  q: ReturnType<typeof ListPeopleQueryParams.parse>;
  where: SQL | undefined;
} | null> {
  const normalizedQuery = normalizeArrayQuery(
    req.query as Record<string, unknown>,
    PEOPLE_ARRAY_PARAMS,
  );
  const q = parseOrBadRequest(ListPeopleQueryParams, normalizedQuery, res);
  if (!q) return null;
  const filters: SQL[] = [];
  if (q.search) {
    const term = `%${q.search}%`;
    const orClause = or(
      ilike(people.fullName, term),
      ilike(people.firstName, term),
      ilike(people.lastName, term),
    );
    if (orClause) filters.push(orClause);
  }
  // Read deceased from the raw query string — see parseBoolQuery for why
  // we bypass the generated zod field (zod.coerce.boolean inverts "false").
  const deceased = parseBoolQuery(req, "deceased");
  if (deceased !== undefined) filters.push(eq(people.deceased, deceased));
  // Hide internal Wildflower Foundation staff unless the "Show foundation
  // partners" toggle is on. Read from the raw query string (like deceased,
  // the generated zod coerces "false" to true). Param absent = no filter, so
  // other listPeople consumers (pickers, etc.) are unaffected.
  const showFoundationPartners = parseBoolQuery(req, "showFoundationPartners");
  if (showFoundationPartners === false)
    filters.push(sql`NOT ${peopleCurrentFoundationRoleExists}`);
  if (q.regionId) filters.push(eq(people.currentHomeRegionId, q.regionId));
  // Conference attendance is person-owned. A type filter means "ever
  // attended"; an event filter narrows to one year/occurrence.
  if (q.conferenceEventId) {
    filters.push(sql`EXISTS (
        SELECT 1 FROM conference_attendance ca
        WHERE ca.person_id = ${people.id}
          AND ca.conference_event_id = ${q.conferenceEventId}
      )`);
  } else if (q.conferenceTypeId) {
    filters.push(sql`EXISTS (
        SELECT 1 FROM conference_attendance ca
        JOIN conference_events ce ON ce.id = ca.conference_event_id
        WHERE ca.person_id = ${people.id}
          AND ce.conference_type_id = ${q.conferenceTypeId}
      )`);
  }
  const capacityFilter = splitBlank(q.capacityRating);
  if (capacityFilter.wantsBlank && capacityFilter.values.length > 0) {
    filters.push(
      or(
        isNull(people.capacityRating),
        inArray(people.capacityRating, capacityFilter.values as never[]),
      )!,
    );
  } else if (capacityFilter.wantsBlank) {
    filters.push(isNull(people.capacityRating));
  } else if (capacityFilter.values.length > 0) {
    filters.push(
      inArray(people.capacityRating, capacityFilter.values as never[]),
    );
  }
  const connectionFilter = splitBlank(q.connectionStatus);
  if (connectionFilter.wantsBlank && connectionFilter.values.length > 0) {
    filters.push(
      or(
        isNull(people.connectionStatus),
        inArray(people.connectionStatus, connectionFilter.values as never[]),
      )!,
    );
  } else if (connectionFilter.wantsBlank) {
    filters.push(isNull(people.connectionStatus));
  } else if (connectionFilter.values.length > 0) {
    filters.push(
      inArray(people.connectionStatus, connectionFilter.values as never[]),
    );
  }
  {
    const f = splitBlank(q.enthusiasm as string[] | undefined);
    if (f.wantsBlank && f.values.length > 0)
      filters.push(
        or(
          isNull(people.enthusiasm),
          inArray(people.enthusiasm, f.values as never[]),
        )!,
      );
    else if (f.wantsBlank) filters.push(isNull(people.enthusiasm));
    else if (f.values.length > 0)
      filters.push(inArray(people.enthusiasm, f.values as never[]));
  }
  const ownerFilter = splitBlank(q.ownerUserId);
  if (ownerFilter.wantsBlank && ownerFilter.values.length > 0) {
    filters.push(
      or(
        isNull(people.ownerUserId),
        inArray(people.ownerUserId, ownerFilter.values),
      )!,
    );
  } else if (ownerFilter.wantsBlank) {
    filters.push(isNull(people.ownerUserId));
  } else if (ownerFilter.values.length > 0) {
    filters.push(inArray(people.ownerUserId, ownerFilter.values));
  }
  const priorityFilter = splitBlank(q.priority);
  if (priorityFilter.wantsBlank && priorityFilter.values.length > 0) {
    filters.push(
      or(
        isNull(people.priority),
        inArray(people.priority, priorityFilter.values as never[]),
      )!,
    );
  } else if (priorityFilter.wantsBlank) {
    filters.push(isNull(people.priority));
  } else if (priorityFilter.values.length > 0) {
    filters.push(inArray(people.priority, priorityFilter.values as never[]));
  }
  // Array overlap filter: person must share at least one region with the requested set.
  // Containment-aware: the requested ids expand to every contained region.
  {
    const ids = q.regionIds as string[] | undefined;
    if (ids && ids.length > 0) {
      const expanded = await expandRegionIdsForFilter(ids);
      filters.push(
        sql`${people.regionIds} && ARRAY[${sql.join(
          expanded.map((id) => sql`${id}`),
          sql`, `,
        )}]::text[]`,
      );
    }
  }
  // Presence filters on computed rollup fields (has value vs blank).
  if (q.lifetimeGivingPresence === "has")
    filters.push(sql`${peopleLifetimeGivingExpr} > 0`);
  else if (q.lifetimeGivingPresence === "blank")
    filters.push(sql`${peopleLifetimeGivingExpr} <= 0`);
  if (q.lastGiftPresence === "has")
    filters.push(sql`${peopleMostRecentGiftExpr} IS NOT NULL`);
  else if (q.lastGiftPresence === "blank")
    filters.push(sql`${peopleMostRecentGiftExpr} IS NULL`);
  if (q.openAsksPresence === "has")
    filters.push(sql`${peopleOpenOppCountExpr} > 0`);
  else if (q.openAsksPresence === "blank")
    filters.push(sql`${peopleOpenOppCountExpr} = 0`);
  if (q.activeAffiliationPresence === "has")
    filters.push(peopleActiveAffiliationExists);
  else if (q.activeAffiliationPresence === "blank")
    filters.push(sql`NOT ${peopleActiveAffiliationExists}`);
  if (q.lastContactedPresence === "has")
    filters.push(sql`${peopleLastContactedExpr()} IS NOT NULL`);
  else if (q.lastContactedPresence === "blank")
    filters.push(sql`${peopleLastContactedExpr()} IS NULL`);
  // Derived newsletter status — OR the selected statuses together.
  {
    const statuses = (q.newsletterStatus as string[] | undefined) ?? [];
    const clauses = statuses
      .map((s) => NEWSLETTER_STATUS_SQL[s])
      .filter((c): c is SQL => !!c);
    if (clauses.length > 0) filters.push(or(...clauses)!);
  }
  const archivedFilter = activeOnlyUnlessAdmin(req, people.archivedAt);
  if (archivedFilter) filters.push(archivedFilter);
  const where = filters.length ? and(...filters) : undefined;
  return { q, where };
}

router.get(
  "/people",
  asyncHandler(async (req, res) => {
    const built = await buildPeopleListWhere(req, res);
    if (!built) return;
    const { q, where } = built;
    const { limit, page, offset } = parsePagination(q.projection === "list" ? { ...q, limit: Math.min(q.limit ?? 50, 500) } : q);
    const viewer = getViewer(req);
    const order = await peopleListOrder(q, viewer);
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select(q.projection === "list" ? peopleTableSelect : peopleListSelect)
        .from(people)
        .where(where)
        // Tiebreak on id so offset pagination is stable for duplicate names.
        .orderBy(...order)
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(people).where(where),
    ]);
    const data = rows.map((r) => maskPersonRow(r, viewer));
    res.json({ data, pagination: { page, limit, total: Number(total) } });
  }),
);

// CSV export — same filters/masking as the JSON list, but batches through
// EVERY matching row (no page limit). `?fields=` narrows to the requested
// column keys; omitted = all permitted fields.
router.get(
  "/people/export.csv",
  asyncHandler(async (req, res) => {
    const built = await buildPeopleListWhere(req, res);
    if (!built) return;
    const { where } = built;
    const viewer = getViewer(req);
    const fields = selectExportFields(
      PEOPLE_EXPORT_FIELDS,
      parseFieldsParam(req.query.fields),
    );
    const ctx = await loadExportContext();
    res
      .status(200)
      .type("text/csv; charset=utf-8")
      .setHeader(
        "Content-Disposition",
        `attachment; filename="${csvFilename("individuals")}"`,
      );
    // Stream batch-by-batch so memory stays bounded regardless of row count.
    res.write(`\uFEFF${csvLine(fields.map((f) => f.label))}`);
    for (let offset = 0; ; offset += EXPORT_BATCH_SIZE) {
      const batch = await db
        .select(peopleListSelect)
        .from(people)
        .where(where)
        .orderBy(asc(peopleDisplayNameOrder), asc(people.id))
        .limit(EXPORT_BATCH_SIZE)
        .offset(offset);
      for (const raw of batch) {
        const row = maskPersonRow(raw, viewer) as Record<string, unknown>;
        // The UI hides an anonymous person's own name from non-owner
        // non-admins (client-side); the export must enforce the same rule.
        const display = [
          row.fullName,
          [row.firstName, row.lastName].filter(Boolean).join(" "),
        ]
          .map((v) => String(v ?? "").trim())
          .find(Boolean);
        row.fullName = maskName(
          display ?? null,
          {
            anonymous: (row.anonymous as boolean | null) ?? null,
            ownerUserId: (row.ownerUserId as string | null) ?? null,
          },
          viewer,
        );
        row.firstName = "";
        row.lastName = "";
        res.write(csvLine(fields.map((f) => f.value(row, ctx))));
      }
      if (batch.length < EXPORT_BATCH_SIZE) break;
    }
    res.end();
  }),
);

router.get(
  "/people/:id",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const row = await db
      .select(peopleListSelect)
      .from(people)
      .where(eq(people.id, id))
      .then((r) => r[0]);
    if (!row) return notFound(res, "person");
    const [roles, emailRows, phoneRows, addressRows, flaggedForResearch] =
      await Promise.all([
        peopleEntityRolesQuery().where(eq(peopleEntityRoles.personId, id)),
        db.select().from(emails).where(eq(emails.personId, id)),
        db.select().from(phoneNumbers).where(eq(phoneNumbers.personId, id)),
        db.select().from(addresses).where(eq(addresses.personId, id)),
        // Passive "Needs research" badge — driven solely by the Cleanup Queue.
        isFlaggedForResearch(id),
      ]);
    const viewer = getViewer(req);
    res.json({
      ...maskPersonRow(row, viewer),
      roles: maskPeopleEntityRoles(roles, viewer),
      emails: emailRows,
      phoneNumbers: phoneRows,
      addresses: addressRows,
      flaggedForResearch,
    });
  }),
);

// AI "where this relationship stands" snapshot — computed on view from the
// task-intelligence signal bundle, never persisted. Model failures degrade
// to a placeholder summary inside the lib (route never 500s for AI issues).
router.get(
  "/people/:id/relationship-summary",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const result = await generateRelationshipSummary({
      personId: id,
      meetingPreparation: req.query.meetingPreparation === "true",
    });
    if (!result) return notFound(res, "person");
    res.json(result);
  }),
);

router.post(
  "/people/bulk-update",
  asyncHandler(async (req, res) => {
    if (
      typeof req.body?.patch?.newsletter === "boolean" &&
      getAppUser(req)?.role === "read_only"
    ) {
      res.status(403).json({ error: "write_permission_required" });
      return;
    }
    await executeBulkUpdate(req, res, {
      entity: "people",
      table: people,
      bodySchema: BulkUpdatePeopleBody,
      allowedFields: [
        "ownerUserId",
        "currentHomeRegionId",
        "capacityRating",
        "connectionStatus",
        "enthusiasm",
        "priority",
        "deceased",
      ],
      // text[] interest/region columns reconciled via extraApply
      // (replace/append) rather than written as a single column SET.
      virtualFields: [
        "newsletter",
        "interestsThematic",
        "interestsThematicMode",
        "interestsAges",
        "interestsAgesMode",
        "interestsGovModels",
        "interestsGovModelsMode",
        "regionIds",
        "regionIdsMode",
      ],
      extraApply: async (tx, id, vp) => {
        if (typeof vp.newsletter === "boolean") {
          await recordNewsletterPreference(tx, {
            personId: id,
            eventType: vp.newsletter ? "staff_added" : "staff_removed",
            occurredAt: new Date(),
            source: "CRM bulk edit",
            sourceKey: `bulk:${newId()}`,
            evidence: vp.newsletter
              ? "Staff added this person to the newsletter audience."
              : "Staff removed this person from the newsletter audience; this is not a donor opt-out.",
            recordedByUserId: getAppUser(req)?.id ?? null,
          });
        }
        await reconcileArrayColumns(tx, people, id, vp, [
          {
            valueKey: "interestsThematic",
            modeKey: "interestsThematicMode",
            column: people.interestsThematic,
          },
          {
            valueKey: "interestsAges",
            modeKey: "interestsAgesMode",
            column: people.interestsAges,
          },
          {
            valueKey: "interestsGovModels",
            modeKey: "interestsGovModelsMode",
            column: people.interestsGovModels,
          },
          {
            valueKey: "regionIds",
            modeKey: "regionIdsMode",
            column: people.regionIds,
          },
        ]);
      },
      // Mirror newsletter changes out to Flodesk per updated row, the
      // same way the single PATCH does. Fire-and-forget + no-op when
      // Flodesk isn't configured; precedence rules still apply (a
      // Flodesk unsubscribe wins). Only worth doing when the patch
      // actually touched the newsletter flag.
      afterApply: Object.prototype.hasOwnProperty.call(
        req.body?.patch ?? {},
        "newsletter",
      )
        ? async (id: string) => {
            syncPersonToFlodeskInBackground(id);
          }
        : undefined,
    });
  }),
);

router.post(
  "/people/bulk-archive",
  asyncHandler(async (req, res) => {
    await executeBulkArchive(req, res, {
      entity: "people",
      table: people,
      bodySchema: BulkArchivePeopleBody,
    });
  }),
);

router.post(
  "/people/:id/archive",
  asyncHandler(async (req, res) => {
    await archiveOne(req, res, { entity: "person", table: people });
  }),
);

router.post(
  "/people/:id/unarchive",
  asyncHandler(async (req, res) => {
    await unarchiveOne(req, res, { entity: "person", table: people });
  }),
);

router.post(
  "/people/merge",
  asyncHandler(async (req, res) => {
    // Merging is irreversible (it archives the duplicate and re-points every FK)
    // — admin-only, same gate as the potential-duplicates queue that surfaces it.
    if (!requireAdmin(req, res)) return;
    await mergeEntity(req, res, PERSON_MERGE_CONFIG);
  }),
);

export async function createPersonCommand(req: Request, res: Response, origin: MutationOrigin = "ui") {
    if (
      typeof req.body?.newsletter === "boolean" &&
      getAppUser(req)?.role === "read_only"
    ) {
      res.status(403).json({ error: "write_permission_required" });
      return;
    }
    if (req.body && "unsubscribedToNewsletter" in req.body) {
      res
        .status(400)
        .json({
          error: "preference_history_required",
          message:
            "Record opt-out or renewed consent with its source in Newsletter preferences.",
        });
      return;
    }
    const body = parseOrBadRequest(CreatePersonBody, req.body, res);
    if (!body) return;
    if (origin === "chief-of-staff") {
      guardConnectorEdit(body);
      if (![body.firstName, body.lastName, body.fullName].some(v => v?.trim())) throw new ActivityMutationError(400, "A person name is required.");
    }
    if (
      body.primaryHouseholdId &&
      !(await primaryHouseholdIsAvailable(body.primaryHouseholdId))
    ) {
      res.status(409).json({
        error: "primary_household_unavailable",
        message: "The selected primary household is missing or archived.",
      });
      return;
    }
    const { newsletter, ...personFields } = body;
    const row = await db.transaction(async (tx) => {
      await requireMutationActor(tx, req, origin);
      if(origin==="chief-of-staff") await requireVisibleReferences(tx,req,body);
      const [created] = await tx
        .insert(people)
        .values({ id: newId(), ...personFields })
        .returning();
      if (newsletter)
        await recordNewsletterPreference(tx, {
          personId: created.id,
          eventType: "staff_added",
          occurredAt: new Date(),
          source: "CRM",
          sourceKey: `staff:${newId()}`,
          evidence: "Staff selected this person for the newsletter audience.",
          recordedByUserId: getAppUser(req)?.id ?? null,
        });
      const row = await tx
        .select()
        .from(people)
        .where(eq(people.id, created.id))
        .then((r) => r[0]);
      if (origin === "chief-of-staff" && row && !canSeeIdentity(row, getViewer(req))) throw new ActivityMutationError(403, "This change would hide the identity from Matt.");
      if (row) await auditActivityMutation(tx, req, origin, "person", undefined, row);
      return row;
    });
    if (row) {
      // Push newsletter membership to Flodesk (fire-and-forget; safe + no-op
      // when Flodesk isn't configured or the person has no usable email).
      syncPersonToFlodeskInBackground(row.id);
    }
    res.status(201).json(row);
}
router.post("/people", asyncHandler((req, res) => activityCommandResponse(res, () => createPersonCommand(req, res))));

export async function updatePersonCommand(req: Request, res: Response, origin: MutationOrigin = "ui", expected?: { field: string; value: unknown }) {
    if (
      typeof req.body?.newsletter === "boolean" &&
      getAppUser(req)?.role === "read_only"
    ) {
      res.status(403).json({ error: "write_permission_required" });
      return;
    }
    if (req.body && "unsubscribedToNewsletter" in req.body) {
      res
        .status(400)
        .json({
          error: "preference_history_required",
          message:
            "Record opt-out or renewed consent with its source in Newsletter preferences.",
        });
      return;
    }
    const body = parseOrBadRequest(UpdatePersonBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    if (
      body.primaryHouseholdId &&
      !(await primaryHouseholdIsAvailable(body.primaryHouseholdId))
    ) {
      res.status(409).json({
        error: "primary_household_unavailable",
        message: "The selected primary household is missing or archived.",
      });
      return;
    }

    // Full before-row for the audit diff (also reused for the connection/
    // enthusiasm change history below).
    const trackingFields = ["connectionStatus", "enthusiasm"] as const;
    const needsTracking = trackingFields.some((f) => f in body);

    const { newsletter, ...personFields } = body;
    const row = await db.transaction(async (tx) => {
      await requireMutationActor(tx, req, origin);
      if(origin==="chief-of-staff") await requireVisibleReferences(tx,req,body);
      const [auditBefore] = await tx.select().from(people).where(eq(people.id,id)).for("update");
      if (expected && (!auditBefore || (auditBefore as unknown as Record<string, unknown>)[expected.field] !== expected.value))
        throw new ActivityMutationError(409, "This profile value changed. Review the current record before applying the proposal.");
      if (origin === "chief-of-staff") {
        if (!auditBefore || auditBefore.archivedAt || !canSeeIdentity(auditBefore,getViewer(req))) throw new ActivityMutationError(404,"Person not found.");
        guardConnectorEdit(body,auditBefore);
        if (!canSeeIdentity({...auditBefore,...body},getViewer(req))) throw new ActivityMutationError(403,"This change would hide the identity from Matt.");
      }
      const before = needsTracking ? auditBefore : undefined;
      const [updated] = await tx
        .update(people)
        .set({ ...personFields, updatedAt: new Date() })
        .where(eq(people.id, id))
        .returning();
      if (!updated) return undefined;
      if (typeof newsletter === "boolean")
        await recordNewsletterPreference(tx, {
          personId: id,
          eventType: newsletter ? "staff_added" : "staff_removed",
          occurredAt: new Date(),
          source: "CRM",
          sourceKey: `staff:${newId()}`,
          evidence: newsletter
            ? "Staff added this person to the newsletter audience."
            : "Staff removed this person from the newsletter audience; this is not a donor opt-out.",
          recordedByUserId: getAppUser(req)?.id ?? null,
        });
      const row = await tx
        .select()
        .from(people)
        .where(eq(people.id, id))
        .then((r) => r[0]);
      if (!row) return undefined;

    // Write history entries for any tracked fields that actually changed.
    if (before !== undefined) {
      const user = getAppUser(req);
      if (user) {
        const entries: (typeof connectionEnthusiasmHistory.$inferInsert)[] = [];
        if (
          "connectionStatus" in body &&
          row.connectionStatus !== before.connectionStatus
        ) {
          entries.push({
            id: newId(),
            entityType: "person",
            entityId: row.id,
            field: "connectionStatus",
            fromValue: before.connectionStatus,
            toValue: row.connectionStatus,
            changedByUserId: user.id,
          });
        }
        if ("enthusiasm" in body && row.enthusiasm !== before.enthusiasm) {
          entries.push({
            id: newId(),
            entityType: "person",
            entityId: row.id,
            field: "enthusiasm",
            fromValue: before.enthusiasm,
            toValue: row.enthusiasm,
            changedByUserId: user.id,
          });
        }
        if (entries.length > 0) {
          await tx.insert(connectionEnthusiasmHistory).values(entries);
        }
      }
    }

      await auditActivityMutation(tx, req, origin, "person", auditBefore, row);
      return row;
    });
    if (!row) return notFound(res, "person");

    // Propagate newsletter/unsubscribe changes out to Flodesk (fire-and-forget).
    syncPersonToFlodeskInBackground(row.id);
    res.json(row);
}
router.patch("/people/:id", asyncHandler((req, res) => activityCommandResponse(res, () => updatePersonCommand(req, res))));

export default router;
