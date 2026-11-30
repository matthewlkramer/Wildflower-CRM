import { z } from "zod";
import { CreateTripPlanBody,UpdateTripPlanBody,CreateConferenceTypeBody,UpdateConferenceTypeBody } from "@workspace/api-zod";
import { createTripCommand,updateTripCommand,archiveTripCommand,restoreTripCommand } from "../routes/tripPlans";
import { conferenceEventCreateBody,conferenceEventPatchBody,createConferenceCommand,updateConferenceCommand,createConferenceTypeCommand,updateConferenceTypeCommand } from "../routes/conferences";

const id=z.string().trim().min(1).max(300);
const tripFields={title:true,notes:true,travelerUserId:true,destinationCity:true,destinationState:true,timeZone:true,
  travelStartsAt:true,travelEndsAt:true,conferenceEventId:true,outreachOrganizationId:true} as const;
export const travelSchemas={
  create_trip:z.object({fields:CreateTripPlanBody.pick(tripFields).strict()}).strict(),
  update_trip:z.object({id,fields:UpdateTripPlanBody.pick(tripFields).strict()}).strict(),
  archive_trip:z.object({id}).strict(),
  restore_trip:z.object({id}).strict(),
  create_conference:z.object({fields:conferenceEventCreateBody.strict()}).strict(),
  update_conference:z.object({id,fields:conferenceEventPatchBody.omit({datesUnknown:true}).strict()}).strict(),
  create_conference_type:z.object({fields:CreateConferenceTypeBody.strict()}).strict(),
  update_conference_type:z.object({id,fields:UpdateConferenceTypeBody.strict()}).strict(),
};
export const travelCommands={
  create_trip:{command:createTripCommand,entityType:"trip",collection:"trips",page:"trips"},
  update_trip:{command:updateTripCommand,entityType:"trip",collection:"trips",page:"trips"},
  archive_trip:{command:archiveTripCommand,entityType:"trip",collection:"trips",page:"trips"},
  restore_trip:{command:restoreTripCommand,entityType:"trip",collection:"trips",page:"trips"},
  create_conference:{command:createConferenceCommand,entityType:"conference_event",collection:"conference-events",page:"conferences"},
  update_conference:{command:updateConferenceCommand,entityType:"conference_event",collection:"conference-events",page:"conferences"},
  create_conference_type:{command:createConferenceTypeCommand,entityType:"conference_type",collection:"conference-types",page:"conferences"},
  update_conference_type:{command:updateConferenceTypeCommand,entityType:"conference_type",collection:"conference-types",page:"conferences"},
};
