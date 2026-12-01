import {
  Router,
  type IRouter,
  type Request,
  type Response,
} from "express";
import { db } from "@workspace/db";
import {
  organizations,
  peopleEntityRoles,
  emails,
  phoneNumbers,
  addresses,
  connectionEnthusiasmHistory,
} from "@workspace/db/schema";
import { getAppUser } from "../lib/appRequest";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  ListOrganizationsQueryParams,
  CreateOrganizationBody,
  UpdateOrganizationBody,
  BulkUpdateOrganizationsBody,
  BulkArchiveOrganizationsBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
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
import { executeBulkUpdate, reconcileArrayColumns } from "../lib/bulkUpdate";
import {
  activeOnlyUnlessAdmin,
  archiveOne,
  executeBulkArchive,
  requireAdmin,
  unarchiveOne,
} from "../lib/archive";
import { mergeEntity, ORGANIZATION_MERGE_CONFIG } from "../lib/mergeEntities";
import { auditCreate, auditUpdate } from "../lib/audit";
import {
  peopleEntityRolesQuery,
  maskPeopleEntityRoles,
} from "../lib/peopleRolesSelect";
import { canSeeIdentity, getViewer, maskName, type Viewer } from "../lib/identityVisibility";
import { ActivityMutationError, auditActivityMutation, guardConnectorEdit, requireMutationActor, requireVisibleReferences, type MutationOrigin } from "../lib/activityMutations";
import { activityCommandResponse } from "../lib/chiefCommand";
import { isFlaggedForResearch } from "../lib/flaggedForResearch";
import { csvFilename, csvLine } from "../lib/csvExport";
import {
  EXPORT_BATCH_SIZE,
  loadExportContext,
  ORGANIZATION_EXPORT_FIELDS,
  parseFieldsParam,
  selectExportFields,
} from "../lib/csvExportFields";
import { organizationPrimaryEmail } from "../lib/organizationContact";
import { generateRelationshipSummary } from "../lib/relationshipSummary";

const ORGANIZATIONS_ARRAY_PARAMS = [
  "entityType",
  "activeStatus",
  "connectionStatus",
  "enthusiasm",
  "strategicAlignment",
  "capacityRating",
  "ownerUserId",
  "priority",
  "regionIds",
  "interestsThematic",
] as const;

const router: IRouter = Router();
router.use(requireAuth);

function isEinConflict(error: unknown): boolean {
  const candidate = error as {
    code?: string;
    constraint?: string;
    message?: string;
  };
  return (
    (candidate?.code === "23505" &&
      candidate.constraint === "organizations_ein_uq") ||
    /organizations_ein_uq/i.test(candidate?.message ?? "")
  );
}

function respondEinConflict(res: Response) {
  res.status(409).json({
    error: "ein_conflict",
    message: "Another organization already uses this EIN.",
  });
}

// Mask the denormalized primary-contact display name on an orgsListSelect row
// and strip the anonymous/owner helper aliases so the JSON response shape is
// unchanged. The org's own name carries anonymous + owner on the row, so the
// client masks that itself; only the projected primaryContactPersonName needs
// server-side masking here.
function maskOrgRow<
  T extends {
    primaryContactPersonName: string | null;
    primaryContactAnonymous: boolean | null;
    primaryContactOwnerUserId: string | null;
  },
>(row: T, viewer: Viewer) {
  const { primaryContactAnonymous, primaryContactOwnerUserId, ...rest } = row;
  return {
    ...rest,
    primaryContactPersonName: maskName(
      rest.primaryContactPersonName,
      {
        anonymous: primaryContactAnonymous,
        ownerUserId: primaryContactOwnerUserId,
      },
      viewer,
    ),
  };
}

// Raw SQL fragment for the organizations table's own id, used in correlated
// subqueries. Using sql.raw avoids Drizzle inlining it as bare "id", which
// Postgres flags as ambiguous inside subqueries that also have an id column.
const ORGS_ID = sql.raw(`"organizations"."id"`);

