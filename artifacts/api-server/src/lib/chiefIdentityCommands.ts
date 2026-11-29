import { z } from "zod";
import { CreatePersonBody,UpdatePersonBody,CreateOrganizationBody,UpdateOrganizationBody,CreatePeopleEntityRoleBody,UpdatePeopleEntityRoleBody } from "@workspace/api-zod";
import { createPersonCommand,updatePersonCommand } from "../routes/people";
import { createOrganizationCommand,updateOrganizationCommand } from "../routes/organizations";
import { createAffiliationCommand,updateAffiliationCommand } from "../routes/peopleEntityRoles";

const id=z.string().trim().min(1).max(300);
// Contact subrecords, consent/provider changes and household donor routing
// require their own app workflows; never smuggle them through identity PATCH.
export const identitySchemas={
  create_person:z.object({fields:CreatePersonBody.omit({newsletter:true,quickbooksCustomerId:true,primaryHouseholdId:true}).strict()}).strict(),
  update_person:z.object({id,fields:UpdatePersonBody.omit({newsletter:true,quickbooksCustomerId:true,primaryHouseholdId:true}).strict()}).strict(),
  create_organization:z.object({fields:CreateOrganizationBody.omit({quickbooksCustomerId:true}).strict()}).strict(),
  update_organization:z.object({id,fields:UpdateOrganizationBody.omit({quickbooksCustomerId:true}).strict()}).strict(),
  create_affiliation:z.object({fields:CreatePeopleEntityRoleBody.pick({
    personId:true,organizationId:true,connection:true,externalTitleOrRole:true,notes:true,current:true,primaryContact:true,
  }).extend({organizationId:id,entityType:z.enum(["organization"]).default("organization")}).strict()}).strict(),
  update_affiliation:z.object({id,fields:UpdatePeopleEntityRoleBody.pick({
    connection:true,externalTitleOrRole:true,notes:true,current:true,primaryContact:true,
  }).strict()}).strict(),
};
export const identityCommands={
  create_person:{command:createPersonCommand,entityType:"person",collection:"people",page:"individuals"},
  update_person:{command:updatePersonCommand,entityType:"person",collection:"people",page:"individuals"},
  create_organization:{command:createOrganizationCommand,entityType:"organization",collection:"organizations",page:"organizations"},
  update_organization:{command:updateOrganizationCommand,entityType:"organization",collection:"organizations",page:"organizations"},
  create_affiliation:{command:createAffiliationCommand,entityType:"affiliation",collection:"people-entity-roles",page:"individuals"},
  update_affiliation:{command:updateAffiliationCommand,entityType:"affiliation",collection:"people-entity-roles",page:"individuals"},
};
