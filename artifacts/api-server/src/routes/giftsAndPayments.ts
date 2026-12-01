import { personGivingScope } from "../lib/personGivingScope";
import { giftNeedsThankYouSql } from "../lib/giftThankYouEligibility";
import { nonDraftEmailSql } from "../lib/emailDeliveryState";
import {
  Router,
  type IRouter,
  type Request,
  type Response,
} from "express";
import { db } from "@workspace/db";
import { enqueueDonorSignal } from "../lib/taskSuggestionQueue";
import { csvFilename, csvLine } from "../lib/csvExport";
import {
  EXPORT_BATCH_SIZE,
  GIFT_EXPORT_FIELDS,
  loadExportContext,
  parseFieldsParam,
  selectExportFields,
} from "../lib/csvExportFields";
import {
  giftsAndPayments,
  giftAllocations,
  stagedPayments,
  opportunitiesAndPledges,
  pledgeAllocations,
  pledgeExpectedPayments,
  bulkOperations,
  organizations,
  households,
  people,
  emailMessages,
  emailAttachments,
  emails,
  peopleEntityRoles,
  stripeStagedCharges,
  stripePayouts,
  donorboxDonations,
  paymentUnits,
  sourceLinks,
  type NewGiftAllocation,
} from "@workspace/db/schema";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { getAppUser } from "../lib/appRequest";
import { getViewer, type Viewer } from "../lib/identityVisibility";
import {
  donorDisplayColumns,
  maskDonorDisplayFields,
} from "../lib/donorJoinSelect";
import {
  donorboxEnrichmentSelect,
  donorboxEnrichmentOrNull,
} from "../lib/donorboxEnrichment";
import { giftWorklistConds, type GiftWorklist } from "../lib/worklists";

// Gifts have no primary-contact denormalization, so the shared donor masking
// helper (see lib/donorJoinSelect.ts) covers the full set: it masks the
// organization / individual-giver display names and strips the anonymous/owner
// helper aliases so the JSON response shape is unchanged.
const maskGiftDonorRow = maskDonorDisplayFields;

// See opportunitiesAndPledges.ts for rationale — same denormalized
// donor display names joined from funders / households / people, plus
// three de-duplicated aggregates from gift_allocations so the gifts
// list can render Entities / Usages / Grant years inline without
// fanning out per-row fetches.
// Named gift-header projection, reused by the QuickBooks reconcile/mint routes
// (matching.ts, actions.ts) that echo a gift row directly, plus the opportunities
// payments projection and the archive/unarchive routes.
// This is the single named column set every full-row gift select flows through
// (see deprecated-column-response-leak). Columns fully retired from the schema
// (grant_year, needs_research, processor_fee, final_amount_qb_staged_payment_id,
// finalAmountStripeChargeId, final_amount_source, original_human_crm_amount)
// simply fall out of getTableColumns and never reach a response.
export const giftHeaderColumns = getTableColumns(giftsAndPayments);

// Extended gift select that adds live-derived read-only fields (type and
// quickbooksTieStatus) alongside the static header columns. Use instead of
// giftHeaderColumns for SELECT (non-mutation) queries that need these fields.
export const giftSelectWithDerived = {
  ...giftHeaderColumns,
  type: deriveGiftTypeExpr().as("type"),
  quickbooksTieStatus: deriveGiftQbTieLiveExpr().as("quickbooks_tie_status"),
};