// Rollup expressions reused by both the SELECT and the presence WHERE filters.
const orgsPrimaryContactIdExpr = sql`(
  SELECT per.person_id FROM people_entity_roles per
  WHERE per.organization_id = ${ORGS_ID} AND per.primary_contact = true
  ORDER BY per.updated_at DESC
  LIMIT 1
)`;

const orgsLifetimeGivingExpr = sql`(
  SELECT COALESCE(SUM(amount), 0) FROM gifts_and_payments
    WHERE organization_id = ${ORGS_ID} AND archived_at IS NULL
)`;

const orgsOpenOppCountExpr = sql`(
  SELECT COUNT(*)::int FROM opportunities_and_pledges
    WHERE organization_id = ${ORGS_ID} AND status = 'open'
)`;

// Most recent gift date (non-archived gifts only — note the older
// orgsLifetimeGivingExpr above predates archive-awareness and still counts
// archived rows; left as-is deliberately, see the detail-page redesign task).
const orgsMostRecentGiftExpr = sql`(
  SELECT MAX(date_received) FROM gifts_and_payments
    WHERE organization_id = ${ORGS_ID} AND archived_at IS NULL
)`;

// Shared column set used by every org response projection (list/detail spread
// and `.returning()` on POST/PATCH). Retired columns (`otherNames`, migration
// 0107; `payment_intermediary_id`, migration 0146 — superseded by
// donor_payment_intermediaries) are physically dropped and simply fall out of
// getTableColumns.
const orgColumns = {
  ...getTableColumns(organizations),
  primaryEmail: organizationPrimaryEmail(ORGS_ID).as("primary_email"),
};

const orgsListSelect = {
  ...orgColumns,
  primaryContactPersonId: sql<string | null>`${orgsPrimaryContactIdExpr}`.as(
    "primary_contact_person_id",
  ),
  primaryContactPersonName: sql<string | null>`(
    SELECT COALESCE(
      CASE WHEN NULLIF(TRIM(p.nickname), '') IS NOT NULL
           THEN NULLIF(TRIM(CONCAT_WS(' ', p.nickname, p.last_name)), '') END,
      NULLIF(TRIM(p.full_name), ''),
      NULLIF(TRIM(CONCAT_WS(' ', p.first_name, p.last_name)), '')
    )
    FROM people_entity_roles per
    JOIN people p ON p.id = per.person_id
    WHERE per.organization_id = ${ORGS_ID} AND per.primary_contact = true
    ORDER BY per.updated_at DESC
    LIMIT 1
  )`.as("primary_contact_person_name"),
  // Anonymous-masking helpers for primaryContactPersonName: parallel
  // subqueries (same FROM / ORDER BY / LIMIT 1 as above) so they resolve to
  // the *same* chosen primary contact's anonymous + owner. Stripped before
  // res.json by maskOrgRow so the response shape is unchanged.
  primaryContactAnonymous: sql<boolean | null>`(
    SELECT p.anonymous
    FROM people_entity_roles per
    JOIN people p ON p.id = per.person_id
    WHERE per.organization_id = ${ORGS_ID} AND per.primary_contact = true
    ORDER BY per.updated_at DESC
    LIMIT 1
  )`.as("primary_contact_anonymous"),
  primaryContactOwnerUserId: sql<string | null>`(
    SELECT p.owner_user_id
    FROM people_entity_roles per
    JOIN people p ON p.id = per.person_id
    WHERE per.organization_id = ${ORGS_ID} AND per.primary_contact = true
    ORDER BY per.updated_at DESC
    LIMIT 1
  )`.as("primary_contact_owner_user_id"),
  lifetimeGiving: sql<string | null>`${orgsLifetimeGivingExpr}::text`.as(
    "lifetime_giving",
  ),
  openOpportunityCount: sql<number>`${orgsOpenOppCountExpr}`.as(
    "open_opportunity_count",
  ),
  mostRecentGiftDate: sql<string | null>`${orgsMostRecentGiftExpr}`.as(
    "most_recent_gift_date",
  ),
};

