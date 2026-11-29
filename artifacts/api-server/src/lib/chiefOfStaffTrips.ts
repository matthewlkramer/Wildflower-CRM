import { sql, type SQL } from "drizzle-orm";
import type { TripPlan } from "@workspace/db/schema";
import type { Request } from "express";
import { setAppUser } from "./appRequest";
import { loadTripDetail } from "../routes/tripPlans";
import type { ChiefViewer } from "./chiefOfStaffRead";
import { chiefOfStaffSchemas } from "./chiefOfStaffSchemas";
import { z } from "zod";

/** Reuses the screen's entire privacy/visit/booking reader, never its write routes. */
export async function readChiefTrips(
  read: (q: SQL) => Promise<Record<string, unknown>[]>,
  viewer: ChiefViewer,
  args: z.infer<typeof chiefOfStaffSchemas.list_trips>,
) {
  const rows=await read(sql`SELECT id,traveler_user_id AS "travelerUserId",
    created_by_user_id AS "createdByUserId",title,destination_city AS "destinationCity",
    destination_state AS "destinationState",time_zone AS "timeZone",
    travel_starts_at AS "travelStartsAt",travel_ends_at AS "travelEndsAt",
    meeting_window_starts_at AS "meetingWindowStartsAt",meeting_window_ends_at AS "meetingWindowEndsAt",
    outbound_travel_minutes AS "outboundTravelMinutes",return_travel_minutes AS "returnTravelMinutes",
    conference_event_id AS "conferenceEventId",outreach_organization_id AS "outreachOrganizationId",
    created_at AS "createdAt"
    FROM trip_plans WHERE traveler_user_id=${viewer.id} AND archived_at IS NULL
      AND travel_ends_at>=NOW()
      AND (${args.startingWithinDays??null}::integer IS NULL OR
        travel_starts_at BETWEEN NOW() AND NOW()+${args.startingWithinDays??null}*INTERVAL '1 day')
    ORDER BY travel_starts_at,id LIMIT ${args.limit+1} OFFSET ${args.offset}`);
  const req={} as Request;
  setAppUser(req,viewer as Parameters<typeof setAppUser>[1]);
  const result=[];
  for(const row of rows.slice(0,args.limit)) {
    // Raw execute() leaves timestamptz as strings; the shared Drizzle reader
    // expects the same Dates it receives from its normal typed SELECT.
    const trip={...row,
      createdAt:new Date(String(row.createdAt)),
      travelStartsAt:new Date(String(row.travelStartsAt)),travelEndsAt:new Date(String(row.travelEndsAt)),
      meetingWindowStartsAt:row.meetingWindowStartsAt?new Date(String(row.meetingWindowStartsAt)):null,
      meetingWindowEndsAt:row.meetingWindowEndsAt?new Date(String(row.meetingWindowEndsAt)):null,
    } as unknown as TripPlan;
    const detail=await loadTripDetail(req,trip,{readOnly:true});
    const candidates=detail.visits.slice(args.candidateOffset,args.candidateOffset+args.limit);
    result.push({
      id:row.id,title:row.title,destinationCity:row.destinationCity,destinationState:row.destinationState,
      timeZone:row.timeZone,travelStartsAt:trip.travelStartsAt,travelEndsAt:trip.travelEndsAt,
      candidates:candidates.map(c=>({
        id:c.id,personId:c.personId,name:c.personName,status:c.outreachStatus,
        scheduledTime:c.scheduledAt,
      })),
      candidatesNextOffset:detail.visits.length>args.candidateOffset+args.limit?args.candidateOffset+args.limit:null,
      bookings:detail.travelBookings.slice(args.bookingOffset,args.bookingOffset+args.limit).map(b=>({
        kind:b.kind,provider:b.provider,confirmationNumber:b.confirmationNumber,
        startAt:b.startAt,endAt:b.endAt,
      })),
      bookingsNextOffset:detail.travelBookings.length>args.bookingOffset+args.limit?args.bookingOffset+args.limit:null,
      flightsBooked:detail.travelBookings.some(b=>b.kind==="flight"),
      hotelBooked:detail.travelBookings.some(b=>b.kind==="hotel"),
      gmailEvidence:detail.gmailEvidence,
    });
  }
  return {rows:result,limit:args.limit,offset:args.offset,nextOffset:rows.length>args.limit?args.offset+args.limit:null};
}