const donorJoinSelect = {
  ...giftSelectWithDerived,
  // Shared donor display names + priorities + anonymous/owner helpers
  // (see lib/donorJoinSelect.ts) — identical to the opportunities route.
  ...donorDisplayColumns,
  entityIds: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.entity_id ORDER BY ga.entity_id)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id} AND ga.entity_id IS NOT NULL
  )`.as("entity_ids"),
  displayUsages: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.display_usage ORDER BY ga.display_usage)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id} AND ga.display_usage IS NOT NULL
  )`.as("display_usages"),
  grantYears: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.grant_year ORDER BY ga.grant_year)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id} AND ga.grant_year IS NOT NULL
  )`.as("grant_years"),
  regionIds: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT r ORDER BY r)
    FROM gift_allocations ga, UNNEST(ga.region_ids) AS r
    WHERE ga.gift_id = ${giftsAndPayments.id}
  )`.as("region_ids"),
  fundableProjectIds: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.fundable_project_id ORDER BY ga.fundable_project_id)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id} AND ga.fundable_project_id IS NOT NULL
  )`.as("fundable_project_ids"),
  // ── Restriction aggregates across allocations (column-chooser opt-in). ──
  // All four mirror the per-allocation fields; arrays are de-duplicated.
  // purposeVerbatims: free-text donor restriction language (verbatim).
  // *RestrictionTypes: distinct axis enum values — donor_restricted /
  //   wf_restricted / unrestricted. Cast ::text to avoid the pg-enum Drizzle
  //   pitfall (array of unknown enum type → wrong runtime type).
  // restrictionLabel: Restricted / Unrestricted. Restricted when any allocation
  //   has a donor-restricted axis (regional/usage/time), a fundable project,
  //   or an entity other than wildflower_foundation. NULL = no allocations.
  purposeVerbatims: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.purpose_verbatim ORDER BY ga.purpose_verbatim)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id} AND ga.purpose_verbatim IS NOT NULL
  )`.as("purpose_verbatims"),
  regionalRestrictionTypes: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.regional_restriction_type::text ORDER BY ga.regional_restriction_type::text)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id}
  )`.as("regional_restriction_types"),
  otherRestrictionTypes: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.other_restriction_type::text ORDER BY ga.other_restriction_type::text)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id}
  )`.as("other_restriction_types"),
  timeRestrictionTypes: sql<string[] | null>`(
    SELECT ARRAY_AGG(DISTINCT ga.time_restriction_type::text ORDER BY ga.time_restriction_type::text)
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id}
  )`.as("time_restriction_types"),
  restrictionLabel: sql<string | null>`(
    SELECT CASE
      WHEN BOOL_OR(
        ga.regional_restriction_type = 'donor_restricted'
        OR ga.other_restriction_type = 'donor_restricted'
        OR ga.time_restriction_type = 'donor_restricted'
        OR ga.fundable_project_id IS NOT NULL
        OR (ga.entity_id IS NOT NULL AND ga.entity_id != 'wildflower_foundation')
      ) THEN 'Restricted'
      WHEN COUNT(*) > 0 THEN 'Unrestricted'
      ELSE NULL
    END
    FROM gift_allocations ga
    WHERE ga.gift_id = ${giftsAndPayments.id}
  )`.as("restriction_label"),
  // Display name of the gift's payment intermediary (DAF / platform), if any.
  // Correlated subquery so no extra join is forced on donorJoinSelect callers.
  paymentIntermediaryName: sql<string | null>`(
    SELECT pi.name FROM payment_intermediaries pi
    WHERE pi.id = ${giftsAndPayments.paymentIntermediaryId}
  )`.as("payment_intermediary_name"),
  // The QuickBooks staged payment linked to this gift via the authoritative
  // cash-application ledger (one anchoring payment_id, LIMIT 1). Lets the
  // reconciler show linked status and offer an unmatch action. Read from the
  // ledger (T003 cutover); the legacy scattered linkage columns are retained for
  // rollback but no longer read here.
  quickbooksStagedPaymentId: qbLedgerPaymentIdForGift().as(
    "quickbooks_staged_payment_id",
  ),
  // Donorbox badge for the gifts list — true when a counted ledger row backs
  // this gift from Donorbox directly OR from a Stripe charge that has a
  // Donorbox donation behind it. Same single authority as the workbench badge
  // (donorboxBackedExistsSql in lib/paymentApplications.ts).
  donorboxBacked: sql<boolean>`${sql.raw(
    donorboxBackedExistsSql(`"gifts_and_payments"."id"`),
  )}`.as("donorbox_backed"),
  // Task #448 — settled amount + processor fees derived at read time from the
  // gift's LINKED payments (QuickBooks + Stripe + non-stripe Donorbox), via the
  // one shared {settledGross, totalFees} helper. Replaces the now-dropped header
  // processorFee and the deprecated final_amount_* columns. NULL when nothing has
  // landed yet.
  derivedSettledAmount: derivedSettledAmountForGift().as(
    "derived_settled_amount",
  ),
  derivedProcessorFee: derivedProcessorFeeForGift().as("derived_processor_fee"),
  // Canonical ownership signal for reconciliation pickers. This deliberately
  // includes manually composed bank payment units that have no downstream QBO
  // evidence yet.
  hasPaymentEvidence: hasCanonicalPaymentUnitForGift().as(
    "has_payment_evidence",
  ),
  // Task #594 — off-books / payment-exempt is DERIVED ONLY from the gift's
  // allocation entities (off-books when it has allocations and every one sits on
  // a no-payment entity). Replaces the retired header booleans; the way to make a
  // gift off-books is to put its allocations on a no-payment entity.
  offBooks: giftIsOffBooksExpr().as("off_books"),
};
import {
  ListGiftsAndPaymentsQueryParams,
  CreateGiftOrPaymentBodyRefined,
  UpdateGiftOrPaymentBody,
  BulkUpdateGiftsAndPaymentsBody,
  BulkArchiveGiftsAndPaymentsBody,
  MergeGiftsAndPaymentsBody,
  MergeGiftsIntoPledgeBody,
  SplitGiftIntoPledgeBody,
  RevertGiftToOpportunityBody,
  ResolveGiftOverpayBody,
  validateGiftInvariants,
  validateOppInvariants,
  type InvariantIssue,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { ObjectStorageService } from "../lib/objectStorage";
import {
  asyncHandler,
  newId,
  normalizeArrayQuery,
  notFound,
  parseOrBadRequest,
  parsePagination,
  parseBoolQuery,
  paramId,
  splitBlank,
} from "../lib/helpers";
import {
  freezeErrorBody,
  resolveGiftFreeze,
  resolveGiftFreezeById,
  respondFrozen,
} from "../lib/freezeGuard";
import {
  getCurrentOpenFiscalYear,
  todayInChicago,
} from "../lib/governingFiscalYear";
import {
  computeGiftSurplus,
  findActiveOverpayChildGiftId,
} from "../lib/auditCloseResolution";
import {
  seedInitialGiftAllocation,
  assertGiftHasAllocations,
} from "../lib/giftAllocationSeed";
import { auditCreate, auditUpdate } from "../lib/audit";
import { executeBulkUpdate } from "../lib/bulkUpdate";
import {
  activeOnlyUnlessAdmin,
  archiveOne,
  requireAdmin,
  executeBulkArchive,
  unarchiveOne,
} from "../lib/archive";
import { applyDerivedOppFieldsMany } from "../lib/pledgeStage";
import { deriveGiftQbTieLiveExpr, type GiftQbTie } from "../lib/giftQbTie";
import { requireFinance } from "../lib/financeGuard";
import { deriveGiftTypeExpr } from "../lib/giftTypeDerived";
import { absorbGiftEvidenceIntoSurvivor } from "../lib/giftCombine";
import { repointFundraisingReferences } from "../lib/fundraisingConsolidation";
import {
  qbLedgerExistsForGift,
  qbLedgerPaymentIdForGift,
  stripeLedgerGiftIdForCharge,
  stripeLedgerMintedGiftIdForCharge,
  donorboxBackedExistsSql,
  untiePaymentUnitFromGift,
} from "../lib/paymentApplications";
import { isReimbursablePlaceholderGift } from "../lib/reimbursablePlaceholder";
import { isFlaggedForResearch } from "../lib/flaggedForResearch";
import {
  derivedSettledAmountForGift,
  derivedProcessorFeeForGift,
  giftIsOffBooksExpr,
  hasCanonicalPaymentUnitForGift,
} from "../lib/giftPaymentSummary";
import { deriveGiftLanes } from "../lib/reconciliationLanes";
import { stagedStatusSql } from "../lib/derivedStatus";
import { inArray } from "drizzle-orm";
import { personDisplayNameSql } from "../lib/personNameSql";

const GIFTS_ARRAY_PARAMS = [
  "type",
  "paymentMethod",
  "ownerUserId",
  "entityId",
  "fiscalYear",
  "fundableProjectId",
  "intendedUsage",
  "quickbooksTie",
  "restrictionLabels",
  "regionalRestrictionTypes",
  "otherRestrictionTypes",
  "timeRestrictionTypes",
  "campaignSlugs",
] as const;

const router: IRouter = Router();
router.use(requireAuth);

function respondInvariantFailure(
  res: Response,
  issues: InvariantIssue[],
): void {
  res.status(400).json({
    error: "validation_error",
    message: "Request validation failed",
    details: {
      issues: issues.map((i) => ({ path: [i.path], message: i.message })),
    },
  });
}

// Build the WHERE clause + sort order for the gifts list from the request's
// query params. Shared verbatim by the JSON list endpoint and the CSV export
// endpoint so exports can never drift from the on-screen filters/archive
// rules. Returns null after responding 400 when the query params are invalid.
async function buildGiftsListWhere(
  req: Request,
  res: Response,
): Promise<{
  q: ReturnType<typeof ListGiftsAndPaymentsQueryParams.parse>;
  where: SQL | undefined;
  allocationScope: SQL | undefined;
  orderBy: (SQL | ReturnType<typeof desc>)[];
} | null> {
    const normalizedQuery = normalizeArrayQuery(
      req.query as Record<string, unknown>,
      GIFTS_ARRAY_PARAMS,
    );
    const q = parseOrBadRequest(
      ListGiftsAndPaymentsQueryParams,
      normalizedQuery,
      res,
    );
    if (!q) return null;
    const filters: SQL[] = [];
    if (q.search) {
      // Search the record name plus the donor display name (org / household /
      // individual giver). The donor tables are already left-joined below, and
      // the count query joins them too. Person name mirrors the
      // individualGiverPersonName expression in donorJoinSelect.
      //
      // Tokenized: each whitespace-separated word must match at least one of
      // the searched fields (AND across words, OR across fields per word), so
      // "Nancy Peretsman Bob Scully" finds the household "Nancy Peretsman and
      // Bob Scully" even though the typed phrase is not a contiguous
      // substring of any single field.
      for (const word of q.search.split(/\s+/).filter(Boolean)) {
        const term = `%${word}%`;
        filters.push(
          or(
            ilike(giftsAndPayments.name, term),
            ilike(organizations.name, term),
            ilike(households.name, term),
            sql`(${personDisplayNameSql(people)}) ILIKE ${term}`,
            // Linked payment intermediary name (correlated EXISTS — no join).
            sql`EXISTS (
              SELECT 1 FROM payment_intermediaries pi
              WHERE pi.id = ${giftsAndPayments.paymentIntermediaryId}
                AND pi.name ILIKE ${term}
            )`,
          )!,
        );
      }
    }
    // Date-received window (inclusive) for the reconciler's amount/date search.
    if (q.dateAfter)
      filters.push(gte(giftsAndPayments.dateReceived, q.dateAfter));
    if (q.dateBefore)
      filters.push(lte(giftsAndPayments.dateReceived, q.dateBefore));
    // Exact amount filter (major units) for the broad gift-search dialog —
    // numeric equality so "480" matches a stored "480.00". A non-numeric value
    // is silently ignored (never a 500).
    if (q.amount != null && q.amount !== "") {
      const amt = Number(q.amount);
      if (Number.isFinite(amt)) {
        filters.push(
          sql`(${giftsAndPayments.amount})::numeric = ${amt}::numeric`,
        );
      }
    }
    // Linked-to-QuickBooks filter — whether the gift has any QuickBooks
    // cash-application ledger row (T003 cutover). Correlated EXISTS, no join.
    if (q.linkedToQuickbooks === "linked") {
      filters.push(qbLedgerExistsForGift());
    } else if (q.linkedToQuickbooks === "unlinked") {
      filters.push(sql`NOT ${qbLedgerExistsForGift()}`);
    }
    // QuickBooks-tie status filter (live-derived). The synthetic value `untied`
    // expands to the on-books gifts that don't tie to QuickBooks
    // (missing + amount_mismatch) — the audit "off-books / doesn't tie" list.
    {
      const tie = q.quickbooksTie as string[] | undefined;
      if (tie && tie.length > 0) {
        const wanted = new Set<string>();
        for (const v of tie) {
          if (v === "untied") {
            wanted.add("missing");
            wanted.add("amount_mismatch");
          } else {
            wanted.add(v);
          }
        }
        if (wanted.size > 0) {
          const vals = [...wanted].map((v) => sql`${v}`);
          filters.push(
            sql<boolean>`(${deriveGiftQbTieLiveExpr()}) IN (${sql.join(vals, sql`, `)})`,
          );
        }
      }
    }
    // Awaiting-funding-evidence queue (edge case B4): CRM-first gifts a
    // fundraiser logged before any funding evidence arrived. Answered entirely
    // by the ledger-derived tie: `quickbooks_tie_status = 'missing'` (which
    // already excludes off-books/exempt and Stripe-sourced/tied gifts). The
    // retired final_amount_source column is no longer consulted (Task #757).
    // Read raw — `zod.coerce.boolean()` would coerce the string "false" to true.
    if (req.query.awaitingEvidence === "true") {
      filters.push(sql<boolean>`(${deriveGiftQbTieLiveExpr()}) = 'missing'`);
    }
    // "Browse unlinked CRM gifts" has a stricter, separate contract: no
    // canonical payment unit currently owns the gift. A bank-linked gift can
    // legitimately still be waiting for its downstream QBO record.
    if (req.query.unlinkedToPaymentUnit === "true") {
      filters.push(sql<boolean>`NOT ${hasCanonicalPaymentUnitForGift()}`);
    }
    // Donorbox-backed filter — keeps only gifts where a counted ledger row is
    // Donorbox-sourced directly or Stripe-sourced via a Donorbox donation.
    if (req.query.donorboxBacked === "true") {
      filters.push(
        sql.raw(donorboxBackedExistsSql(`"gifts_and_payments"."id"`)),
      );
    }
    {
      const f = splitBlank(q.type as string[] | undefined);
      // Type is now live-derived (always non-null) — blank values are ignored;
      // value filter uses the derived expression.
      if (f.values.length > 0) {
        const vals = (f.values as string[]).map((v) => sql`${v}`);
        filters.push(
          sql<boolean>`(${deriveGiftTypeExpr()}) IN (${sql.join(vals, sql`, `)})`,
        );
      }
    }
    if (q.organizationId)
      filters.push(eq(giftsAndPayments.organizationId, q.organizationId));
    if (q.householdId)
      filters.push(eq(giftsAndPayments.householdId, q.householdId));
    if (q.individualGiverPersonId)
      filters.push(
        parseBoolQuery(req, "includeGivingRelationships") === true ? personGivingScope(q.individualGiverPersonId, giftsAndPayments) : eq(giftsAndPayments.individualGiverPersonId, q.individualGiverPersonId),
      );
    if (q.opportunityId)
      filters.push(eq(giftsAndPayments.opportunityId, q.opportunityId));
    {
      const f = splitBlank(q.paymentMethod as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(giftsAndPayments.paymentMethod),
            inArray(giftsAndPayments.paymentMethod, f.values as never[]),
          )!,
        );
      else if (f.wantsBlank)
        filters.push(isNull(giftsAndPayments.paymentMethod));
      else if (f.values.length > 0)
        filters.push(
          inArray(giftsAndPayments.paymentMethod, f.values as never[]),
        );
    }
    {
      const f = splitBlank(q.ownerUserId as string[] | undefined);
      if (f.wantsBlank && f.values.length > 0)
        filters.push(
          or(
            isNull(giftsAndPayments.ownerUserId),
            inArray(giftsAndPayments.ownerUserId, f.values),
          )!,
        );
      else if (f.wantsBlank) filters.push(isNull(giftsAndPayments.ownerUserId));
      else if (f.values.length > 0)
        filters.push(inArray(giftsAndPayments.ownerUserId, f.values));
    }
    // The list, export, and giving total use the same allocation scope. A
    // gift with allocations for different funds or years cannot match by
    // satisfying each dimension on a different row.
    const purposeScope = and(
      q.entityId?.length ? inArray(giftAllocations.entityId, q.entityId) : undefined,
      q.fundableProjectId?.length
        ? inArray(giftAllocations.fundableProjectId, q.fundableProjectId)
        : undefined,
      q.intendedUsage?.length
        ? inArray(giftAllocations.intendedUsage, q.intendedUsage)
        : undefined,
    );
    const fiscalYears = splitBlank(q.fiscalYear);
    const allocationScope = and(
      purposeScope,
      fiscalYears.values.length
        ? inArray(giftAllocations.grantYear, fiscalYears.values)
        : undefined,
    );
    const giftAllocationsQuery = sql`SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id}`;
    const matchingAllocation = allocationScope
      ? sql`EXISTS (${giftAllocationsQuery} AND ${allocationScope})`
      : undefined;
    if (fiscalYears.wantsBlank && !fiscalYears.values.length) {
      filters.push(sql`NOT EXISTS (${giftAllocationsQuery})`);
    }
    if (matchingAllocation) {
      // Preserve the existing "(Blank)" choice for gifts without allocations.
      filters.push(
        fiscalYears.wantsBlank && !purposeScope
          ? sql`(${matchingAllocation} OR NOT EXISTS (${giftAllocationsQuery}))`
          : matchingAllocation,
      );
    }
    // Presence filters on computed rollup fields (has value vs blank).
    // Each mirrors the matching column expression in donorJoinSelect.
    if (q.entitiesPresence === "has") {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.entityId} IS NOT NULL)`,
      );
    } else if (q.entitiesPresence === "blank") {
      filters.push(
        sql`NOT EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.entityId} IS NOT NULL)`,
      );
    }
    if (q.usagesPresence === "has") {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.displayUsage} IS NOT NULL)`,
      );
    } else if (q.usagesPresence === "blank") {
      filters.push(
        sql`NOT EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.displayUsage} IS NOT NULL)`,
      );
    }
    if (q.grantYearsPresence === "has") {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.grantYear} IS NOT NULL)`,
      );
    } else if (q.grantYearsPresence === "blank") {
      filters.push(
        sql`NOT EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.grantYear} IS NOT NULL)`,
      );
    }
    if (q.thankYouSentAtPresence === "has")
      filters.push(sql`${giftsAndPayments.thankYouSentAt} IS NOT NULL`);
    else if (q.thankYouSentAtPresence === "blank")
      filters.push(sql`${giftsAndPayments.thankYouSentAt} IS NULL`);
    if (parseBoolQuery(req, "needsThankYou") === true)
      filters.push(giftNeedsThankYouSql());
    if (q.dateReceivedPresence === "has")
      filters.push(sql`${giftsAndPayments.dateReceived} IS NOT NULL`);
    else if (q.dateReceivedPresence === "blank")
      filters.push(sql`${giftsAndPayments.dateReceived} IS NULL`);
    if (q.purposeVerbatimPresence === "has") {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.purposeVerbatim} IS NOT NULL)`,
      );
    } else if (q.purposeVerbatimPresence === "blank") {
      filters.push(
        sql`NOT EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${giftAllocations.purposeVerbatim} IS NOT NULL)`,
      );
    }
    {
      // Shared EXISTS predicate: mirrors the restrictionLabel SQL formula.
      const RESTRICTED_EXISTS = sql`EXISTS (SELECT 1 FROM gift_allocations ga WHERE ga.gift_id = ${giftsAndPayments.id} AND (ga.regional_restriction_type = 'donor_restricted' OR ga.other_restriction_type = 'donor_restricted' OR ga.time_restriction_type = 'donor_restricted' OR ga.fundable_project_id IS NOT NULL OR (ga.entity_id IS NOT NULL AND ga.entity_id != 'wildflower_foundation')))`;
      const labels = (q.restrictionLabels as string[] | undefined) ?? [];
      if (labels.length > 0) {
        const clauses: SQL[] = [];
        for (const label of labels) {
          if (label === "restricted") {
            clauses.push(RESTRICTED_EXISTS);
          } else if (label === "unrestricted") {
            clauses.push(sql`NOT ${RESTRICTED_EXISTS}`);
          }
        }
        if (clauses.length > 0) filters.push(or(...clauses)!);
      }
    }
    // Per-axis restriction type filters — each is an OR across allocations,
    // axes are AND-ed together.
    if (q.regionalRestrictionTypes && q.regionalRestrictionTypes.length > 0) {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${inArray(giftAllocations.regionalRestrictionType, q.regionalRestrictionTypes as never[])})`,
      );
    }
    if (q.otherRestrictionTypes && q.otherRestrictionTypes.length > 0) {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${inArray(giftAllocations.otherRestrictionType, q.otherRestrictionTypes as never[])})`,
      );
    }
    if (q.timeRestrictionTypes && q.timeRestrictionTypes.length > 0) {
      filters.push(
        sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${inArray(giftAllocations.timeRestrictionType, q.timeRestrictionTypes as never[])})`,
      );
    }
    // Campaign filter — gifts whose campaign_slug is in the given set (OR).
    if (q.campaignSlugs && q.campaignSlugs.length > 0) {
      filters.push(
        inArray(giftsAndPayments.campaignSlug, q.campaignSlugs as string[]),
      );
    }
    // Donor-lifecycle worklist preset — composite predicate shared verbatim
    // with the dashboard worklist counts (see lib/worklists).
    if (q.worklist)
      filters.push(...giftWorklistConds(q.worklist as GiftWorklist));
    const archivedFilter = activeOnlyUnlessAdmin(
      req,
      giftsAndPayments.archivedAt,
    );
    if (archivedFilter) filters.push(archivedFilter);
    const where = filters.length ? and(...filters) : undefined;
    // Sort order (default date_desc). Amount is a numeric text column, so cast
    // for a true numeric sort; a NULLS LAST tiebreaker on dateReceived keeps the
    // order stable. Mirrors the staged-payments list sort options.
    const amountNum = sql`(${giftsAndPayments.amount})::numeric`;
    const orderBy =
      q.sort === "amount_desc"
        ? [desc(amountNum), desc(giftsAndPayments.dateReceived)]
        : q.sort === "amount_asc"
          ? [asc(amountNum), desc(giftsAndPayments.dateReceived)]
          : q.sort === "date_asc"
            ? [asc(giftsAndPayments.dateReceived)]
            : [desc(giftsAndPayments.dateReceived)];
    return { q, where, allocationScope, orderBy };
}

router.get(
  "/gifts-and-payments",
  asyncHandler(async (req, res) => {
    const built = await buildGiftsListWhere(req, res);
    if (!built) return;
    const { q, where, allocationScope, orderBy } = built;
    const { limit, page, offset } = parsePagination(q);
    const [rows, [{ value: total } = { value: 0 }], summary] = await Promise.all([
      db
        .select(donorJoinSelect)
        .from(giftsAndPayments)
        .leftJoin(
          organizations,
          eq(organizations.id, giftsAndPayments.organizationId),
        )
        .leftJoin(households, eq(households.id, giftsAndPayments.householdId))
        .leftJoin(
          people,
          eq(people.id, giftsAndPayments.individualGiverPersonId),
        )
        .where(where)
        .orderBy(...orderBy)
        .limit(limit)
        .offset(offset),
      db
        .select({ value: count() })
        .from(giftsAndPayments)
        .leftJoin(
          organizations,
          eq(organizations.id, giftsAndPayments.organizationId),
        )
        .leftJoin(households, eq(households.id, giftsAndPayments.householdId))
        .leftJoin(
          people,
          eq(people.id, giftsAndPayments.individualGiverPersonId),
        )
        .where(where),
      parseBoolQuery(req, "summarizeGiving") === true
        ? db
            .select({
              giftCount: sql<number>`count(distinct ${giftsAndPayments.id})`.mapWith(Number),
              amount: sql<string>`coalesce(sum(${giftAllocations.subAmount}), 0)::text`,
            })
            .from(giftsAndPayments)
            .innerJoin(giftAllocations, eq(giftAllocations.giftId, giftsAndPayments.id))
            .leftJoin(organizations, eq(organizations.id, giftsAndPayments.organizationId))
            .leftJoin(households, eq(households.id, giftsAndPayments.householdId))
            .leftJoin(people, eq(people.id, giftsAndPayments.individualGiverPersonId))
            .where(and(
              where,
              allocationScope,
              isNotNull(giftAllocations.grantYear),
              isNotNull(giftAllocations.subAmount),
              isNotNull(giftsAndPayments.dateReceived),
              isNull(giftsAndPayments.archivedAt),
              sql`${giftsAndPayments.loanOrGrant} IS DISTINCT FROM 'loan'`,
            ))
        : undefined,
    ]);
    const viewer = getViewer(req);
    const data = rows.map((r) => {
      const masked = maskGiftDonorRow(r, viewer);
      return {
        ...masked,
        reconciliationLanes: deriveGiftLanes(
          masked.quickbooksTieStatus as GiftQbTie,
        ),
      };
    });
    res.json({
      data,
      pagination: { page, limit, total: Number(total) },
      givingSummary: summary?.[0],
    });
  }),
);

// CSV export — same filters/masking as the JSON list, but batches through
// EVERY matching row (no page limit). `?fields=` narrows to the requested
// column keys; omitted = all permitted fields.
router.get(
  "/gifts-and-payments/export.csv",
  asyncHandler(async (req, res) => {
    const built = await buildGiftsListWhere(req, res);
    if (!built) return;
    const { where, orderBy } = built;
    const viewer = getViewer(req);
    const fields = selectExportFields(
      GIFT_EXPORT_FIELDS,
      parseFieldsParam(req.query.fields),
    );
    const ctx = await loadExportContext();
    res
      .status(200)
      .type("text/csv; charset=utf-8")
      .setHeader(
        "Content-Disposition",
        `attachment; filename="${csvFilename("gifts")}"`,
      );
    // Stream batch-by-batch so memory stays bounded regardless of row count.
    res.write(`\uFEFF${csvLine(fields.map((f) => f.label))}`);
    for (let offset = 0; ; offset += EXPORT_BATCH_SIZE) {
      const batch = await db
        .select(donorJoinSelect)
        .from(giftsAndPayments)
        .leftJoin(
          organizations,
          eq(organizations.id, giftsAndPayments.organizationId),
        )
        .leftJoin(households, eq(households.id, giftsAndPayments.householdId))
        .leftJoin(
          people,
          eq(people.id, giftsAndPayments.individualGiverPersonId),
        )
        .where(where)
        // Stable tiebreak so batch pagination never skips/dupes rows.
        .orderBy(...orderBy, asc(giftsAndPayments.id))
        .limit(EXPORT_BATCH_SIZE)
        .offset(offset);
      for (const raw of batch) {
        const row = maskGiftDonorRow(raw, viewer) as Record<string, unknown>;
        res.write(csvLine(fields.map((f) => f.value(row, ctx))));
      }
      if (batch.length < EXPORT_BATCH_SIZE) break;
    }
    res.end();
  }),
);

async function buildGiftDetail(id: string, viewer: Viewer) {
  const row = await db
    .select(donorJoinSelect)
    .from(giftsAndPayments)
    .leftJoin(
      organizations,
      eq(organizations.id, giftsAndPayments.organizationId),
    )
    .leftJoin(households, eq(households.id, giftsAndPayments.householdId))
    .leftJoin(people, eq(people.id, giftsAndPayments.individualGiverPersonId))
    .where(eq(giftsAndPayments.id, id))
    .then((r) => r[0]);
  if (!row) return null;
  const allocations = await db
    .select()
    .from(giftAllocations)
    .where(eq(giftAllocations.giftId, id));
  let thankYouAttachments: Array<{
    id: string;
    filename: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    downloadUrl: string;
  }> | null = null;
  if (row.thankYouEmailMessageId) {
    const atts = await db
      .select({
        id: emailAttachments.id,
        filename: emailAttachments.filename,
        mimeType: emailAttachments.mimeType,
        sizeBytes: emailAttachments.sizeBytes,
      })
      .from(emailAttachments)
      .where(eq(emailAttachments.emailMessageId, row.thankYouEmailMessageId));
    thankYouAttachments = atts.map((a) => ({
      ...a,
      downloadUrl: `/api/email-attachments/${a.id}/download`,
    }));
  }
  // Donorbox enrichment: a gift minted/matched from a Stripe-type Donorbox
  // donation is reachable via its linked Stripe charge
  // (donorbox_donations.stripe_charge_id = the gift's matched/created
  // stripe_staged_charges.id). 1:1 by the partial-unique stripe_charge_id index.
  // Enrichment only — never affects the gift's money.
  const donorboxRow = await db
    .select(donorboxEnrichmentSelect)
    .from(donorboxDonations)
    .innerJoin(
      stripeStagedCharges,
      eq(stripeStagedCharges.id, donorboxDonations.stripeChargeId),
    )
    // Ledger read (pointer columns retired): the counted stripe application
    // links the charge to this gift.
    .where(sql`${stripeLedgerGiftIdForCharge()} = ${id}`)
    .limit(1)
    .then((r) => r[0] ?? null);

  const masked = maskGiftDonorRow(row, viewer);
  // Derived audit-close resolution state (never persisted — see the
  // GiftAuditCloseResolution schema). Drives the "book surplus gift" action;
  // the surplus reuses the resolve-overpay route's shared helper. The surplus
  // read runs in a trivial read transaction because computeGiftSurplus takes a
  // Tx (via getGiftPaymentSummary).
  const giftFreeze = await resolveGiftFreeze(undefined, row.dateReceived);
  const [
    overpaySurplusRaw,
    resolvedByGiftId,
    reimbursablePlaceholderWarning,
    flaggedForResearch,
  ] = await Promise.all([
    db.transaction((tx) =>
      computeGiftSurplus(tx, { id: row.id, amount: row.amount }),
    ),
    findActiveOverpayChildGiftId(id),
    // Guardrail: warn when this gift is a full-award placeholder on a
    // reimbursable pledge with no settlement evidence (nudge to book real
    // reimbursement checks instead — see lib/reimbursablePlaceholder.ts).
    isReimbursablePlaceholderGift(id),
    // Passive "Needs research" badge — driven solely by the Cleanup Queue.
    isFlaggedForResearch(id),
  ]);
  return {
    ...masked,
    reconciliationLanes: deriveGiftLanes(
      masked.quickbooksTieStatus as GiftQbTie,
    ),
    reimbursablePlaceholderWarning,
    flaggedForResearch,
    allocations,
    thankYouAttachments,
    donorbox: donorboxEnrichmentOrNull(donorboxRow),
    auditClose: {
      frozen: giftFreeze.frozen,
      frozenFiscalYearLabel: giftFreeze.frozen
        ? giftFreeze.fiscalYearLabel
        : null,
      overpaySurplus: Math.max(0, overpaySurplusRaw).toFixed(2),
      resolvedByGiftId,
    },
  };
}

router.get(
  "/gifts-and-payments/:id",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const detail = await buildGiftDetail(id, getViewer(req));
    if (!detail) return notFound(res, "gift");
    res.json(detail);
  }),
);

router.post(
  "/gifts-and-payments/bulk-update",
  asyncHandler(async (req, res) => {
    await executeBulkUpdate(req, res, {
      entity: "gifts_and_payments",
      table: giftsAndPayments,
      bodySchema: BulkUpdateGiftsAndPaymentsBody,
      // Fiscal-year freeze: skip (fail) any gift whose governing FY is
      // audit-closed, or a re-date that would move it into a closed FY.
      freezeCheck: (existing, cleanPatch) =>
        resolveGiftFreeze(
          (existing as Record<string, unknown>).dateReceived as
            | string
            | null
            | undefined,
          (cleanPatch as Record<string, unknown>).dateReceived as
            | string
            | null
            | undefined,
        ),
      allowedFields: [
        "ownerUserId",
        "loanOrGrant",
        "paymentMethod",
        "dateReceived",
      ],
      // Allocation-set reconciliation fields — managed via extraApply
      // rather than as columns on gifts_and_payments.
      virtualFields: [
        "entityIds",
        "entityIdsMode",
        "grantYears",
        "grantYearsMode",
        "intendedUsage",
        "fundableProjectId",
      ],
      // Reconcile gift_allocations to match the requested entityIds /
      // grantYears sets. Each virtual field is independent and only
      // touches allocation rows where that column is set; replace
      // wipes those rows (DESTRUCTIVE — loses subAmount and the
      // counterpart field on those rows), append adds missing values
      // only.
      extraApply: async (tx, id, vp) => {
        const v = vp as {
          entityIds?: string[];
          entityIdsMode?: string;
          grantYears?: string[];
          grantYearsMode?: string;
          intendedUsage?: NewGiftAllocation["intendedUsage"];
          fundableProjectId?: string | null;
        };
        if (v.entityIds) {
          const mode = v.entityIdsMode === "append" ? "append" : "replace";
          if (mode === "replace") {
            await tx
              .delete(giftAllocations)
              .where(
                and(
                  eq(giftAllocations.giftId, id),
                  sql`${giftAllocations.entityId} IS NOT NULL`,
                ),
              );
          }
          const existing =
            mode === "append"
              ? (
                  await tx
                    .select({ e: giftAllocations.entityId })
                    .from(giftAllocations)
                    .where(eq(giftAllocations.giftId, id))
                )
                  .map((r: { e: string | null }) => r.e)
                  .filter((e: string | null): e is string => !!e)
              : [];
          for (const entityId of v.entityIds.filter(
            (e) => !existing.includes(e),
          )) {
            await tx.insert(giftAllocations).values({
              id: newId(),
              giftId: id,
              entityId,
            });
          }
        }
        if (v.grantYears) {
          const mode = v.grantYearsMode === "append" ? "append" : "replace";
          if (mode === "replace") {
            await tx
              .delete(giftAllocations)
              .where(
                and(
                  eq(giftAllocations.giftId, id),
                  sql`${giftAllocations.grantYear} IS NOT NULL`,
                ),
              );
          }
          const existing =
            mode === "append"
              ? (
                  await tx
                    .select({ y: giftAllocations.grantYear })
                    .from(giftAllocations)
                    .where(eq(giftAllocations.giftId, id))
                )
                  .map((r: { y: string | null }) => r.y)
                  .filter((y: string | null): y is string => !!y)
              : [];
          for (const fy of v.grantYears.filter((y) => !existing.includes(y))) {
            await tx.insert(giftAllocations).values({
              id: newId(),
              giftId: id,
              grantYear: fy,
            });
          }
        }
        // Intended usage applies to ALL of the gift's allocation rows.
        // Update every existing row to the chosen value; if the gift has
        // no allocation rows at all, create a single one carrying it so
        // the value is recorded. The fundable project link is only
        // meaningful for usage = 'project': set it on every row in that
        // case, and clear it (null) for any other usage so stale links
        // don't linger.
        if (v.intendedUsage) {
          const fundableProjectId =
            v.intendedUsage === "project"
              ? (v.fundableProjectId ?? null)
              : null;
          const existing = await tx
            .select({ id: giftAllocations.id })
            .from(giftAllocations)
            .where(eq(giftAllocations.giftId, id));
          if (existing.length > 0) {
            await tx
              .update(giftAllocations)
              .set({
                intendedUsage: v.intendedUsage,
                fundableProjectId,
                updatedAt: new Date(),
              })
              .where(eq(giftAllocations.giftId, id));
          } else {
            await tx.insert(giftAllocations).values({
              id: newId(),
              giftId: id,
              intendedUsage: v.intendedUsage,
              fundableProjectId,
            });
          }
        }
      },
    });
  }),
);

router.post(
  "/gifts-and-payments",
  asyncHandler(async (req, res) => {
    const body = parseOrBadRequest(
      CreateGiftOrPaymentBodyRefined,
      req.body,
      res,
    );
    if (!body) return;
    // Evidence-only gift creation (Task #788): a manual gift pointed at ANY
    // pledge/opportunity is blocked — money arriving in QuickBooks mints the
    // gift via reconciliation, keeping payment evidence the sole source of
    // pledge cash. The only escape hatch is the explicit off-books exception
    // (money that never appears in QuickBooks), gated to finance/admin.
    if (body.opportunityId) {
      if (!body.offBooksException) {
        return res.status(409).json({
          error: "manual_gift_on_pledge_blocked",
          message:
            "Manual gift creation against a pledge is blocked — payments are minted from QuickBooks evidence via reconciliation. Use offBooksException=true (finance only) for money that never hits QuickBooks.",
        });
      }
      if (!requireFinance(req, res)) return;
    }
    // Freeze guard: refuse to create a gift dated into an audit-closed FY.
    const freeze = await resolveGiftFreeze(undefined, body.dateReceived);
    if (freeze.frozen) return respondFrozen(res, freeze);
    // Wrap in a transaction so the header + its seeded allocation land together:
    // every gift MUST have at least one allocation (the sole home of money scope).
    // The non-blocking coding-capture fields (Task #585) plus grantYear (Task
    // #598 — grant year is allocation-level now) live on the seeded allocation,
    // NOT the gift header — pull them out before the header insert and thread them
    // to the seed. `sourceRecordUrl` stays on the header.
    const {
      entityId: captureEntityId,
      intendedUsage: captureIntendedUsage,
      fundableProjectId: captureFundableProjectId,
      regionalRestrictionType: captureRegionalRestrictionType,
      otherRestrictionType: captureOtherRestrictionType,
      timeRestrictionType: captureTimeRestrictionType,
      grantYear: captureGrantYear,
      // Request-level flag only (evidence-only escape hatch) — not a column.
      offBooksException: _offBooksException,
      ...headerBody
    } = body;
    const [row] = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(giftsAndPayments)
        .values({
          id: newId(),
          ...headerBody,
        })
        .returning(giftHeaderColumns);
      const created = inserted[0];
      if (created) {
        // Seed a single full-amount allocation (fiscal year from the gift date,
        // or the explicit grantYear if the body carried one) so the new gift is
        // never scope-less. Coding captured at creation is threaded on here;
        // anything left blank lands the gift in the incomplete-gift queue.
        await seedInitialGiftAllocation(tx, {
          giftId: created.id,
          amount: created.amount,
          dateReceived: created.dateReceived,
          grantYear: captureGrantYear,
          entityId: captureEntityId,
          intendedUsage: captureIntendedUsage,
          fundableProjectId: captureFundableProjectId,
          regionalRestrictionType: captureRegionalRestrictionType,
          otherRestrictionType: captureOtherRestrictionType,
          timeRestrictionType: captureTimeRestrictionType,
        });
        await assertGiftHasAllocations(tx, created.id);
      }
      return inserted;
    });
    await applyDerivedOppFieldsMany(row?.opportunityId);
    if (row) {
      // New gift is a fresh relationship signal — refresh the donor's
      // cached next-step suggestion (debounced + priority-gated downstream).
      enqueueDonorSignal({
        organizationId: row.organizationId,
        individualGiverPersonId: row.individualGiverPersonId,
      });
      await auditCreate(req, "gift", row.id, "Created gift");
    }
    res.status(201).json(row);
  }),
);

// Resolve an over-paid, audited (frozen) gift by booking the SURPLUS as a NEW
// gift in the current open FY, linked back via overpay_of_gift_id. The audited
// original is NEVER mutated — it stays quickbooks_tie_status='amount_mismatch'
// forever and reads as "resolved" only because this active linked child exists.
// Guards: governing FY must actually be audit-closed (pre-close mismatches are
// corrected in place), the gift must not already have an active surplus child,
// an open FY must exist to book into, and there must be a positive surplus
// (derived server-side from settled evidence, never trusted from the client).
router.post(
  "/gifts-and-payments/:id/resolve-overpay",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const body = parseOrBadRequest(ResolveGiftOverpayBody, req.body, res);
    if (!body) return;

    const original = await db
      .select()
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!original) return notFound(res, "gift");

    // The governing FY must be audit-closed. If it is still open, the mismatch
    // is corrected in place — the surplus gift is the post-close mechanism.
    const freeze = await resolveGiftFreeze(undefined, original.dateReceived);
    if (!freeze.frozen) {
      return res.status(409).json({
        error: "fiscal_year_not_closed",
        message:
          "This gift's fiscal year is still open — correct it in place instead of booking a surplus gift.",
      });
    }

    // At most one active surplus child per audited gift (also enforced by the
    // partial-unique index on overpay_of_gift_id).
    const [{ n: existing }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(giftsAndPayments)
      .where(
        and(
          eq(giftsAndPayments.overpayOfGiftId, id),
          isNull(giftsAndPayments.archivedAt),
        ),
      );
    if (existing > 0) {
      return res.status(409).json({
        error: "overpay_resolution_exists",
        message: "This gift already has an active surplus gift.",
      });
    }

    // Surplus lands in the current open FY; if none is open there is nowhere
    // valid to recognise it.
    const openFy = await getCurrentOpenFiscalYear();
    if (!openFy) {
      return res.status(409).json({
        error: "no_open_fiscal_year",
        message: "There is no open fiscal year to book the surplus gift into.",
      });
    }

    // Compute the surplus (settled evidence gross minus recorded amount) inside
    // the mint transaction; a non-positive surplus aborts the mint (nothing is
    // inserted) and returns 409.
    const surplusGiftId = newId();
    let surplus = 0;
    const row = await db.transaction(async (tx) => {
      surplus = await computeGiftSurplus(tx, {
        id: original.id,
        amount: original.amount,
      });
      if (surplus <= 0) return null;
      const inserted = await tx
        .insert(giftsAndPayments)
        .values({
          id: surplusGiftId,
          name: original.name
            ? `Overpayment — ${original.name}`
            : "Overpayment",
          // Donor XOR: copy all three FKs (exactly one is non-null on the source).
          organizationId: original.organizationId,
          individualGiverPersonId: original.individualGiverPersonId,
          householdId: original.householdId,
          amount: surplus.toFixed(2),
          dateReceived: todayInChicago(),
          loanOrGrant: original.loanOrGrant,
          overpayOfGiftId: id,
          details: body.reason ?? null,
        })
        .returning(giftHeaderColumns);
      const created = inserted[0];
      if (created) {
        // Seed the mandatory full-amount allocation in the open FY so the
        // surplus gift is never scope-less.
        await seedInitialGiftAllocation(tx, {
          giftId: created.id,
          amount: created.amount,
          dateReceived: created.dateReceived,
          grantYear: openFy.id,
        });
        await assertGiftHasAllocations(tx, created.id);
      }
      return created;
    });
    if (surplus <= 0) {
      return res.status(409).json({
        error: "no_surplus",
        message: "This gift is not over-paid — there is no surplus to book.",
      });
    }
    if (row) {
      await auditCreate(
        req,
        "gift",
        row.id,
        `Booked overpayment surplus of gift ${id}`,
      );
    }
    res.status(201).json(row);
  }),
);

router.patch(
  "/gifts-and-payments/:id",
  asyncHandler(async (req, res) => {
    const body = parseOrBadRequest(UpdateGiftOrPaymentBody, req.body, res);
    if (!body) return;
    if (body.thankYouNotNeeded !== undefined && getAppUser(req)?.role === "read_only") {
      return res.status(403).json({ error: "Read-only users cannot dismiss thank-yous." });
    }
    const id = paramId(req);
    const existing = await db
      .select()
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!existing) return notFound(res, "gift");

    // A pledge/opportunity link is a lifecycle correction, not an ordinary
    // field edit. Attaching and detaching both require the explicit correction
    // actions so payment evidence and pledge coverage are revalidated and
    // audited in one transaction.
    if (
      body.opportunityId !== undefined &&
      body.opportunityId !== existing.opportunityId
    ) {
      return res.status(409).json({
        error: "gift_pledge_link_correction_required",
        message:
          "Use an explicit pledge-payment correction action to attach or detach this gift.",
      });
    }

    // Validate merged post-update state so partial PATCHes can't bypass the
    // donor_xor DB CHECK and produce a 500.
    const merged = { ...existing, ...body };
    const issues = validateGiftInvariants({
      organizationId: merged.organizationId,
      individualGiverPersonId: merged.individualGiverPersonId,
      householdId: merged.householdId,
    });
    if (issues.length) return respondInvariantFailure(res, issues);

    // A payment gift and its opportunity/pledge must always have the same donor.
    // Generic PATCH may still edit the intermediary, owner, name, etc., but a
    // donor correction must first be made on the pledge or through an explicit
    // correction workflow rather than silently severing the relationship.
    if (existing.opportunityId) {
      const linked = await db
        .select({
          organizationId: opportunitiesAndPledges.organizationId,
          individualGiverPersonId:
            opportunitiesAndPledges.individualGiverPersonId,
          householdId: opportunitiesAndPledges.householdId,
        })
        .from(opportunitiesAndPledges)
        .where(eq(opportunitiesAndPledges.id, existing.opportunityId))
        .then((rows) => rows[0]);
      if (
        !linked ||
        linked.organizationId !== (merged.organizationId ?? null) ||
        linked.individualGiverPersonId !==
          (merged.individualGiverPersonId ?? null) ||
        linked.householdId !== (merged.householdId ?? null)
      ) {
        return res.status(409).json({
          error: "gift_pledge_donor_conflict",
          message:
            "A pledge payment must use the same donor as its opportunity or pledge. Correct the pledge donor or detach the gift through the explicit correction action.",
        });
      }
    }

    // Freeze guard: block edits to a gift whose governing FY is audit-closed, and
    // block moving date_received into a closed FY.
    const freeze = await resolveGiftFreeze(
      existing.dateReceived,
      merged.dateReceived,
    );
    if (freeze.frozen) return respondFrozen(res, freeze);

    // Deprecated compatibility field only — pledge relationship corrections
    // are rejected above and handled by explicit audited actions. Never write
    // this request-only field to the gift table.
    const { offBooksException: _patchOffBooksException, ...bodyColumns } = body;
    const giftWrite: typeof bodyColumns & {
      loanOrGrant?: "loan" | "grant";
      grantLetterUploadedAt?: string | null;
      thankYouLetterUploadedAt?: string | null;
    } = { ...bodyColumns };
    // Stamp the file-upload timestamps server-side: set to now when a URL is
    // provided, cleared to null when the URL is removed. Never client-settable.
    if (body.grantLetterUrl !== undefined) {
      giftWrite.grantLetterUploadedAt = body.grantLetterUrl
        ? new Date().toISOString()
        : null;
    }
    if (body.thankYouLetterUrl !== undefined) {
      giftWrite.thankYouLetterUploadedAt = body.thankYouLetterUrl
        ? new Date().toISOString()
        : null;
    }
    const [row] = await db
      .update(giftsAndPayments)
      .set({ ...giftWrite, updatedAt: new Date() })
      .where(eq(giftsAndPayments.id, id))
      .returning(giftHeaderColumns);
    if (!row) return notFound(res, "gift");
    // Amount/date edits can change the linked pledge's derived paid/lifecycle
    // state. Generic PATCH cannot change opportunity_id, so these normally
    // name the same pledge; keeping both values is harmless and defensive.
    await applyDerivedOppFieldsMany(existing.opportunityId, row.opportunityId);
    // Revenue coding is no longer a persisted snapshot on the allocation
    // (Task #449) — it's derived on demand from the allocation's scope + the
    // gift donor/type, so a donor or gift-type change needs no allocation rewrite.
    await auditUpdate(
      req,
      "gift",
      row.id,
      existing as Record<string, unknown>,
      row as Record<string, unknown>,
      Object.keys(body),
      "Updated gift",
    );
    res.json(row);
  }),
);

router.post(
  "/gifts-and-payments/bulk-archive",
  asyncHandler(async (req, res) => {
    // Archive is non-destructive: it only stamps archived_at, so unlike the
    // bulk DELETE it neither removes allocation rows nor needs the QuickBooks
    // split-link guard (the link is preserved) nor a pledge-coverage recompute.
    await executeBulkArchive(req, res, {
      entity: "gifts_and_payments",
      table: giftsAndPayments,
      bodySchema: BulkArchiveGiftsAndPaymentsBody,
      freezeResolver: resolveGiftFreezeById,
    });
  }),
);

router.post(
  "/gifts-and-payments/:id/archive",
  asyncHandler(async (req, res) => {
    await archiveOne(req, res, {
      entity: "gift",
      table: giftsAndPayments,
      responseColumns: giftHeaderColumns,
      freezeResolver: resolveGiftFreezeById,
    });
  }),
);

router.post(
  "/gifts-and-payments/:id/unarchive",
  asyncHandler(async (req, res) => {
    await unarchiveOne(req, res, {
      entity: "gift",
      table: giftsAndPayments,
      responseColumns: giftHeaderColumns,
      freezeResolver: resolveGiftFreezeById,
    });
  }),
);

// ──────────────────────────────────────────────────────────────────
// Merge routes
// ──────────────────────────────────────────────────────────────────

/**
 * Donor identity key for a row carrying the three donor FKs — used to compare
 * whether two records (gifts, pledges) share the same donor. "none" when no
 * donor FK is set (shouldn't happen for valid rows, which enforce donor XOR).
 */
function donorKeyOf(r: {
  organizationId: string | null;
  individualGiverPersonId: string | null;
  householdId: string | null;
}): string {
  if (r.organizationId != null) return `org:${r.organizationId}`;
  if (r.individualGiverPersonId != null)
    return `person:${r.individualGiverPersonId}`;
  if (r.householdId != null) return `household:${r.householdId}`;
  return "none";
}

/**
 * Consolidate gifts. The legacy combine_amounts mode sums distinct gifts;
 * deduplicate preserves one authoritative payment event and archives redundant
 * headers without moving their duplicate allocations into live reporting.
 */
router.post(
  "/gifts-and-payments/merge",
  asyncHandler(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = parseOrBadRequest(MergeGiftsAndPaymentsBody, req.body, res);
    if (!body) return;
    const primaryId = body.primaryId;
    const deduplicate = body.mode === "deduplicate";

    // De-dupe losers, drop the primary if it slipped into mergeIds.
    const seen = new Set<string>([primaryId]);
    const loserIds: string[] = [];
    for (const id of body.mergeIds) {
      if (!seen.has(id)) {
        seen.add(id);
        loserIds.push(id);
      }
    }
    if (loserIds.length === 0) {
      res.status(400).json({
        error: "validation_error",
        message:
          "mergeIds must contain at least one gift distinct from primaryId",
      });
      return;
    }

    const allIds = [primaryId, ...loserIds];
    const actor = getAppUser(req);

    type Outcome =
      | { ok: true; pledges: string[]; donorOrgId: string | null }
      | { ok: false; status: number; json: Record<string, unknown> }
      | { ok: false; invariant: InvariantIssue[] };

    // Everything that decides the outcome — the authoritative row read, the
    // sum, the donor default, and the QuickBooks-link guard — happens INSIDE
    // the transaction after FOR UPDATE so a concurrent edit, delete, or QB
    // reconcile can't race between a guard and the destructive delete below.
    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      const rows = await tx
        .select()
        .from(giftsAndPayments)
        .where(inArray(giftsAndPayments.id, allIds))
        .for("update");
      const byId = new Map(rows.map((r) => [r.id, r]));
      const primaryRow = byId.get(primaryId);
      if (!primaryRow) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "validation_error",
            message: "primary gift not found",
          },
        };
      }
      const missing = loserIds.filter((id) => !byId.has(id));
      if (missing.length) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "validation_error",
            message: `gift(s) not found: ${missing.join(", ")}`,
          },
        };
      }

      // Reject any already-archived participant. Losers are now ARCHIVED (not
      // hard-deleted), so without this guard a replayed request (double-click /
      // retry) would re-sum the still-present loser amounts onto the survivor,
      // and an archived coarse QB-derived gift (which Stripe reconciliation
      // archives precisely so its money never re-enters totals) could be
      // resurrected into a live survivor. Keeps the merge idempotent.
      const archived = allIds.filter((id) => byId.get(id)?.archivedAt != null);
      if (archived.length) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "archived_gift",
            message: `gift(s) already archived, cannot merge: ${archived.join(", ")}`,
          },
        };
      }

      for (const row of rows) {
        const freeze = await resolveGiftFreeze(row.dateReceived);
        if (freeze.frozen) {
          return {
            ok: false,
            status: 409,
            json: freezeErrorBody(freeze),
          };
        }
      }

      if (deduplicate) {
        if (new Set(rows.map(donorKeyOf)).size > 1) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "duplicate_donor_mismatch",
              message: "Exact duplicate gifts must have the same donor.",
            },
          };
        }
        const amounts = new Set(
          rows.map((row) => Number(row.amount ?? 0).toFixed(2)),
        );
        if (amounts.size > 1) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "duplicate_amount_mismatch",
              message: "Exact duplicate gifts must have the same amount.",
            },
          };
        }
        const linkedPledges = new Set(
          rows
            .map((row) => row.opportunityId)
            .filter((id): id is string => id != null),
        );
        if (linkedPledges.size > 1) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "duplicate_pledge_conflict",
              message:
                "These gifts are linked to different pledges. Resolve those links before deduplicating.",
            },
          };
        }
        const countedUnits = await tx
          .select({ id: paymentUnits.id })
          .from(paymentUnits)
          .where(inArray(paymentUnits.giftId, allIds))
          .for("update");
        if (countedUnits.length > 1) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "duplicate_payment_evidence_conflict",
              message:
                "More than one received-payment record is linked to these gifts. Confirm which payment evidence is duplicate before deduplicating the CRM gifts.",
            },
          };
        }
      }

      // Donor XOR. When the selected gifts disagree on donor the caller MUST
      // resolve it explicitly — guessing is out of scope and a data-integrity
      // risk. Otherwise default to the survivor's own (locked) donor.
      const bodyDonorProvided =
        !deduplicate &&
        (body.organizationId != null ||
          body.individualGiverPersonId != null ||
          body.householdId != null);
      if (!bodyDonorProvided && new Set(rows.map(donorKeyOf)).size > 1) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "donor_resolution_required",
            message:
              "The selected gifts have different donors. Choose which donor the merged gift should use.",
          },
        };
      }
      const donor = bodyDonorProvided
        ? {
            organizationId: body.organizationId ?? null,
            individualGiverPersonId: body.individualGiverPersonId ?? null,
            householdId: body.householdId ?? null,
          }
        : {
            organizationId: primaryRow.organizationId,
            individualGiverPersonId: primaryRow.individualGiverPersonId,
            householdId: primaryRow.householdId,
          };
      const issues = validateGiftInvariants(donor);
      if (issues.length) return { ok: false, invariant: issues };

      // Absorb every loser's reconciled payment evidence — the QuickBooks
      // staged pointers, the Stripe/Donorbox pointers, the cash-application
      // ledger, and corroborating evidence links — onto the survivor. This runs
      // BEFORE any other write so a genuinely unrepresentable link shape (a
      // staged-payment split, or two+ Stripe/Donorbox charges landing on one
      // gift) 409s with a clean, no-op rollback instead of a half-applied merge.
      const absorb = await absorbGiftEvidenceIntoSurvivor(
        tx,
        primaryId,
        loserIds,
      );
      if (absorb.collision) {
        const detail =
          absorb.collision.kind === "split_link"
            ? "a staged-payment split"
            : absorb.collision.kind === "stripe_charge"
              ? "two or more Stripe charges"
              : "two or more Donorbox donations";
        return {
          ok: false,
          status: 409,
          json: {
            error: "reconciled_evidence_conflict",
            conflict: absorb.collision.kind,
            message: `One of the duplicate gifts is linked to reconciled payment evidence that can't be combined automatically (${detail}). Resolve that link before merging.`,
          },
        };
      }

      // Sum amounts for legacy combine mode. Dedup keeps the primary amount.
      const sum = rows.reduce((acc, r) => acc + Number(r.amount ?? 0), 0);
      const summedAmount = sum.toFixed(2);

      // Any pledge whose paid total changes — survivor's + every loser's pledge.
      const pledges = new Set<string>();
      for (const r of rows) if (r.opportunityId) pledges.add(r.opportunityId);

      if (!deduplicate) {
        // Distinct payment events combine their scope on the surviving header.
        await tx
          .update(giftAllocations)
          .set({ giftId: primaryId, updatedAt: new Date() })
          .where(inArray(giftAllocations.giftId, loserIds));
      }

      const inheritedPledgeId =
        primaryRow.opportunityId ??
        rows.find((row) => row.opportunityId != null)?.opportunityId ??
        null;

      // Survivor absorbs the summed amount and the resolved donor.
      await tx
        .update(giftsAndPayments)
        .set({
          amount: deduplicate ? primaryRow.amount : summedAmount,
          organizationId: donor.organizationId,
          individualGiverPersonId: donor.individualGiverPersonId,
          householdId: donor.householdId,
          opportunityId: deduplicate
            ? inheritedPledgeId
            : primaryRow.opportunityId,
          updatedAt: new Date(),
        })
        .where(eq(giftsAndPayments.id, primaryId));

      await repointFundraisingReferences(tx, "gift", primaryId, loserIds);

      // Archive the losers (soft-delete — the app-wide default) instead of
      // hard-deleting: their reconciled payment evidence now lives on the
      // survivor and the archived tombstones preserve the merge lineage.
      await tx
        .update(giftsAndPayments)
        .set({ archivedAt: new Date(), updatedAt: new Date() })
        .where(inArray(giftsAndPayments.id, loserIds));

      if (actor) {
        await tx.insert(bulkOperations).values({
          id: newId(),
          actorUserId: actor.id,
          entity: deduplicate
            ? "gifts-and-payments/deduplicate"
            : "gifts-and-payments/merge",
          fields: [
            "amount",
            "organizationId",
            "individualGiverPersonId",
            "householdId",
            ...(deduplicate ? ["opportunityId"] : []),
          ],
          targetIds: allIds,
          succeededIds: allIds,
          failedIds: [],
        });
      }

      return {
        ok: true,
        pledges: [...pledges],
        donorOrgId: donor.organizationId,
      };
    });

    if (!outcome.ok) {
      if ("invariant" in outcome)
        return respondInvariantFailure(res, outcome.invariant);
      res.status(outcome.status).json(outcome.json);
      return;
    }

    await applyDerivedOppFieldsMany(...outcome.pledges);
    if (outcome.donorOrgId)
      enqueueDonorSignal({ organizationId: outcome.donorOrgId });
    res.json({ primaryId, mergedIds: loserIds });
  }),
);

