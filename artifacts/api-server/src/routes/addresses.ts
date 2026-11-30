import { Router, type IRouter,type Request,type Response } from "express";
import { auditActivityMutation,guardConnectorEdit,requireMutationActor,type MutationOrigin } from "../lib/activityMutations";
import { requireContactAccess,validateContactOwner } from "../lib/contactDetailAccess";
import { activityCommandResponse } from "../lib/chiefCommand";
import { db } from "@workspace/db";
import { addresses } from "@workspace/db/schema";
import { and, count, desc, eq, type SQL } from "drizzle-orm";
import {
  ListAddressesQueryParams,
  CreateAddressBody,
  UpdateAddressBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { asyncHandler, newId, notFound, parseOrBadRequest, parsePagination, paramId } from "../lib/helpers";

const router: IRouter = Router();
router.use(requireAuth);

router.get(
  "/addresses",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListAddressesQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.personId) filters.push(eq(addresses.personId, q.personId));
    
    if (q.organizationId) filters.push(eq(addresses.organizationId, q.organizationId));
    if (q.paymentIntermediaryId) filters.push(eq(addresses.paymentIntermediaryId, q.paymentIntermediaryId));
    if (q.householdId) filters.push(eq(addresses.householdId, q.householdId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db.select().from(addresses).where(where).orderBy(desc(addresses.isCurrent), desc(addresses.createdAt)).limit(limit).offset(offset),
      db.select({ value: count() }).from(addresses).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

export async function createAddressCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(CreateAddressBody, req.body, res);
    if (!body) return;
    if(!validateContactOwner(body,res))return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff") {guardConnectorEdit(body);await requireContactAccess(tx,req,body);}
      const [row]=await tx.insert(addresses).values({id:newId(),...body}).returning();
      await auditActivityMutation(tx,req,origin,"address",undefined,row);
      return row;
    });
    res.status(201).json(row);
}
router.post("/addresses",asyncHandler((req,res)=>activityCommandResponse(res,()=>createAddressCommand(req,res))));

export async function updateAddressCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(UpdateAddressBody, req.body, res);
    if (!body) return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      const [before]=await tx.select().from(addresses).where(eq(addresses.id,paramId(req))).for("update");
      if(!before)return undefined;
      if(origin==="chief-of-staff") {guardConnectorEdit(body,before);await requireContactAccess(tx,req,before);}
      const [row]=await tx
      .update(addresses)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(addresses.id, paramId(req)))
      .returning();
      await auditActivityMutation(tx,req,origin,"address",before,row);
      return row;
    });
    if (!row) return notFound(res, "address");
    res.json(row);
}
router.patch("/addresses/:id",asyncHandler((req,res)=>activityCommandResponse(res,()=>updateAddressCommand(req,res))));

router.delete(
  "/addresses/:id",
  asyncHandler(async (req, res) => {
    await db.delete(addresses).where(eq(addresses.id, paramId(req)));
    res.status(204).end();
  }),
);

export default router;