// Build the WHERE clause for the organizations list from the request's query
// params. Shared verbatim by the JSON list endpoint and the CSV export
// endpoint so exports can never drift from the on-screen filters/archive
// rules. Returns null after responding 400 when the query params are invalid.
async function buildOrganizationsListWhere(
  req: Request,
  res: Response,
): Promise<{
  q: ReturnType<typeof ListOrganizationsQueryParams.parse>;
  where: SQL | undefined;
} | null> {
    const normalizedQuery = normalizeArrayQuery(
      req.query as Record<string, unknown>,
      ORGANIZATIONS_ARRAY_PARAMS,
    );
    const q = parseOrBadRequest(
      ListOrganizationsQueryParams,
      normalizedQuery,
      res,
    );
    if (!q) return null;
    const filters: SQL[] = [];

    if (q.search) filters.push(ilike(organizations.name, `%${q.search}%`));
    if (q.parentOrganizationId)
      filters.push(
        eq(organizations.parentOrganizationId, q.parentOrganizationId),
      );
    // Booleans must be read from the raw query — orval emits
    // zod.coerce.boolean() which turns the string "false" into `true`.
    const issuesGrants = parseBoolQuery(req, "issuesGrants");
    if (issuesGrants != null)
      filters.push(eq(organizations.issuesGrants, issuesGrants));
    const makesPris = parseBoolQuery(req, "makesPris");
    if (makesPris != null) filters.push(eq(organizations.makesPris, makesPris));

    // Array-enum filters (support __blank__ sentinel via splitBlank).
    {
      const f = splitBlank(q.entityType as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.entityType),
            inArray(organizations.entityType, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.entityType));
      else if (f.values.length > 0)
        filters.push(inArray(organizations.entityType, f.values as never[]));
    }
    {
      const f = splitBlank(q.activeStatus as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.activeStatus),
            inArray(organizations.activeStatus, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.activeStatus));
      else if (f.values.length > 0)
        filters.push(inArray(organizations.activeStatus, f.values as never[]));
    }
    {
      const f = splitBlank(q.connectionStatus as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.connectionStatus),
            inArray(organizations.connectionStatus, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank)
        filters.push(isNull(organizations.connectionStatus));
      else if (f.values.length > 0)
        filters.push(
          inArray(organizations.connectionStatus, f.values as never[]),
        );
    }
    {
      const f = splitBlank(q.enthusiasm as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.enthusiasm),
            inArray(organizations.enthusiasm, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.enthusiasm));
      else if (f.values.length > 0)
        filters.push(inArray(organizations.enthusiasm, f.values as never[]));
    }
    {
      const f = splitBlank(q.strategicAlignment as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.strategicAlignment),
            inArray(organizations.strategicAlignment, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank)
        filters.push(isNull(organizations.strategicAlignment));
      else if (f.values.length > 0)
        filters.push(
          inArray(organizations.strategicAlignment, f.values as never[]),
        );
    }
    {
      const f = splitBlank(q.capacityRating as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.capacityRating),
            inArray(organizations.capacityRating, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.capacityRating));
      else if (f.values.length > 0)
        filters.push(
          inArray(organizations.capacityRating, f.values as never[]),
        );
    }
    {
      const f = splitBlank(q.ownerUserId as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.ownerUserId),
            inArray(organizations.ownerUserId, f.values),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.ownerUserId));
      else if (f.values.length > 0)
        filters.push(inArray(organizations.ownerUserId, f.values));
    }
    {
      const f = splitBlank(q.priority as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(organizations.priority),
            inArray(organizations.priority, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(organizations.priority));
      else if (f.values.length > 0)
        filters.push(inArray(organizations.priority, f.values as never[]));
    }
    {
      const ids = q.regionIds as string[] | undefined;
      if (ids && ids.length > 0) {
        // Containment-aware: filtering by "Massachusetts" also matches orgs
        // tagged with Boston, Greater Boston, etc. (derived, never stored).
        const expanded = await expandRegionIdsForFilter(ids);
        filters.push(
          sql`${organizations.regionIds} && ARRAY[${sql.join(
            expanded.map((id) => sql`${id}`),
            sql`, `,
          )}]::text[]`,
        );
      }
    }
    // Organizations inherit conference scope through person↔organization
    // roles. Deliberately do not restrict role.current: a historical
    // affiliation is still useful when researching a past attendee list.
    if (q.conferenceEventId) {
      filters.push(sql`EXISTS (
        SELECT 1
        FROM people_entity_roles per
        JOIN conference_attendance ca ON ca.person_id = per.person_id
        WHERE per.organization_id = ${organizations.id}
          AND ca.conference_event_id = ${q.conferenceEventId}
      )`);
    } else if (q.conferenceTypeId) {
      filters.push(sql`EXISTS (
        SELECT 1
        FROM people_entity_roles per
        JOIN conference_attendance ca ON ca.person_id = per.person_id
        JOIN conference_events ce ON ce.id = ca.conference_event_id
        WHERE per.organization_id = ${organizations.id}
          AND ce.conference_type_id = ${q.conferenceTypeId}
      )`);
    }
    {
      // OR-semantics filter: organizations whose interestsThematic array
      // overlaps any of the selected interests.
      const vals = q.interestsThematic as string[] | undefined;
      if (vals && vals.length > 0) {
        filters.push(
          sql`${organizations.interestsThematic} && ARRAY[${sql.join(
            vals.map((v) => sql`${v}`),
            sql`, `,
          )}]::text[]`,
        );
      }
    }

    // Presence filters on computed rollup fields.
    if (q.lifetimeGivingPresence === "has")
      filters.push(sql`${orgsLifetimeGivingExpr} > 0`);
    else if (q.lifetimeGivingPresence === "blank")
      filters.push(sql`${orgsLifetimeGivingExpr} <= 0`);
    if (q.openAsksPresence === "has")
      filters.push(sql`${orgsOpenOppCountExpr} > 0`);
    else if (q.openAsksPresence === "blank")
      filters.push(sql`${orgsOpenOppCountExpr} = 0`);
    if (q.primaryContactPresence === "has")
      filters.push(sql`${orgsPrimaryContactIdExpr} IS NOT NULL`);
    else if (q.primaryContactPresence === "blank")
      filters.push(sql`${orgsPrimaryContactIdExpr} IS NULL`);

    const archivedFilter = activeOnlyUnlessAdmin(req, organizations.archivedAt);
    if (archivedFilter) filters.push(archivedFilter);
    const where = filters.length ? and(...filters) : undefined;
    return { q, where };
}