/**
 * Attach several gifts to a pledge as its payments. With `pledgeId` the gifts
 * are attached to that existing pledge; without it a NEW fully-paid pledge is
 * created (donor XOR required — defaults to the first gift's donor) whose
 * awarded amount is the SUM of the gifts. The gifts are NOT deleted; each keeps
 * its own donor and gets `opportunityId` set. Derived pledge fields
 * (status/stage/paid totals) are recomputed afterward — status is never written
 * directly.
 */
router.post(
  "/gifts-and-payments/merge-into-pledge",
  asyncHandler(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = parseOrBadRequest(MergeGiftsIntoPledgeBody, req.body, res);
    if (!body) return;

    // De-dupe gift ids.
    const seen = new Set<string>();
    const giftIds: string[] = [];
    for (const id of body.giftIds) {
      if (!seen.has(id)) {
        seen.add(id);
        giftIds.push(id);
      }
    }
    if (giftIds.length === 0) {
      res.status(400).json({
        error: "validation_error",
        message: "giftIds must not be empty",
      });
      return;
    }

    const actor = getAppUser(req);

    type Outcome =
      | { ok: true; pledgeId: string; created: boolean; pledges: string[] }
      | { ok: false; status: number; json: Record<string, unknown> }
      | { ok: false; invariant: InvariantIssue[] };

    // Read + lock the gifts (and the target pledge, if any) inside the tx so
    // the sum, donor default, and existence checks reflect the committed state
    // and can't race a concurrent edit or pledge deletion.
    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      const gifts = await tx
        .select()
        .from(giftsAndPayments)
        .where(inArray(giftsAndPayments.id, giftIds))
        .for("update");
      const foundIds = new Set(gifts.map((g) => g.id));
      const missing = giftIds.filter((id) => !foundIds.has(id));
      if (missing.length) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "validation_error",
            message: `gift(s) not found: ${missing.join(", ")}`,
          },
        };
      }

      const sum = gifts.reduce((acc, g) => acc + Number(g.amount ?? 0), 0);
      const summedAmount = sum.toFixed(2);

      // Pledges whose paid total changes — the target plus any pledge the gifts
      // were previously attached to.
      const pledges = new Set<string>();
      for (const g of gifts) if (g.opportunityId) pledges.add(g.opportunityId);

      // A gift that already pays a DIFFERENT pledge must be surfaced, not
      // silently re-pointed (the pledge payment link is RESTRICT and moving it
      // would quietly alter another pledge's paid total). Gifts already on the
      // requested target pledge are an idempotent no-op re-attach and allowed;
      // for a NEW pledge (no body.pledgeId) any existing link conflicts.
      const alreadyLinked = gifts.filter(
        (g) => g.opportunityId != null && g.opportunityId !== body.pledgeId,
      );
      if (alreadyLinked.length) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "gift_already_on_pledge",
            message: `${alreadyLinked.length} selected gift(s) already pay a different pledge. Detach them from that pledge before merging.`,
          },
        };
      }

      let pledgeId: string;
      let created: boolean;

      if (body.pledgeId) {
        // Lock the target pledge so it can't be deleted mid-merge, and read its
        // donor so we can confirm every gift belongs to it.
        const pledge = await tx
          .select({
            id: opportunitiesAndPledges.id,
            organizationId: opportunitiesAndPledges.organizationId,
            individualGiverPersonId:
              opportunitiesAndPledges.individualGiverPersonId,
            householdId: opportunitiesAndPledges.householdId,
            commitmentPath: opportunitiesAndPledges.commitmentPath,
            pledgeCommittedAt: opportunitiesAndPledges.pledgeCommittedAt,
            writtenPledge: opportunitiesAndPledges.writtenPledge,
            archivedAt: opportunitiesAndPledges.archivedAt,
            lossType: opportunitiesAndPledges.lossType,
          })
          .from(opportunitiesAndPledges)
          .where(eq(opportunitiesAndPledges.id, body.pledgeId))
          .for("update")
          .then((r) => r[0]);
        if (!pledge) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "pledge_not_found",
              message: "Target pledge not found.",
            },
          };
        }
        const finalizedPledge =
          pledge.pledgeCommittedAt != null ||
          (pledge.commitmentPath == null && pledge.writtenPledge === true);
        if (!finalizedPledge) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "not_finalized_pledge",
              message:
                "Finalize this written or verbal pledge before attaching payments to it.",
            },
          };
        }
        if (pledge.archivedAt != null || pledge.lossType != null) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "pledge_not_active",
              message:
                "Restore or reopen this pledge before attaching payments to it.",
            },
          };
        }
        // Every selected gift must belong to the pledge's donor — otherwise a
        // payment would be filed under the wrong donor. Existing-pledge attach
        // has no donor picker, so a mismatch is rejected (create a new pledge to
        // resolve mixed donors instead).
        const pledgeDonor = donorKeyOf(pledge);
        const mismatched = gifts.filter((g) => donorKeyOf(g) !== pledgeDonor);
        if (mismatched.length) {
          return {
            ok: false,
            status: 409,
            json: {
              error: "donor_mismatch",
              message:
                "The selected gift(s) don't all belong to this pledge's donor. Attach gifts from the same donor, or create a new pledge instead.",
            },
          };
        }
        pledgeId = pledge.id;
        created = false;
      } else {
        // New pledge — donor XOR. When the selected gifts disagree on donor the
        // caller MUST resolve it explicitly; otherwise default to the first
        // (locked) gift's donor.
        const bodyDonorProvided =
          body.organizationId != null ||
          body.individualGiverPersonId != null ||
          body.householdId != null;
        if (!bodyDonorProvided && new Set(gifts.map(donorKeyOf)).size > 1) {
          return {
            ok: false,
            status: 400,
            json: {
              error: "donor_resolution_required",
              message:
                "The selected gifts have different donors. Choose which donor the new pledge should use.",
            },
          };
        }
        const g0 = gifts[0];
        const donor = bodyDonorProvided
          ? {
              organizationId: body.organizationId ?? null,
              individualGiverPersonId: body.individualGiverPersonId ?? null,
              householdId: body.householdId ?? null,
            }
          : {
              organizationId: g0.organizationId,
              individualGiverPersonId: g0.individualGiverPersonId,
              householdId: g0.householdId,
            };
        const issues = validateOppInvariants(donor);
        if (issues.length) return { ok: false, invariant: issues };
        pledgeId = newId();
        created = true;

        const commitmentDate =
          gifts
            .map((g) => g.dateReceived)
            .filter((date): date is string => date != null)
            .sort()[0] ?? todayInChicago();
        await tx.insert(opportunitiesAndPledges).values({
          id: pledgeId,
          name: body.name ?? null,
          organizationId: donor.organizationId,
          individualGiverPersonId: donor.individualGiverPersonId,
          householdId: donor.householdId,
          awardedAmount: summedAmount,
          stage: "verbal_confirmation",
          commitmentPath: "verbal_pledge",
          verbalCommitmentAt: commitmentDate,
          pledgeCommittedAt: commitmentDate,
          writtenPledge: true,
          // This correction reconstructs a historical pledge from received
          // gifts. Without a pledge document, it is explicitly a verbal pledge.
          loanOrGrant: gifts.some((g) => g.loanOrGrant === "loan")
            ? "loan"
            : "grant",
        });
        // Minimal allocation so the pledge satisfies the "at least one
        // allocation" expectation; carries the full summed amount.
        await tx.insert(pledgeAllocations).values({
          id: newId(),
          pledgeOrOpportunityId: pledgeId,
          subAmount: summedAmount,
          status: "committed",
        });
        for (const gift of gifts) {
          if (Number(gift.amount ?? 0) <= 0) continue;
          await tx.insert(pledgeExpectedPayments).values({
            id: newId(),
            pledgeOrOpportunityId: pledgeId,
            expectedDate: gift.dateReceived ?? commitmentDate,
            amount: gift.amount,
          });
        }
      }
      pledges.add(pledgeId);

      await tx
        .update(giftsAndPayments)
        .set({ opportunityId: pledgeId, updatedAt: new Date() })
        .where(inArray(giftsAndPayments.id, giftIds));

      if (actor) {
        await tx.insert(bulkOperations).values({
          id: newId(),
          actorUserId: actor.id,
          entity: "gifts-and-payments/merge-into-pledge",
          fields: ["opportunityId"],
          targetIds: giftIds,
          succeededIds: giftIds,
          failedIds: [],
        });
      }

      return { ok: true, pledgeId, created, pledges: [...pledges] };
    });

    if (!outcome.ok) {
      if ("invariant" in outcome)
        return respondInvariantFailure(res, outcome.invariant);
      res.status(outcome.status).json(outcome.json);
      return;
    }

    await applyDerivedOppFieldsMany(...outcome.pledges);
    res.json({ pledgeId: outcome.pledgeId, giftIds, created: outcome.created });
  }),
);

