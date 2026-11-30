import { z } from "zod";
import { CreateEmailBody,UpdateEmailBody,CreatePhoneNumberBody,UpdatePhoneNumberBody,CreateAddressBody,UpdateAddressBody } from "@workspace/api-zod";
import { createEmailCommand,updateEmailCommand } from "../routes/emails";
import { createPhoneNumberCommand,updatePhoneNumberCommand } from "../routes/phoneNumbers";
import { createAddressCommand,updateAddressCommand } from "../routes/addresses";

const id=z.string().trim().min(1).max(300);
export const contactSchemas={
  create_email:z.object({fields:CreateEmailBody.omit({paymentIntermediaryId:true}).strict()}).strict(),
  update_email:z.object({id,fields:UpdateEmailBody.strict()}).strict(),
  create_phone_number:z.object({fields:CreatePhoneNumberBody.omit({paymentIntermediaryId:true}).strict()}).strict(),
  update_phone_number:z.object({id,fields:UpdatePhoneNumberBody.strict()}).strict(),
  create_address:z.object({fields:CreateAddressBody.omit({paymentIntermediaryId:true}).strict()}).strict(),
  update_address:z.object({id,fields:UpdateAddressBody.omit({
    personId:true,organizationId:true,householdId:true,paymentIntermediaryId:true,
  }).strict()}).strict(),
};
export const contactCommands={
  create_email:{command:createEmailCommand,entityType:"email",collection:"emails",page:"individuals"},
  update_email:{command:updateEmailCommand,entityType:"email",collection:"emails",page:"individuals"},
  create_phone_number:{command:createPhoneNumberCommand,entityType:"phone_number",collection:"phone-numbers",page:"individuals"},
  update_phone_number:{command:updatePhoneNumberCommand,entityType:"phone_number",collection:"phone-numbers",page:"individuals"},
  create_address:{command:createAddressCommand,entityType:"address",collection:"addresses",page:"individuals"},
  update_address:{command:updateAddressCommand,entityType:"address",collection:"addresses",page:"individuals"},
};

/** Contact methods are edited on their owner's real Contact info screen. */
export function contactOwnerLink(record:Record<string,unknown>) {
  for(const [key,page] of [["personId","individuals"],["organizationId","organizations"],["householdId","households"]]) {
    const id=record[key];
    if(typeof id==="string" && id)return `/${page}/${encodeURIComponent(id)}`;
  }
  throw new Error("Contact record has no supported owner.");
}