router.get(
  "/organizations",
  asyncHandler(async (req, res) => {
    const built = await buildOrganizationsListWhere(req, res);
    if (!built) return;
    const { q, where } = built;
    const { limit, page, offset } = parsePagination(q);
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select(orgsListSelect)
        .from(organizations)
        .where(where)
        .orderBy(asc(organizations.name))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(organizations).where(where),
    ]);
    const viewer = getViewer(req);
    const data = rows.map((r) => maskOrgRow(r, viewer));
    res.json({ data, pagination: { page, limit, total: Number(total) } });
  }),
);

// CSV export — same filters/masking as the JSON list, but batches through
// EVERY matching row (no page limit). `?fields=` narrows to the requested
// column keys; omitted = all permitted fields.
router.get(
  "/organizations/export.csv",
  asyncHandler(async (req, res) => {
    const built = await buildOrganizationsListWhere(req, res);
    if (!built) return;
    const { where } = built;
    const viewer = getViewer(req);
    const fields = selectExportFields(
      ORGANIZATION_EXPORT_FIELDS,
      parseFieldsParam(req.query.fields),
    );
    const ctx = await loadExportContext();
    res
      .status(200)
      .type("text/csv; charset=utf-8")
      .setHeader(
        "Content-Disposition",
        `attachment; filename="${csvFilename("organizations")}"`,
      );
    // Stream batch-by-batch so memory stays bounded regardless of row count.
    res.write(`\uFEFF${csvLine(fields.map((f) => f.label))}`);
    for (let offset = 0; ; offset += EXPORT_BATCH_SIZE) {
      const batch = await db
        .select(orgsListSelect)
        .from(organizations)
        .where(where)
        // id tie-break: same-named orgs must not shuffle between OFFSET pages.
        .orderBy(asc(organizations.name), asc(organizations.id))
        .limit(EXPORT_BATCH_SIZE)
        .offset(offset);
      for (const raw of batch) {
        const row = maskOrgRow(raw, viewer) as Record<string, unknown>;
        // The UI hides an anonymous org's own name from non-owner
        // non-admins (client-side); the export must enforce the same rule.
        row.name = maskName(
          (row.name as string | null) ?? null,
          {
            anonymous: (row.anonymous as boolean | null) ?? null,
            ownerUserId: (row.ownerUserId as string | null) ?? null,
          },
          viewer,
        );
        res.write(csvLine(fields.map((f) => f.value(row, ctx))));
      }
      if (batch.length < EXPORT_BATCH_SIZE) break;
    }
    res.end();
  }),
);