/**
 * Split ONE multi-allocation gift into a pledge plus one payment-gift per
 * allocation. Motivating case: a single recorded gift that actually arrived as
 * several separate payments (e.g. a $100k commitment paid as two QBO payments,
 * each booked to a different allocation). Non-destructive: the original gift is
 * KEPT and becomes the payment for its FIRST allocation; a new gift is minted
 * for every remaining allocation and that allocation is re-pointed onto its new
 * gift. A pledge (awarded = gift amount, donor = gift donor, written_pledge = true)
 * is created and every payment-gift links to it via opportunityId. Derived
 * pledge fields are recomputed afterward — status is never written directly.
 *
 * Guards (all checked inside one tx; nothing changes unless every check passes):
 *   - gift exists and is not archived
 *   - gift has >= 2 allocations, each with a positive sub-amount
 *   - the sub-amounts sum to the gift amount to the cent (the money trail must
 *     be preserved exactly)
 *   - the gift does not already pay a pledge (409)
 *   - the gift is not linked to a QuickBooks staged payment (409) — splitting
 *     changes its amount and would falsify an approved reconciliation; the new
 *     payment-gifts intentionally carry no QB links
 */
router.post(
  "/gifts-and-payments/:id/split-into-pledge",
  asyncHandler(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = paramId(req);
    const body = parseOrBadRequest(
      SplitGiftIntoPledgeBody,
      req.body ?? {},
      res,
    );
    if (!body) return;

    const actor = getAppUser(req);

    type Outcome =
      | {
          ok: true;
          pledgeId: string;
          giftIds: string[];
          donorOrgId: string | null;
        }
      | { ok: false; status: number; json: Record<string, unknown> }
      | { ok: false; invariant: InvariantIssue[] };

    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      // Lock the gift so its amount + allocation set can't race a concurrent edit.
      const [gift] = await tx
        .select()
        .from(giftsAndPayments)
        .where(eq(giftsAndPayments.id, id))
        .for("update");
      if (!gift) {
        return {
          ok: false,
          status: 404,
          json: { error: "not_found", message: "Gift not found." },
        };
      }
      if (gift.archivedAt != null) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "gift_archived",
            message: "Restore this gift before splitting it.",
          },
        };
      }
      if (gift.opportunityId != null) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "gift_already_on_pledge",
            message:
              "This gift already pays a pledge. Detach it before splitting.",
          },
        };
      }

      // A gift wired into a QuickBooks staged payment must be unlinked first —
      // splitting changes its amount and would falsify an approved
      // reconciliation. New payment-gifts intentionally carry no QB links.
      // The counted unit→gift tie unifies direct + split + group links, so
      // one existence check covers every link shape (the legacy staged
      // gift-link columns are @deprecated and no longer written).
      const qbLedgerLink = await tx
        .select({ id: paymentUnits.id })
        .from(paymentUnits)
        .where(
          and(
            eq(paymentUnits.giftId, id),
            isNotNull(paymentUnits.sourceStagedPaymentId),
          ),
        )
        .limit(1);
      if (qbLedgerLink.length) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "quickbooks_linked",
            message:
              "This gift is linked to a QuickBooks staged payment. Resolve that link before splitting.",
          },
        };
      }

      // Money-trail line items, ordered deterministically: the first stays on
      // the original gift, the rest each spawn a new payment-gift. Lock the
      // allocation rows too (not just the parent gift) so a concurrent edit to
      // an allocation's sub-amount can't slip between this sum check and the
      // re-point below and leave a gift header out of step with its allocation.
      const allocs = await tx
        .select()
        .from(giftAllocations)
        .where(eq(giftAllocations.giftId, id))
        .orderBy(asc(giftAllocations.id))
        .for("update");
      if (allocs.length < 2) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "not_enough_allocations",
            message:
              "A gift needs at least two allocations to split into a pledge.",
          },
        };
      }

      // Cents-based arithmetic so float drift never breaks the reconciliation.
      const toCents = (v: string | null): number =>
        Math.round(Number(v ?? 0) * 100);
      const giftCents = toCents(gift.amount);
      let allocCents = 0;
      for (const a of allocs) {
        const c = toCents(a.subAmount);
        if (c <= 0) {
          return {
            ok: false,
            status: 400,
            json: {
              error: "nonpositive_allocation",
              message: "Every allocation must have a positive amount to split.",
            },
          };
        }
        allocCents += c;
      }
      if (allocCents !== giftCents) {
        return {
          ok: false,
          status: 400,
          json: {
            error: "allocation_sum_mismatch",
            message:
              "The allocation amounts must add up to the gift amount before it can be split. Fix the allocations first.",
          },
        };
      }

      // Donor (XOR) carried by the gift — reused for the pledge and every
      // payment-gift. Belt-and-suspenders validate before writing anything.
      const donor = {
        organizationId: gift.organizationId,
        individualGiverPersonId: gift.individualGiverPersonId,
        householdId: gift.householdId,
      };
      const oppIssues = validateOppInvariants(donor);
      if (oppIssues.length) return { ok: false, invariant: oppIssues };

      // 1. Reconstruct a finalized verbal pledge from the received gift.
      const pledgeId = newId();
      const commitmentDate = gift.dateReceived ?? todayInChicago();
      await tx.insert(opportunitiesAndPledges).values({
        id: pledgeId,
        name: body.name ?? gift.name ?? null,
        organizationId: donor.organizationId,
        individualGiverPersonId: donor.individualGiverPersonId,
        householdId: donor.householdId,
        awardedAmount: gift.amount,
        stage: "verbal_confirmation",
        commitmentPath: "verbal_pledge",
        verbalCommitmentAt: commitmentDate,
        pledgeCommittedAt: commitmentDate,
        writtenPledge: true,
        // Inherit loan-vs-grant from the source gift so a loan-fund gift
        // doesn't create a grant pledge.
        loanOrGrant: gift.loanOrGrant,
      });

      // 2. Mirror each gift allocation onto a pledge allocation. The gifts are
      // immediately canonical; the pledge allocations are recorded as committed
      // (the pledge derives cash_in from the payment-gifts, so a fully-paid split
      // never re-enters open-pipeline analytics; the superseded_by_gift status
      // is retired — Task #665). pledge_allocations collapse the two gift-level
      // restriction booleans into one and have no school column (directToSchool
      // stands in for it).
      for (const a of allocs) {
        await tx.insert(pledgeAllocations).values({
          id: newId(),
          pledgeOrOpportunityId: pledgeId,
          subAmount: a.subAmount,
          grantYear: a.grantYear,
          entityId: a.entityId,
          intendedUsage: a.intendedUsage,
          fundableProjectId: a.fundableProjectId,
          regionIds: a.regionIds,
          directToSchool: a.schoolRecipientId != null,
          // Carry the 3-axis restriction coding across the gift→pledge split so
          // the pledge allocation keeps the same restriction picture (Task #449).
          regionalRestrictionType: a.regionalRestrictionType,
          otherRestrictionType: a.otherRestrictionType,
          timeRestrictionType: a.timeRestrictionType,
          // Carry the direct/indirect reimbursement tag onto the pledge allocation
          // so the goal-analytics exclusion survives a gift→pledge split.
          reimbursementType: a.reimbursementType,
          status: "committed",
        });
      }

      for (const allocation of allocs) {
        await tx.insert(pledgeExpectedPayments).values({
          id: newId(),
          pledgeOrOpportunityId: pledgeId,
          expectedDate: gift.dateReceived ?? commitmentDate,
          amount: allocation.subAmount,
        });
      }

      // 3. Transform-in-place. The original gift becomes the payment for the
      // FIRST allocation; mint a new gift for each remaining allocation and
      // re-point that allocation onto it. The grant year follows the allocation;
      // off-books is now derived from the allocation entity, which is re-pointed
      // onto the new gift below, so it carries over automatically (no header flag
      // to copy). Thank-you / QB / Airtable / archive metadata stays only on the
      // original.
      const [first, ...rest] = allocs;
      const giftIds: string[] = [gift.id];

      await tx
        .update(giftsAndPayments)
        .set({
          amount: first.subAmount,
          opportunityId: pledgeId,
          updatedAt: new Date(),
        })
        .where(eq(giftsAndPayments.id, gift.id));

      for (const a of rest) {
        const newGiftId = newId();
        await tx.insert(giftsAndPayments).values({
          id: newGiftId,
          name: gift.name,
          details: gift.details,
          dateReceived: gift.dateReceived,
          paymentMethod: gift.paymentMethod,
          amount: a.subAmount,
          organizationId: gift.organizationId,
          individualGiverPersonId: gift.individualGiverPersonId,
          householdId: gift.householdId,
          // Carry the authoritative loan_or_grant flag onto every split row so
          // it isn't silently reset to the column default.
          loanOrGrant: gift.loanOrGrant,
          opportunityId: pledgeId,
          advisorPersonId: gift.advisorPersonId,
          primaryContactPersonId: gift.primaryContactPersonId,
          paymentIntermediaryId: gift.paymentIntermediaryId,
          ownerUserId: gift.ownerUserId,
          tags: gift.tags,
        });
        // Re-point the allocation (a money-trail row — keep its id) onto the new
        // gift. Never touch display_usage (trigger-maintained).
        await tx
          .update(giftAllocations)
          .set({ giftId: newGiftId, updatedAt: new Date() })
          .where(eq(giftAllocations.id, a.id));
        giftIds.push(newGiftId);
      }

      if (actor) {
        await tx.insert(bulkOperations).values({
          id: newId(),
          actorUserId: actor.id,
          entity: "gifts-and-payments/split-into-pledge",
          fields: ["amount", "opportunityId"],
          targetIds: [gift.id],
          succeededIds: giftIds,
          failedIds: [],
        });
      }

      return { ok: true, pledgeId, giftIds, donorOrgId: donor.organizationId };
    });

    if (!outcome.ok) {
      if ("invariant" in outcome)
        return respondInvariantFailure(res, outcome.invariant);
      res.status(outcome.status).json(outcome.json);
      return;
    }

    await applyDerivedOppFieldsMany(outcome.pledgeId);
    if (outcome.donorOrgId)
      enqueueDonorSignal({ organizationId: outcome.donorOrgId });
    res.json({
      pledgeId: outcome.pledgeId,
      giftIds: outcome.giftIds,
      created: true,
    });
  }),
);

