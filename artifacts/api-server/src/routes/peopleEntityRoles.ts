import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { peopleEntityRoles,people,organizations } from "@workspace/db/schema";
import { and, count, desc, eq, ne, type SQL } from "drizzle-orm";
import {
  ListPeopleEntityRolesQueryParams,
  CreatePeopleEntityRoleBody,
  UpdatePeopleEntityRoleBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import {
  asyncHandler,
  newId,
  notFound,
  parseOrBadRequest,
  parsePagination,
  paramId,
} from "../lib/helpers";
import {
  peopleEntityRolesQuery,
  maskPeopleEntityRoles,
} from "../lib/peopleRolesSelect";
import { canSeeIdentity,getViewer } from "../lib/identityVisibility";
import { ActivityMutationError,auditActivityMutation,guardConnectorEdit,requireMutationActor,type MutationOrigin } from "../lib/activityMutations";
import { activityCommandResponse } from "../lib/chiefCommand";

const router: IRouter = Router();
router.use(requireAuth);

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function rejectHouseholdRole(res: Response) {
  res.status(409).json({
    error: "household_membership_retired",
    message:
      "Household membership is managed by the person's Primary household setting, not an affiliation role.",
  });
}

async function demoteOtherPrimaries(
  tx: Tx,
  row: typeof peopleEntityRoles.$inferSelect,
  req: Request,
  origin: MutationOrigin,
) {
  const scope = row.organizationId
    ? eq(peopleEntityRoles.organizationId, row.organizationId)
    : row.paymentIntermediaryId
      ? eq(peopleEntityRoles.paymentIntermediaryId, row.paymentIntermediaryId)
      : null;
  if (!scope) return;
  const prior=await tx.select().from(peopleEntityRoles).where(and(scope,eq(peopleEntityRoles.primaryContact,true),ne(peopleEntityRoles.id,row.id))).for("update");
  const changed=await tx
    .update(peopleEntityRoles)
    .set({ primaryContact: false, updatedAt: new Date() })
    .where(
      and(
        scope,
        eq(peopleEntityRoles.primaryContact, true),
        ne(peopleEntityRoles.id, row.id),
      ),
    ).returning();
  for(const updated of changed) await auditActivityMutation(tx,req,origin,"affiliation",prior.find(r=>r.id===updated.id),updated);
}

async function visibleAffiliation(tx:Tx,req:Request,row: {personId:string;organizationId?:string|null}) {
  const [person]=await tx.select().from(people).where(eq(people.id,row.personId));
  const [org]=row.organizationId?await tx.select().from(organizations).where(eq(organizations.id,row.organizationId)):[];
  if(!person || person.archivedAt || !org || org.archivedAt ||
    !canSeeIdentity(person,getViewer(req)) || !canSeeIdentity(org,getViewer(req)))
    throw new ActivityMutationError(404,"Affiliation identities are unavailable.");
}

router.get(
  "/people-entity-roles",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(
      ListPeopleEntityRolesQueryParams,
      req.query,
      res,
    );
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.personId) filters.push(eq(peopleEntityRoles.personId, q.personId));
    if (q.organizationId)
      filters.push(eq(peopleEntityRoles.organizationId, q.organizationId));
    if (q.paymentIntermediaryId)
      filters.push(
        eq(peopleEntityRoles.paymentIntermediaryId, q.paymentIntermediaryId),
      );
    // Retained in the API contract for backward compatibility. Phase 3 deletes
    // all household-role rows, so this filter returns an empty list.
    if (q.householdId)
      filters.push(eq(peopleEntityRoles.householdId, q.householdId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      peopleEntityRolesQuery()
        .where(where)
        .orderBy(desc(peopleEntityRoles.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(peopleEntityRoles).where(where),
    ]);
    res.json({
      data: maskPeopleEntityRoles(rows, getViewer(req)),
      pagination: { page, limit, total: Number(total) },
    });
  }),
);

export async function createAffiliationCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(CreatePeopleEntityRoleBody, req.body, res);
    if (!body) return;
    if (body.entityType === "household" || body.householdId) {
      rejectHouseholdRole(res);
      return;
    }
    const row = await db.transaction(async (tx) => {
      await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff") {guardConnectorEdit(body); await visibleAffiliation(tx,req,body);}
      const [created] = await tx
        .insert(peopleEntityRoles)
        .values({ id: newId(), ...body })
        .returning();
      if (created?.primaryContact) await demoteOtherPrimaries(tx, created,req,origin);
      if(created) await auditActivityMutation(tx,req,origin,"affiliation",undefined,created);
      return created;
    });
    res.status(201).json(row);
}
router.post("/people-entity-roles",asyncHandler((req,res)=>activityCommandResponse(res,()=>createAffiliationCommand(req,res))));

export async function updateAffiliationCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(UpdatePeopleEntityRoleBody, req.body, res);
    if (!body) return;
    const existing = await db
      .select()
      .from(peopleEntityRoles)
      .where(eq(peopleEntityRoles.id, paramId(req)))
      .limit(1)
      .then((rows) => rows[0]);
    if (!existing) return notFound(res, "role");
    if (existing.entityType === "household" || body.householdId) {
      rejectHouseholdRole(res);
      return;
    }
    const row = await db.transaction(async (tx) => {
      await requireMutationActor(tx,req,origin);
      const [before]=await tx.select().from(peopleEntityRoles).where(eq(peopleEntityRoles.id,paramId(req))).for("update");
      if(!before) return undefined;
      if(origin==="chief-of-staff") {guardConnectorEdit(body,before); await visibleAffiliation(tx,req,before); await visibleAffiliation(tx,req,{...before,...body});}
      const [updated] = await tx
        .update(peopleEntityRoles)
        .set({ ...body, updatedAt: new Date() })
        .where(eq(peopleEntityRoles.id, paramId(req)))
        .returning();
      if (updated?.primaryContact) await demoteOtherPrimaries(tx, updated,req,origin);
      if(updated) await auditActivityMutation(tx,req,origin,"affiliation",before,updated);
      return updated;
    });
    if (!row) return notFound(res, "role");
    res.json(row);
}
router.patch("/people-entity-roles/:id",asyncHandler((req,res)=>activityCommandResponse(res,()=>updateAffiliationCommand(req,res))));

router.delete(
  "/people-entity-roles/:id",
  asyncHandler(async (req, res) => {
    await db
      .delete(peopleEntityRoles)
      .where(eq(peopleEntityRoles.id, paramId(req)));
    res.status(204).end();
  }),
);

export default router;
