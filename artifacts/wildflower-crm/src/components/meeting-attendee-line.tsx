import { Fragment } from "react";
import { Link } from "wouter";
import type { CalendarEvent } from "@workspace/api-client-react";

/** Server orders linked CRM people before unmatched external invitees. */
export function MeetingAttendeeLine({ event }: { event: CalendarEvent }) {
  const attendees = event.meetingAttendees ?? [];
  return (
    <div className="mt-1 text-sm font-normal text-muted-foreground" data-testid={`meeting-attendees-${event.id}`}>
      {attendees.length === 0 ? "No linked external CRM attendee" : attendees.map((attendee, index) => (
        <Fragment key={attendee.personId ?? attendee.email}>
          {index > 0 ? "; " : null}
          {attendee.personId ? (
            <Link className="text-primary hover:underline" href={`/people/${attendee.personId}`}>
              {attendee.name}
            </Link>
          ) : attendee.name}
          {attendee.organizations.length ? ` (${attendee.organizations.map((org) => org.name).join(", ")})` : null}
        </Fragment>
      ))}
      {event.inclusionReviewPending ? (
        <span className="mt-1 block text-xs text-amber-800">
          Inclusion review: no qualifying CRM person. Kept visible until you confirm archive.
        </span>
      ) : null}
    </div>
  );
}