// ──────────────────────────────────────────────────────────────────
// Revert a recorded gift back into a pipeline opportunity (or a pledge)
// ──────────────────────────────────────────────────────────────────
// Treats the gift as money that did NOT actually land. Unlike split-into-pledge
// (which keeps the gift as a payment), this mints a fresh opportunity from the
// gift, mirrors its allocations onto pledge_allocations, and ARCHIVES the gift
// (non-destructive). asPledge=true → a finalized VERBAL pledge; false → an open
// opportunity back in the pipeline. Derived opp fields recomputed afterward.
router.post(
  "/gifts-and-payments/:id/revert-to-opportunity",
  asyncHandler(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = paramId(req);
    const body = parseOrBadRequest(
      RevertGiftToOpportunityBody,
      req.body ?? {},
      res,
    );
    if (!body) return;
    const asPledge = body.asPledge ?? false;

    const actor = getAppUser(req);

    type Outcome =
      | { ok: true; opportunityId: string; donorOrgId: string | null }
      | { ok: false; status: number; json: Record<string, unknown> }
      | { ok: false; invariant: InvariantIssue[] };

    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      // Lock the gift so its allocation set can't race a concurrent edit.
      const [gift] = await tx
        .select()
        .from(giftsAndPayments)
        .where(eq(giftsAndPayments.id, id))
        .for("update");
      if (!gift) {
        return {
          ok: false,
          status: 404,
          json: { error: "not_found", message: "Gift not found." },
        };
      }
      if (gift.archivedAt != null) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "gift_archived",
            message: "Restore this gift before reverting it.",
          },
        };
      }
      if (gift.opportunityId != null) {
        return {
          ok: false,
          status: 409,
          json: {
            error: "gift_already_on_pledge",
            message:
              "This gift already pays a pledge. Detach it before reverting.",
          },
        };
      }

      // A gift with ANY counted payment unit must be unlinked first —
      // reverting archives the gift, and a live counted tie (QuickBooks,
      // Stripe, or Donorbox evidence alike) pointing at an archived gift would
      // orphan booked money and falsify reconciliation. The counted unit→gift
      // tie unifies direct + split + group links, so one existence check
      // covers every link shape (the legacy staged gift-link columns are
      // @deprecated and no longer written).
      const countedLinks = await tx
        .select({
          evidenceSource: sql<string>`CASE
            WHEN ${paymentUnits.stripeChargeId} IS NOT NULL THEN 'stripe'
            WHEN ${paymentUnits.sourceStagedPaymentId} IS NOT NULL THEN 'quickbooks'
            ELSE 'donorbox'
          END`,
        })
        .from(paymentUnits)
        .where(eq(paymentUnits.giftId, id));
      if (countedLinks.length) {
        const sources = [
          ...new Set(countedLinks.map((l) => l.evidenceSource)),
        ].sort();
        return {
          ok: false,
          status: 409,
          json: {
            error: "payment_linked",
            evidenceSources: sources,
            message: `This gift has a counted payment link (${sources.join(", ")}). Resolve that link before reverting.`,
          },
        };
      }

      // Lock the allocation rows too so a concurrent edit can't slip between the
      // read and the mirror+archive below.
      const allocs = await tx
        .select()
        .from(giftAllocations)
        .where(eq(giftAllocations.giftId, id))
        .orderBy(asc(giftAllocations.id))
        .for("update");

      // Donor (XOR) carried by the gift — reused for the new opportunity.
      const donor = {
        organizationId: gift.organizationId,
        individualGiverPersonId: gift.individualGiverPersonId,
        householdId: gift.householdId,
      };
      const oppIssues = validateOppInvariants(donor);
      if (oppIssues.length) return { ok: false, invariant: oppIssues };

      // 1. Mint the opportunity. When the correction explicitly asks for a
      // pledge, reconstruct a finalized verbal pledge and its expected payment;
      // a written pledge cannot be asserted without a document.
      const opportunityId = newId();
      const commitmentDate = gift.dateReceived ?? todayInChicago();
      await tx.insert(opportunitiesAndPledges).values({
        id: opportunityId,
        name: body.name ?? gift.name ?? null,
        organizationId: donor.organizationId,
        individualGiverPersonId: donor.individualGiverPersonId,
        householdId: donor.householdId,
        awardedAmount: gift.amount,
        stage: asPledge ? "verbal_confirmation" : "in_conversation",
        ...(asPledge
          ? {
              commitmentPath: "verbal_pledge" as const,
              verbalCommitmentAt: commitmentDate,
              pledgeCommittedAt: commitmentDate,
              writtenPledge: true,
            }
          : {}),
        // Inherit loan-vs-grant from the source gift.
        loanOrGrant: gift.loanOrGrant,
      });

      // 2. Mirror each gift allocation onto a pledge allocation. The gift is
      // archived (money did not land), so these are genuine active commitments
      // (status left at default, like a normally-created pledge). pledge_allocations
      // collapse the gift's school column into directToSchool.
      for (const a of allocs) {
        await tx.insert(pledgeAllocations).values({
          id: newId(),
          pledgeOrOpportunityId: opportunityId,
          subAmount: a.subAmount,
          grantYear: a.grantYear,
          entityId: a.entityId,
          intendedUsage: a.intendedUsage,
          fundableProjectId: a.fundableProjectId,
          regionIds: a.regionIds,
          directToSchool: a.schoolRecipientId != null,
          regionalRestrictionType: a.regionalRestrictionType,
          otherRestrictionType: a.otherRestrictionType,
          timeRestrictionType: a.timeRestrictionType,
          reimbursementType: a.reimbursementType,
        });
      }

      if (asPledge && Number(gift.amount ?? 0) > 0) {
        await tx.insert(pledgeExpectedPayments).values({
          id: newId(),
          pledgeOrOpportunityId: opportunityId,
          expectedDate: gift.dateReceived ?? commitmentDate,
          amount: gift.amount,
        });
      }

      // 3. Archive the source gift (non-destructive — the gift and its
      // allocations are retained, soft-deleted).
      await tx
        .update(giftsAndPayments)
        .set({ archivedAt: new Date(), updatedAt: new Date() })
        .where(eq(giftsAndPayments.id, id));

      if (actor) {
        await tx.insert(bulkOperations).values({
          id: newId(),
          actorUserId: actor.id,
          entity: "gifts-and-payments/revert-to-opportunity",
          fields: ["archivedAt"],
          targetIds: [id],
          succeededIds: [id],
          failedIds: [],
        });
      }

      return { ok: true, opportunityId, donorOrgId: donor.organizationId };
    });

    if (!outcome.ok) {
      if ("invariant" in outcome)
        return respondInvariantFailure(res, outcome.invariant);
      res.status(outcome.status).json(outcome.json);
      return;
    }

    // Recompute the new opportunity's derived status/stage (never written by hand).
    await applyDerivedOppFieldsMany(outcome.opportunityId);
    if (outcome.donorOrgId)
      enqueueDonorSignal({ organizationId: outcome.donorOrgId });
    res.json({ opportunityId: outcome.opportunityId, asPledge });
  }),
);