router.get(
  "/organizations/:id",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const row = await db
      .select(orgsListSelect)
      .from(organizations)
      .where(eq(organizations.id, id))
      .then((r) => r[0]);
    if (!row) return notFound(res, "organization");
    const [people, emailRows, phoneRows, addressRows, flaggedForResearch] =
      await Promise.all([
        peopleEntityRolesQuery().where(
          eq(peopleEntityRoles.organizationId, id),
        ),
        db.select().from(emails).where(eq(emails.organizationId, id)),
        db
          .select()
          .from(phoneNumbers)
          .where(eq(phoneNumbers.organizationId, id)),
        db.select().from(addresses).where(eq(addresses.organizationId, id)),
        // Passive "Needs research" badge — driven solely by the Cleanup Queue.
        isFlaggedForResearch(id),
      ]);
    const viewer = getViewer(req);
    res.json({
      ...maskOrgRow(row, viewer),
      people: maskPeopleEntityRoles(people, viewer),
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
  "/organizations/:id/relationship-summary",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const result = await generateRelationshipSummary({
      organizationId: id,
      meetingPreparation: req.query.meetingPreparation === "true",
    });
    if (!result) return notFound(res, "organization");
    res.json(result);
  }),
);

router.post(
  "/organizations/bulk-update",
  asyncHandler(async (req, res) => {
    await executeBulkUpdate(req, res, {
      entity: "organizations",
      table: organizations,
      bodySchema: BulkUpdateOrganizationsBody,
      allowedFields: [
        "ownerUserId",
        "activeStatus",
        "connectionStatus",
        "capacityRating",
        "enthusiasm",
        "priority",
        "strategicAlignment",
        "entityType",
        "issuesGrants",
        "makesPris",
      ],
      // text[] interest/region columns reconciled via extraApply
      // (replace/append) rather than written as a single column SET.
      virtualFields: [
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
        await reconcileArrayColumns(tx, organizations, id, vp, [
          {
            valueKey: "interestsThematic",
            modeKey: "interestsThematicMode",
            column: organizations.interestsThematic,
          },
          {
            valueKey: "interestsAges",
            modeKey: "interestsAgesMode",
            column: organizations.interestsAges,
          },
          {
            valueKey: "interestsGovModels",
            modeKey: "interestsGovModelsMode",
            column: organizations.interestsGovModels,
          },
          {
            valueKey: "regionIds",
            modeKey: "regionIdsMode",
            column: organizations.regionIds,
          },
        ]);
      },
    });
  }),
);

router.post(
  "/organizations/bulk-archive",
  asyncHandler(async (req, res) => {
    await executeBulkArchive(req, res, {
      entity: "organizations",
      table: organizations,
      bodySchema: BulkArchiveOrganizationsBody,
    });
  }),
);

router.post(
  "/organizations/:id/archive",
  asyncHandler(async (req, res) => {
    await archiveOne(req, res, {
      entity: "organization",
      table: organizations,
    });
  }),
);

router.post(
  "/organizations/:id/unarchive",
  asyncHandler(async (req, res) => {
    await unarchiveOne(req, res, {
      entity: "organization",
      table: organizations,
    });
  }),
);

router.post(
  "/organizations/merge",
  asyncHandler(async (req, res) => {
    // Merging is irreversible (it archives the duplicate and re-points every FK)
    // — admin-only, same gate as the potential-duplicates queue that surfaces it.
    if (!requireAdmin(req, res)) return;
    await mergeEntity(req, res, ORGANIZATION_MERGE_CONFIG);
  }),
);

