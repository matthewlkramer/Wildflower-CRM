import type { Request,Response } from "express";
import type { db } from "@workspace/db";
import { ActivityMutationError,requireVisibleReferences } from "./activityMutations";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Mirrors the existing database XOR, shared by all contact-detail creates. */
export function validateContactOwner(body:Record<string,unknown>,res:Response):boolean {
  const count=["personId","organizationId","paymentIntermediaryId","householdId"]
    .filter(key=>body[key]!=null && body[key]!=="").length;
  if(count===1)return true;
  res.status(400).json({error:"exactly one of personId / organizationId / paymentIntermediaryId / householdId is required"});
  return false;
}

/** Machine edits are confined to visible active CRM contacts, not payment actors. */
export async function requireContactAccess(tx:Tx,req:Request,owner:Record<string,unknown>) {
  if(owner.paymentIntermediaryId)
    throw new ActivityMutationError(403,"Payment-intermediary contact changes are outside this connector.");
  await requireVisibleReferences(tx,req,owner);
}