// ──────────────────────────────────────────────────────────────────
// Thank-you email linking
// ──────────────────────────────────────────────────────────────────

/**
 * Document mime check duplicated here from emailIntelligence.ts to
 * keep the routes module decoupled from the intel pipeline. Kept in
 * sync intentionally — both serve the same heuristic.
 */
function isDocumentMime(mime: string | null): boolean {
  if (!mime) return false;
  const m = mime.toLowerCase();
  if (m === "application/pdf") return true;
  if (m === "application/rtf" || m === "text/rtf") return true;
  if (m === "application/msword") return true;
  if (m === "application/vnd.ms-excel") return true;
  if (m === "application/vnd.ms-powerpoint") return true;
  if (m.startsWith("application/vnd.openxmlformats-officedocument"))
    return true;
  if (m.startsWith("application/vnd.oasis.opendocument")) return true;
  return false;
}

router.get(
  "/gifts-and-payments/:id/candidate-thank-you-emails",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) return res.status(401).json({ error: "unauthorized" });
    const id = paramId(req);
    const gift = await db
      .select({
        id: giftsAndPayments.id,
        organizationId: giftsAndPayments.organizationId,
        dateReceived: giftsAndPayments.dateReceived,
      })
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!gift) return notFound(res, "gift");

    // Only organization-attached gifts have an obvious "thank the organization"
    // contact set. Household/individual gifts can use the manual link
    // path against the user's own search; we don't enumerate
    // candidates for them.
    if (!gift.organizationId || !gift.dateReceived) {
      return res.json({ data: [] });
    }

    // 90-day window centered loosely on dateReceived — the auto-suggest
    // heuristic uses 30 days, but the picker is wider so the reviewer
    // can grab a delayed send-out if needed.
    const giftDate = new Date(`${gift.dateReceived}T00:00:00Z`);
    const winStart = new Date(giftDate.getTime() - 90 * 24 * 60 * 60 * 1000);
    const winEnd = new Date(giftDate.getTime() + 90 * 24 * 60 * 60 * 1000);

    // Resolve organization contacts: any email row of a person currently in a
    // people_entity_role for this organization.
    const contactRows = await db
      .selectDistinct({ email: sql<string>`lower(${emails.email})` })
      .from(emails)
      .innerJoin(
        peopleEntityRoles,
        and(
          eq(peopleEntityRoles.personId, emails.personId),
          eq(peopleEntityRoles.current, "current"),
          eq(peopleEntityRoles.organizationId, gift.organizationId!),
        ),
      );
    const contactEmails = contactRows.map((r) => r.email).filter(Boolean);
    if (contactEmails.length === 0) return res.json({ data: [] });

    // Pull recent outbound mail from this mailbox to any of those
    // contacts. We over-fetch and filter in JS because Postgres array
    // overlap on toEmails would skip case-insensitive matching.
    const rows = await db
      .select({
        id: emailMessages.id,
        gmailMessageId: emailMessages.gmailMessageId,
        subject: emailMessages.subject,
        fromEmail: emailMessages.fromEmail,
        toEmails: emailMessages.toEmails,
        sentAt: emailMessages.sentAt,
        snippet: emailMessages.snippet,
      })
      .from(emailMessages)
      .where(
        and(
          eq(emailMessages.mailboxUserId, user.id),
          eq(emailMessages.direction, "sent"),
          nonDraftEmailSql(),
          gte(emailMessages.sentAt, winStart),
          lte(emailMessages.sentAt, winEnd),
        ),
      )
      .orderBy(desc(emailMessages.sentAt))
      .limit(200);

    const contactSet = new Set(contactEmails);
    const matching = rows.filter((r) =>
      (r.toEmails ?? []).some((t) => t && contactSet.has(t.toLowerCase())),
    );
    if (matching.length === 0) return res.json({ data: [] });

    // Annotate each with its document-attachment count in one query.
    const msgIds = matching.map((m) => m.id);
    const atts = await db
      .select({
        emailMessageId: emailAttachments.emailMessageId,
        mimeType: emailAttachments.mimeType,
      })
      .from(emailAttachments)
      .where(inArray(emailAttachments.emailMessageId, msgIds));
    const docCountByMsg = new Map<string, number>();
    for (const a of atts) {
      if (isDocumentMime(a.mimeType)) {
        docCountByMsg.set(
          a.emailMessageId,
          (docCountByMsg.get(a.emailMessageId) ?? 0) + 1,
        );
      }
    }

    const data = matching.map((m) => {
      const docCount = docCountByMsg.get(m.id) ?? 0;
      const subjectMatch = !!m.subject && /\bthank/i.test(m.subject);
      const dateMatch = gift.dateReceived
        ? Math.abs(m.sentAt.getTime() - giftDate.getTime()) <=
          30 * 24 * 60 * 60 * 1000
        : false;
      return {
        emailMessageId: m.id,
        gmailMessageId: m.gmailMessageId,
        subject: m.subject,
        fromEmail: m.fromEmail,
        toEmails: m.toEmails,
        sentAt: m.sentAt.toISOString(),
        snippet: m.snippet,
        hasDocumentAttachment: docCount > 0,
        documentAttachmentCount: docCount,
        autoSuggested: docCount > 0 && subjectMatch && dateMatch,
      };
    });
    res.json({ data });
  }),
);