export async function createOrganizationCommand(req: Request, res: Response, origin: MutationOrigin = "ui") {
    if (req.body && ("orgEmail" in req.body || "primaryEmail" in req.body)) {
      res.status(400).json({ error: "contact_email_required", message: "Edit organization email addresses in Contact info using the emails endpoints." });
      return;
    }
    const body = parseOrBadRequest(CreateOrganizationBody, req.body, res);
    if (!body) return;
    if (origin === "chief-of-staff") guardConnectorEdit(body);
    const insertedRows = await db.transaction(async tx => {
      await requireMutationActor(tx, req, origin);
      if(origin==="chief-of-staff") await requireVisibleReferences(tx,req,body);
      const rows = await tx
      .insert(organizations)
      .values({
        id: newId(),
        ...body,
        entityType: (body.entityType ?? null) as never,
      })
      .returning(orgColumns)
      .catch((error: unknown) => {
        if (body.ein && isEinConflict(error)) {
          respondEinConflict(res);
          return null;
        }
        throw error;
      });
      const row = rows?.[0];
      if (origin === "chief-of-staff" && row && !canSeeIdentity(row,getViewer(req))) throw new ActivityMutationError(403,"This change would hide the identity from Matt.");
      if (row) await auditActivityMutation(tx, req, origin, "organization", undefined, row);
      return rows;
    });
    if (!insertedRows) return;
    const [row] = insertedRows;
    res.status(201).json(row);
}
router.post("/organizations", asyncHandler((req,res)=>activityCommandResponse(res,()=>createOrganizationCommand(req,res))));

export async function updateOrganizationCommand(req: Request, res: Response, origin: MutationOrigin = "ui", expected?: { field: string; value: unknown }) {
    if (req.body && ("orgEmail" in req.body || "primaryEmail" in req.body)) {
      res.status(400).json({ error: "contact_email_required", message: "Edit organization email addresses in Contact info using the emails endpoints." });
      return;
    }
    const body = parseOrBadRequest(UpdateOrganizationBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    if (body.parentOrganizationId != null && body.parentOrganizationId === id) {
      res
        .status(400)
        .json({ error: "An organization cannot be its own parent." });
      return;
    }

    // Full before-row for the audit diff (also reused for connection/enthusiasm
    // change history below).
    const trackingFields = ["connectionStatus", "enthusiasm"] as const;
    const needsTracking = trackingFields.some((f) => f in body);

    const row = await db.transaction(async tx => {
      await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff") await requireVisibleReferences(tx,req,body);
      const [auditBefore]=await tx.select().from(organizations).where(eq(organizations.id,id)).for("update");
      if (expected && (!auditBefore || (auditBefore as unknown as Record<string, unknown>)[expected.field] !== expected.value))
        throw new ActivityMutationError(409, "This profile value changed. Review the current record before applying the proposal.");
      if (origin==="chief-of-staff") {
        if(!auditBefore || auditBefore.archivedAt || !canSeeIdentity(auditBefore,getViewer(req))) throw new ActivityMutationError(404,"Organization not found.");
        guardConnectorEdit(body,auditBefore);
        if(!canSeeIdentity({...auditBefore,...body},getViewer(req))) throw new ActivityMutationError(403,"This change would hide the identity from Matt.");
      }
      const before=needsTracking?auditBefore:undefined;
      const updatedRows = await tx
      .update(organizations)
      .set({ ...body, updatedAt: new Date() } as never)
      .where(eq(organizations.id, id))
      .returning(orgColumns)
      .catch((error: unknown) => {
        if (body.ein && isEinConflict(error)) {
          respondEinConflict(res);
          return null;
        }
        throw error;
      });
    if (!updatedRows) return undefined;
    const [row] = updatedRows;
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
            entityType: "organization",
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
            entityType: "organization",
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

      await auditActivityMutation(tx,req,origin,"organization",auditBefore,row);
      return row;
    });
    if(!row) { if(!res.headersSent) notFound(res,"organization"); return; }
    res.json(row);
}
router.patch("/organizations/:id", asyncHandler((req,res)=>activityCommandResponse(res,()=>updateOrganizationCommand(req,res))));

export default router;
