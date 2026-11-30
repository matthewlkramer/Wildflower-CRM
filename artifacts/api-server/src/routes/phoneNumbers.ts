import { Router, type IRouter,type Request,type Response } from "express";
import { auditActivityMutation,guardConnectorEdit,requireMutationActor,type MutationOrigin } from "../lib/activityMutations";
import { requireContactAccess,validateContactOwner } from "../lib/contactDetailAccess";
import { activityCommandResponse } from "../lib/chiefCommand";
import { db } from "@workspace/db";
import { phoneNumbers } from "@workspace/db/schema";
import { and, count, desc, eq, type SQL } from "drizzle-orm";
import {
  ListPhoneNumbersQueryParams,
  CreatePhoneNumberBody,
  UpdatePhoneNumberBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { asyncHandler, newId, notFound, parseOrBadRequest, parsePagination, paramId } from "../lib/helpers";

const router: IRouter = Router();
router.use(requireAuth);

router.get(
  "/phone-numbers",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListPhoneNumbersQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.personId) filters.push(eq(phoneNumbers.personId, q.personId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db.select().from(phoneNumbers).where(where).orderBy(desc(phoneNumbers.createdAt)).limit(limit).offset(offset),
      db.select({ value: count() }).from(phoneNumbers).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

export async function createPhoneNumberCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(CreatePhoneNumberBody, req.body, res);
    if (!body) return;
    // phone_numbers mirrors emails/addresses: exactly one of person /
    // funder / organization / payment_intermediary / household must be set
    // (DB-enforced via num_nonnulls(...) = 1 CHECK). Guard at runtime so
    // the API returns 400 instead of letting the DB raise a 500.
    if(!validateContactOwner(body,res))return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff") {guardConnectorEdit(body);await requireContactAccess(tx,req,body);}
      const [row]=await tx
      .insert(phoneNumbers)
      .values({ id: newId(), ...body })
      .returning();
      await auditActivityMutation(tx,req,origin,"phone_number",undefined,row);
      return row;
    });
    res.status(201).json(row);
}
router.post("/phone-numbers",asyncHandler((req,res)=>activityCommandResponse(res,()=>createPhoneNumberCommand(req,res))));

export async function updatePhoneNumberCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(UpdatePhoneNumberBody, req.body, res);
    if (!body) return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      const [before]=await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id,paramId(req))).for("update");
      if(!before)return undefined;
      if(origin==="chief-of-staff") {guardConnectorEdit(body,before);await requireContactAccess(tx,req,before);}
      const [row]=await tx
      .update(phoneNumbers)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(phoneNumbers.id, paramId(req)))
      .returning();
      await auditActivityMutation(tx,req,origin,"phone_number",before,row);
      return row;
    });
    if (!row) return notFound(res, "phone number");
    res.json(row);
}
router.patch("/phone-numbers/:id",asyncHandler((req,res)=>activityCommandResponse(res,()=>updatePhoneNumberCommand(req,res))));

router.delete(
  "/phone-numbers/:id",
  asyncHandler(async (req, res) => {
    await db.delete(phoneNumbers).where(eq(phoneNumbers.id, paramId(req)));
    res.status(204).end();
  }),
);

export default router;