router.post(
  "/gifts-and-payments/:id/link-thank-you-email",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) return res.status(401).json({ error: "unauthorized" });
    const id = paramId(req);
    const body = (req.body ?? {}) as { emailMessageId?: unknown };
    if (typeof body.emailMessageId !== "string" || !body.emailMessageId) {
      return res.status(400).json({
        error: "validation_error",
        message: "emailMessageId is required.",
      });
    }
    const emailMessageId = body.emailMessageId;
    // Scope the message lookup to the caller's mailbox so a user can't
    // link an arbitrary message-id they happen to know.
    const msg = await db
      .select({ id: emailMessages.id, sentAt: emailMessages.sentAt })
      .from(emailMessages)
      .where(
        and(
          eq(emailMessages.id, emailMessageId),
          eq(emailMessages.mailboxUserId, user.id),
          nonDraftEmailSql(),
        ),
      )
      .then((r) => r[0]);
    if (!msg) return notFound(res, "email message");

    // Marking an email as the acknowledgement also captures a DURABLE copy of
    // its first document attachment onto the gift (thankYouLetter*), so the
    // acknowledgement file survives an eventual email purge. We only overwrite
    // the gift's letter when the linked email actually has a document
    // attachment — linking an attachment-less email leaves any existing
    // manually-uploaded letter untouched.
    const docAtt = await db
      .select({
        filename: emailAttachments.filename,
        mimeType: emailAttachments.mimeType,
        storageKey: emailAttachments.storageKey,
      })
      .from(emailAttachments)
      .where(eq(emailAttachments.emailMessageId, msg.id))
      .then((rows) => rows.find((a) => isDocumentMime(a.mimeType)) ?? null);

    let letterFields: {
      thankYouLetterUrl: string;
      thankYouLetterFilename: string | null;
      thankYouLetterUploadedAt: string;
    } | null = null;
    if (docAtt?.storageKey) {
      try {
        const objectPath = await new ObjectStorageService().copyObjectToUploads(
          docAtt.storageKey,
        );
        letterFields = {
          thankYouLetterUrl: `/api/storage${objectPath}`,
          thankYouLetterFilename: docAtt.filename ?? "acknowledgement",
          thankYouLetterUploadedAt: new Date().toISOString(),
        };
      } catch (err) {
        // A copy failure must not block linking the pointer — log and continue.
        req.log.error(
          { err, giftId: id, emailMessageId: msg.id },
          "Failed to copy thank-you attachment onto gift",
        );
      }
    }

    const [updated] = await db
      .update(giftsAndPayments)
      .set({
        thankYouSentAt: msg.sentAt.toISOString().slice(0, 10),
        thankYouEmailMessageId: msg.id,
        ...(letterFields ?? {}),
        updatedAt: new Date(),
      })
      .where(eq(giftsAndPayments.id, id))
      .returning();
    if (!updated) return notFound(res, "gift");
    const detail = await buildGiftDetail(id, getViewer(req));
    if (!detail) return notFound(res, "gift");
    return res.json(detail);
  }),
);

router.delete(
  "/gifts-and-payments/:id/link-thank-you-email",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const [updated] = await db
      .update(giftsAndPayments)
      .set({
        thankYouSentAt: null,
        thankYouEmailMessageId: null,
        updatedAt: new Date(),
      })
      .where(eq(giftsAndPayments.id, id))
      .returning({ id: giftsAndPayments.id });
    if (!updated) return notFound(res, "gift");
    res.status(204).end();
  }),
);

// ─── GET /gifts-and-payments/:id/stripe-chain ──────────────────────────────
// Read-only audit provenance for a gift: the Stripe charge it was minted from
// (or linked to) → the Stripe payout that charge settled in → the QuickBooks
// deposit lump that payout reconciles against. Returns a null leg for anything
// that doesn't apply (a non-Stripe gift, a charge not yet paid out, or a payout
// with no QB deposit candidate) so the UI can render the chain progressively.
router.get(
  "/gifts-and-payments/:id/stripe-chain",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const gift = await db
      .select({ id: giftsAndPayments.id })
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!gift) return notFound(res, "gift");

    // A gift has at most one counted Stripe ledger row (per-anchor UNIQUE), so
    // this resolves at most one charge. `created_the_gift` distinguishes a mint
    // ("created") from a link to an existing gift ("matched").
    const row = await db
      .select({
        chargeId: stripeStagedCharges.id,
        // Mint provenance from the ledger (pointer columns retired).
        chargeMintedThisGift: sql<boolean>`${stripeLedgerMintedGiftIdForCharge()} = ${id}`,
        chargeGross: stripeStagedCharges.grossAmount,
        chargeFee: stripeStagedCharges.feeAmount,
        chargeNet: stripeStagedCharges.netAmount,
        chargeDate: stripeStagedCharges.dateReceived,
        chargePayer: stripeStagedCharges.payerName,
        chargeCurrency: stripeStagedCharges.currency,
        payoutId: stripePayouts.id,
        payoutAmount: stripePayouts.amount,
        payoutArrival: stripePayouts.arrivalDate,
        payoutGross: stripePayouts.grossTotal,
        payoutFee: stripePayouts.feeTotal,
        payoutNet: stripePayouts.netTotal,
        payoutChargeCount: stripePayouts.chargeCount,
        depositId: stagedPayments.id,
        depositAmount: stagedPayments.amount,
        depositDate: stagedPayments.dateReceived,
        depositPayer: stagedPayments.payerName,
        // DERIVED deposit status (no stored column) — NULL when the LEFT JOIN
        // found no deposit row (the CASE would otherwise read all-NULL facts
        // as a real status).
        depositStatus: sql<
          string | null
        >`CASE WHEN ${stagedPayments.id} IS NULL THEN NULL ELSE ${stagedStatusSql} END`.as(
          "deposit_status",
        ),
      })
      .from(stripeStagedCharges)
      .leftJoin(
        stripePayouts,
        eq(stripePayouts.id, stripeStagedCharges.stripePayoutId),
      )
      // Payout↔deposit tie reads from the settled-payout pairing fact
      // (payout_qb_settlement source_link, 0168).
      .leftJoin(
        sourceLinks,
        and(
          eq(sourceLinks.linkType, "payout_qb_settlement"),
          eq(sourceLinks.stripePayoutId, stripePayouts.id),
        ),
      )
      .leftJoin(
        stagedPayments,
        eq(stagedPayments.id, sourceLinks.qbStagedPaymentId),
      )
      .where(sql`${stripeLedgerGiftIdForCharge()} = ${id}`)
      .orderBy(
        sql`CASE WHEN ${stripeLedgerMintedGiftIdForCharge()} = ${id} THEN 0 ELSE 1 END`,
      )
      .limit(1)
      .then((r) => r[0]);

    return res.json({
      giftId: id,
      charge: row?.chargeId
        ? {
            id: row.chargeId,
            linkage: row.chargeMintedThisGift === true ? "created" : "matched",
            grossAmount: row.chargeGross,
            feeAmount: row.chargeFee,
            netAmount: row.chargeNet,
            dateReceived: row.chargeDate,
            payerName: row.chargePayer,
            currency: row.chargeCurrency,
          }
        : null,
      payout: row?.payoutId
        ? {
            id: row.payoutId,
            amount: row.payoutAmount,
            arrivalDate: row.payoutArrival,
            grossTotal: row.payoutGross,
            feeTotal: row.payoutFee,
            netTotal: row.payoutNet,
            chargeCount: row.payoutChargeCount,
            // Settled iff a QB deposit row carries the pairing fact (the
            // proposed/conflict workflow states are retired).
            reconciliationStatus: row.depositId
              ? "confirmed_reconciled"
              : "unmatched",
          }
        : null,
      qbDeposit: row?.depositId
        ? {
            id: row.depositId,
            amount: row.depositAmount,
            dateReceived: row.depositDate,
            payerName: row.depositPayer,
            status: row.depositStatus,
          }
        : null,
    });
  }),
);

// ─── GET /gifts-and-payments/:id/audit-reconciliation ──────────────────────
// Per-gift audit view (INV-10): when the money arrived, the QuickBooks
// record(s) it appears in ("where"), who gave it, and its restrictions.
// Off-books gifts (exempt) are flagged `auditExcluded` and carry no QB
// expectation — they're outside the audit reconciliation by design.
router.get(
  "/gifts-and-payments/:id/audit-reconciliation",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const gift = await db
      .select({
        id: giftsAndPayments.id,
        name: giftsAndPayments.name,
        amount: giftsAndPayments.amount,
        dateReceived: giftsAndPayments.dateReceived,
        quickbooksTieStatus: deriveGiftQbTieLiveExpr(),
        // Off-books is derived ONLY from allocation entities (a gift is off-books
        // when every allocation sits on a no-payment entity) — no header flags.
        offBooks: giftIsOffBooksExpr(),
        organizationId: giftsAndPayments.organizationId,
        individualGiverPersonId: giftsAndPayments.individualGiverPersonId,
        householdId: giftsAndPayments.householdId,
      })
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!gift) return notFound(res, "gift");

    // Off-books gifts (exempt) are excluded from audit reconciliation by
    // design: they carry no QB expectation, so we return early with the
    // exclusion flag and no audit trail (no donor / QB records / restrictions).
    if (gift.offBooks) {
      return res.json({
        giftId: gift.id,
        name: gift.name,
        quickbooksTieStatus: gift.quickbooksTieStatus,
        reconciliationLanes: deriveGiftLanes(
          gift.quickbooksTieStatus as GiftQbTie,
        ),
        offBooks: true,
        auditExcluded: true,
        amount: gift.amount,
        dateReceived: gift.dateReceived,
        donor: null,
        quickbooksRecords: [],
        corroboratingRecords: [],
        stripeFeeRecords: [],
        restrictions: [],
      });
    }

    // WHO — resolve the single donor (Donor XOR) to a {kind,id,name}.
    let donor: { kind: string; id: string; name: string | null } | null = null;
    if (gift.organizationId) {
      const name = await db
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, gift.organizationId))
        .then((r) => r[0]?.name ?? null);
      donor = { kind: "organization", id: gift.organizationId, name };
    } else if (gift.individualGiverPersonId) {
      const name = await db
        .select({
          name: personDisplayNameSql(people),
        })
        .from(people)
        .where(eq(people.id, gift.individualGiverPersonId))
        .then((r) => r[0]?.name ?? null);
      donor = { kind: "individual", id: gift.individualGiverPersonId, name };
    } else if (gift.householdId) {
      const name = await db
        .select({ name: households.name })
        .from(households)
        .where(eq(households.id, gift.householdId))
        .then((r) => r[0]?.name ?? null);
      donor = { kind: "household", id: gift.householdId, name };
    }

    // WHERE — the QuickBooks staged record(s) this gift ties to, sourced from
    // the counted unit→gift ties (payment_units.gift_id): one row per QB
    // payment unit tied to this gift, `amount` = the unit's gross (the split
    // sub-amount for split rows, the full staged amount for direct rows).
    // The staged_payments join supplies the QB record detail; the cosmetic
    // linkType label is derived from the ties themselves (the legacy staged
    // gift-link columns are @deprecated and no longer written): a payment
    // whose counted units fan out to >1 tie is a split; created comes
    // straight from created_the_gift. (Legacy unit_groups membership is no
    // longer read — retired, docs/adr-linear-money-model.md; a multi-matched
    // member's counted tie renders as a direct match.) Off-books gifts may
    // still surface evidence if any exists, but it isn't required of them.
    // LEFT join: manual/bank-sourced units (checks, wires composed directly
    // into a bank deposit; pu_manual_* minted from the workbench) have no
    // staged_payments row — they must still appear as counted payments (their
    // QB detail fields are simply null). Unit received_date/gross fill in for
    // the missing staged row. Stripe-charge-sourced units are EXCLUDED: their
    // evidence renders on the dedicated Stripe chain card, and their ties are
    // reverted through the Stripe-specific flows, never the generic untie.
    const ledgerRows = await db
      .select({
        paymentUnitId: paymentUnits.id,
        unitKind: paymentUnits.kind,
        stagedPaymentId: paymentUnits.sourceStagedPaymentId,
        amountApplied: paymentUnits.grossAmount,
        createdTheGift: paymentUnits.createdTheGift,
        unitReceivedDate: paymentUnits.receivedDate,
        realmId: stagedPayments.realmId,
        qbEntityType: stagedPayments.qbEntityType,
        qbEntityId: stagedPayments.qbEntityId,
        qbDocNumber: stagedPayments.qbDocNumber,
        qbDepositToAccountName: stagedPayments.qbDepositToAccountName,
        qbPaymentMethod: stagedPayments.qbPaymentMethod,
        payerName: stagedPayments.payerName,
        dateReceived: stagedPayments.dateReceived,
        countedAppCount: sql<number>`(
          SELECT COUNT(*)::int FROM payment_units pu2
          WHERE pu2.source_staged_payment_id = ${paymentUnits.sourceStagedPaymentId}
            AND pu2.gift_id IS NOT NULL
        )`,
      })
      .from(paymentUnits)
      .leftJoin(
        stagedPayments,
        eq(stagedPayments.id, paymentUnits.sourceStagedPaymentId),
      )
      .where(
        and(
          eq(paymentUnits.giftId, id),
          ne(paymentUnits.kind, "stripe_charge"),
        ),
      );

    const quickbooksRecords = ledgerRows.map((r) => ({
      paymentUnitId: r.paymentUnitId,
      unitKind: r.unitKind,
      stagedPaymentId: r.stagedPaymentId,
      linkType: (r.countedAppCount > 1
        ? "split"
        : r.createdTheGift
          ? "created"
          : "matched") as "matched" | "created" | "split",
      realmId: r.realmId,
      qbEntityType: r.qbEntityType,
      qbEntityId: r.qbEntityId,
      qbDocNumber: r.qbDocNumber,
      qbDepositToAccountName: r.qbDepositToAccountName,
      qbPaymentMethod: r.qbPaymentMethod,
      payerName: r.payerName,
      amount: r.amountApplied ?? "0",
      dateReceived: r.dateReceived ?? r.unitReceivedDate,
    }));

    // CORROBORATING — non-counting QB evidence claims (source_links
    // unit_gift_corroboration, e.g. a coarse deposit line that corroborates a
    // Stripe-settled gift). These are audit-only and MUST NOT be summed into
    // the money trail, so amount is always null.
    const corroboratingRows = await db
      .select({
        stagedPaymentId: paymentUnits.sourceStagedPaymentId,
        realmId: stagedPayments.realmId,
        qbEntityType: stagedPayments.qbEntityType,
        qbEntityId: stagedPayments.qbEntityId,
        qbDocNumber: stagedPayments.qbDocNumber,
        qbDepositToAccountName: stagedPayments.qbDepositToAccountName,
        qbPaymentMethod: stagedPayments.qbPaymentMethod,
        payerName: stagedPayments.payerName,
        dateReceived: stagedPayments.dateReceived,
      })
      .from(sourceLinks)
      .innerJoin(paymentUnits, eq(paymentUnits.id, sourceLinks.paymentUnitId))
      .innerJoin(
        stagedPayments,
        eq(stagedPayments.id, paymentUnits.sourceStagedPaymentId),
      )
      .where(
        and(
          eq(sourceLinks.linkType, "unit_gift_corroboration"),
          eq(sourceLinks.giftId, id),
        ),
      );

    // A corroborating claim is never how a split books (splits write counted
    // ties) and never mints a gift, so its label is always matched.
    const corroboratingRecords = corroboratingRows.map((r) => ({
      // Corroborating rows are evidence claims, not counted ties — they carry
      // no untie-able unit target.
      paymentUnitId: null,
      unitKind: null,
      stagedPaymentId: r.stagedPaymentId,
      linkType: "matched" as "matched" | "created" | "split",
      realmId: r.realmId,
      qbEntityType: r.qbEntityType,
      qbEntityId: r.qbEntityId,
      qbDocNumber: r.qbDocNumber,
      qbDepositToAccountName: r.qbDepositToAccountName,
      qbPaymentMethod: r.qbPaymentMethod,
      payerName: r.payerName,
      amount: null,
      dateReceived: r.dateReceived,
    }));

    // STRIPE FEES — the sibling negative QB "Stripe fee" rows claimed for this
    // gift's Stripe charges when their donor-line QB ties were confirmed
    // (stripe_staged_charges.linked_fee_qb_staged_payment_id). The gift ↔
    // charge hop is the counted unit→gift tie (the only gift↔charge
    // pointer). Audit-only plane-1 evidence — fee rows never enter the money
    // trail sums.
    const stripeFeeRecords = await db
      .select({
        stagedPaymentId: stagedPayments.id,
        chargeId: stripeStagedCharges.id,
        realmId: stagedPayments.realmId,
        qbEntityType: stagedPayments.qbEntityType,
        qbEntityId: stagedPayments.qbEntityId,
        qbDocNumber: stagedPayments.qbDocNumber,
        payerName: stagedPayments.payerName,
        lineDescription: stagedPayments.lineDescription,
        amount: stagedPayments.amount,
        dateReceived: stagedPayments.dateReceived,
      })
      .from(stripeStagedCharges)
      .innerJoin(
        sourceLinks,
        and(
          eq(sourceLinks.linkType, "charge_fee_row"),
          eq(sourceLinks.stripeChargeId, stripeStagedCharges.id),
        ),
      )
      .innerJoin(
        stagedPayments,
        eq(stagedPayments.id, sourceLinks.qbStagedPaymentId),
      )
      .where(
        sql`EXISTS (
          SELECT 1 FROM payment_units pu
          WHERE pu.stripe_charge_id = ${stripeStagedCharges.id}
            AND pu.gift_id = ${id}
        )`,
      );

    // RESTRICTIONS — the per-allocation restriction coding under this gift.
    const restrictions = await db
      .select({
        allocationId: giftAllocations.id,
        regionalRestrictionType: giftAllocations.regionalRestrictionType,
        otherRestrictionType: giftAllocations.otherRestrictionType,
        timeRestrictionType: giftAllocations.timeRestrictionType,
        purposeVerbatim: giftAllocations.purposeVerbatim,
        subAmount: giftAllocations.subAmount,
        displayUsage: giftAllocations.displayUsage,
      })
      .from(giftAllocations)
      .where(eq(giftAllocations.giftId, id));

    return res.json({
      giftId: gift.id,
      name: gift.name,
      quickbooksTieStatus: gift.quickbooksTieStatus,
      reconciliationLanes: deriveGiftLanes(
        gift.quickbooksTieStatus as GiftQbTie,
      ),
      offBooks: gift.offBooks,
      auditExcluded: gift.offBooks,
      amount: gift.amount,
      dateReceived: gift.dateReceived,
      donor,
      quickbooksRecords,
      corroboratingRecords,
      stripeFeeRecords,
      restrictions,
    });
  }),
);

// ─── Untie one counted payment unit from a gift ─────────────────────────────
// The gift-detail "unlink payment" action. Accounting-changing → finance-
// gated; freeze-guarded on the gift's governing fiscal year. Clears only the
// unit→gift tie facts (the unit + its bank/QB evidence survive and return to
// the workbench's unmatched pool). Unlinking the unit that created the gift
// is allowed — the gift becomes evidence-less and surfaces in the incomplete
// lanes; it is never auto-archived.
router.post(
  "/gifts-and-payments/:id/payment-units/:unitId/untie",
  asyncHandler(async (req, res) => {
    if (!requireFinance(req, res)) return;
    const id = paramId(req);
    const unitId = String(req.params.unitId ?? "");

    const gift = await db
      .select(giftHeaderColumns)
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id))
      .then((r) => r[0]);
    if (!gift) return notFound(res, "gift");

    const freeze = await resolveGiftFreeze(gift.dateReceived);
    if (freeze.frozen) return respondFrozen(res, freeze);

    const outcome = await db.transaction((tx) =>
      untiePaymentUnitFromGift(tx, { unitId, giftId: id }),
    );
    if (outcome.kind === "unit_not_found") return notFound(res, "payment unit");
    if (outcome.kind === "not_tied_to_gift") {
      return res.status(409).json({
        error: "unit_not_tied_to_gift",
        message: "This payment is not currently linked to this gift.",
      });
    }
    if (outcome.kind === "stripe_unit") {
      return res.status(409).json({
        error: "stripe_unit_untie_unsupported",
        message:
          "Stripe payments are unlinked through the Stripe reconciliation flows, not from the gift page.",
      });
    }

    // The tie feeds paid-coverage → pledge stage/status must re-derive.
    await applyDerivedOppFieldsMany(gift.opportunityId);
    await auditUpdate(
      req,
      "gift",
      id,
      { linkedPaymentUnit: unitId },
      { linkedPaymentUnit: null },
      ["linkedPaymentUnit"],
      outcome.createdTheGift
        ? `Unlinked payment ${unitId} (it originally created this gift)`
        : `Unlinked payment ${unitId}`,
    );

    const [row] = await db
      .select(giftHeaderColumns)
      .from(giftsAndPayments)
      .where(eq(giftsAndPayments.id, id));
    res.json(row);
  }),
);

export default router;
