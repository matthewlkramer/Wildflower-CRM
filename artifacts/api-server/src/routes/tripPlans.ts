import { isBounceSender, parseBounce } from "../lib/intelDetectors";
import { requireAdmin } from "../lib/archive";
import { Router, type IRouter, type Request, type Response } from "express";
import { ActivityMutationError,auditActivityMutation,guardConnectorEdit,requireMutationActor,type MutationOrigin } from "../lib/activityMutations";
import { activityCommandResponse } from "../lib/chiefCommand";
import { db } from "@workspace/db";
import {
  addresses,
  calendarEvents,
  calendarSyncState,
  conferenceAttendance,
  conferenceEvents,
  conferenceTypes,
  emailMessages,
  emailProposals,
  emailSyncSkip,
  emails,
  organizations,
  people,
  peopleEntityRoles,
  tripPlans,
  tripPlanComments,
  tripVisitCandidates,
  users,
  type TripPlan,
} from "@workspace/db/schema";
import {
  AddTripVisitBody,
  CreateTripPlanBody,
  CreateTripCommentBody,
  DraftTripVisitsQueryParams,
  ListTripPlansQueryParams,
  UpdateTripPlanBody,
  UpdateTripVisitBody,
} from "@workspace/api-zod";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  isNull,
  inArray,
  lt,
  lte,
  max,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { getAppUser } from "../lib/appRequest";
import {
  asyncHandler,
  newId,
  notFound,
  paramId,
  parseBoolQuery,
  parseOrBadRequest,
} from "../lib/helpers";
import {
  calendarEventSelection,
  calendarEventVisibleToCaller,
} from "../lib/calendarEventSelect";
import { getViewer, maskName } from "../lib/identityVisibility";
import {
  looksLikeTripInvitation,
  tripAvailability,
  tripOutreachStart,
  latestInvitationBounce,
} from "../lib/tripPlanner";
import { deriveTripTravelBookings } from "../lib/tripTravelBookings";
import { tripCalendarDisplayEvents } from "../lib/tripCalendarDisplay";
import {
  extractMessageParts,
  getHeader,
  getMessage,
  listMessageIds,
  parseAddressHeader,
} from "../lib/gmail";
import { getValidGoogleAccessTokenForUser } from "../lib/googleTokenStore";
import { logger } from "../lib/logger";
import { reviewTripVisitEvidence } from "../lib/reviewTripVisitEvidence";
import { inferTripTimeZone, isValidTimeZone } from "../lib/tripTimeZone";

const router: IRouter = Router();
router.use(requireAuth);

type TripInput = {
  travelerUserId?: string;
  title?: string | null;
  conferenceEventId?: string | null;
  outreachOrganizationId?: string | null;
  destinationCity?: string | null;
  destinationState?: string | null;
  timeZone?: string;
  travelStartsAt?: string;
  travelEndsAt?: string;
  meetingWindowStartsAt?: string | null;
  meetingWindowEndsAt?: string | null;
  outboundTravelMinutes?: number | null;
  returnTravelMinutes?: number | null;
  notes?: string | null;
};

function canMutate(req: Parameters<typeof getAppUser>[0], res: Response) {
  const user = getAppUser(req);
  if (!user) {
    res.status(401).json({ error: "unauthorized" });
    return null;
  }
  if (user.role === "read_only") {
    res.status(403).json({ error: "read_only" });
    return null;
  }
  return user;
}

function nullableText(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function mergedText(
  value: string | null | undefined,
  current: string | null | undefined,
): string | null {
  return value === undefined
    ? (current ?? null)
    : (nullableText(value) ?? null);
}

function routeParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function gmailSearchDate(value: Date) {
  return value.toISOString().slice(0, 10).replaceAll("-", "/");
}

type VisitEvidenceMessage = {
  id: string;
  gmailMessageId?: string | null;
  direction: string;
  sentAt: Date;
  subject?: string | null;
  snippet?: string | null;
  bodyText?: string | null;
  aiSummary?: string | null;
};

async function loadLiveVisitGmailEvidence(args: {
  trip: TripPlan;
  callerId: string;
  personId: string;
  outreachStart: Date;
  outreachEnd: Date;
}): Promise<VisitEvidenceMessage[]> {
  // Direct Gmail evidence stays private to the mailbox owner. This is a
  // bounded, read-only lookup for the explicit "Update from Gmail & Calendar"
  // action; it does not advance or otherwise alter the normal sync cursor.
  if (args.callerId !== args.trip.travelerUserId) return [];
  const contactEmails = await db
    .select({ email: emails.email })
    .from(emails)
    .where(eq(emails.personId, args.personId))
    .then((rows) =>
      [
        ...new Set(
          rows.map((row) => row.email.trim().toLowerCase()).filter(Boolean),
        ),
      ].slice(0, 10),
    );
  if (!contactEmails.length) return [];
  const grant = await getValidGoogleAccessTokenForUser(
    args.trip.travelerUserId,
  );
  if (!grant) return [];

  const searchStart = new Date(args.outreachStart.getTime() - 86_400_000);
  const searchEnd = new Date(args.outreachEnd.getTime() + 86_400_000);
  const addressTerms = contactEmails.map((email) => `"${email}"`).join(" ");
  const page = await listMessageIds(grant.accessToken, {
    q: `after:${gmailSearchDate(searchStart)} before:${gmailSearchDate(searchEnd)} {${addressTerms}}`,
    maxResults: 50,
  });
  const fetched = await Promise.allSettled(
    page.messages.map(async ({ id }) => {
      const message = await getMessage(grant.accessToken, id, "full");
      const sentAt = new Date(Number(message.internalDate ?? Date.now()));
      if (sentAt < args.outreachStart || sentAt > args.outreachEnd) return null;
      const parts = extractMessageParts(message.payload);
      const from = parseAddressHeader(getHeader(message.payload, "From"));
      return {
        id: `gmail:${message.id}`,
        gmailMessageId: message.id,
        direction: from.includes(grant.googleEmail.toLowerCase())
          ? "sent"
          : "received",
        sentAt,
        subject: getHeader(message.payload, "Subject") ?? null,
        snippet: message.snippet ?? null,
        bodyText: parts.bodyText,
        aiSummary: null,
      } satisfies VisitEvidenceMessage;
    }),
  );
  return fetched.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
}

function badTrip(res: Response, message: string) {
  res.status(400).json({ error: "invalid_trip", message });
  return null;
}

async function requestCalendarRefresh(userIds: string[]) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  await db
    .update(calendarSyncState)
    .set({ lastSyncedAt: null, updatedAt: new Date() })
    .where(inArray(calendarSyncState.calendarUserId, ids));
}

async function tripValues(body: TripInput, res: Response, current?: TripPlan, exec: Pick<typeof db,"select"> = db) {
  const travelerUserId = body.travelerUserId ?? current?.travelerUserId;
  const travelStartsAt = body.travelStartsAt
    ? new Date(body.travelStartsAt)
    : current?.travelStartsAt;
  const travelEndsAt = body.travelEndsAt
    ? new Date(body.travelEndsAt)
    : current?.travelEndsAt;
  const meetingWindowStartsAt =
    body.meetingWindowStartsAt === undefined
      ? current?.meetingWindowStartsAt
      : body.meetingWindowStartsAt
        ? new Date(body.meetingWindowStartsAt)
        : null;
  const meetingWindowEndsAt =
    body.meetingWindowEndsAt === undefined
      ? current?.meetingWindowEndsAt
      : body.meetingWindowEndsAt
        ? new Date(body.meetingWindowEndsAt)
        : null;
  const requestedTimeZone =
    body.timeZone?.trim() ||
    current?.timeZone ||
    inferTripTimeZone(body.destinationState ?? current?.destinationState);

  if (!travelerUserId || !travelStartsAt || !travelEndsAt) {
    return badTrip(res, "Traveler, start, and end are required.");
  }
  if (!isValidTimeZone(requestedTimeZone)) {
    return badTrip(res, "Choose a valid trip time zone.");
  }
  if (
    !Number.isFinite(travelStartsAt.getTime()) ||
    !Number.isFinite(travelEndsAt.getTime()) ||
    travelEndsAt <= travelStartsAt
  ) {
    return badTrip(res, "Trip end must be after trip start.");
  }
  if ((meetingWindowStartsAt == null) !== (meetingWindowEndsAt == null)) {
    return badTrip(res, "Enter both meeting-window times or leave both blank.");
  }
  if (
    meetingWindowStartsAt &&
    meetingWindowEndsAt &&
    (meetingWindowStartsAt < travelStartsAt ||
      meetingWindowEndsAt > travelEndsAt ||
      meetingWindowEndsAt <= meetingWindowStartsAt)
  ) {
    return badTrip(res, "The meeting window must fall within the trip.");
  }
  const traveler = await exec
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, travelerUserId), isNull(users.archivedAt)))
    .then((rows) => rows[0]);
  if (!traveler) return badTrip(res, "Choose an active team member.");
  const conferenceEventId = mergedText(body.conferenceEventId, current?.conferenceEventId);
  if (conferenceEventId && conferenceEventId !== current?.conferenceEventId) {
    const [event] = await exec.select({ status: conferenceEvents.status })
      .from(conferenceEvents).where(eq(conferenceEvents.id, conferenceEventId));
    if (!event || event.status === "cancelled") {
      return badTrip(res, "Choose an available conference event.");
    }
  }

  const outreachOrganizationId = mergedText(body.outreachOrganizationId, current?.outreachOrganizationId);
  if (outreachOrganizationId && outreachOrganizationId !== current?.outreachOrganizationId) {
    const [organization] = await exec.select({ id: organizations.id }).from(organizations).where(and(
      eq(organizations.id, outreachOrganizationId), isNull(organizations.archivedAt), eq(organizations.anonymous, false),
    ));
    if (!organization) return badTrip(res, "Choose an active organization for outreach.");
  }

  return {
    conferenceEventId,
    outreachOrganizationId,
    travelerUserId,
    travelStartsAt,
    travelEndsAt,
    meetingWindowStartsAt,
    meetingWindowEndsAt,
    title: mergedText(body.title, current?.title),
    destinationCity: mergedText(body.destinationCity, current?.destinationCity),
    destinationState: mergedText(
      body.destinationState,
      current?.destinationState,
    ),
    timeZone: requestedTimeZone,
    outboundTravelMinutes:
      body.outboundTravelMinutes === undefined
        ? (current?.outboundTravelMinutes ?? null)
        : body.outboundTravelMinutes,
    returnTravelMinutes:
      body.returnTravelMinutes === undefined
        ? (current?.returnTravelMinutes ?? null)
        : body.returnTravelMinutes,
    notes: mergedText(body.notes, current?.notes),
  };
}

function tripVisibleFilter(req: Parameters<typeof getAppUser>[0]): SQL {
  const user = getAppUser(req);
  return user?.role === "admin" ? sql`true` : isNull(tripPlans.archivedAt);
}

async function loadTrip(req: Parameters<typeof getAppUser>[0], id: string) {
  return db
    .select()
    .from(tripPlans)
    .where(and(eq(tripPlans.id, id), tripVisibleFilter(req)))
    .then((rows) => rows[0]);
}

async function loadTripEvents(trip: TripPlan, callerId: string) {
  return db
    .select(calendarEventSelection())
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.calendarUserId, trip.travelerUserId),
        calendarEventVisibleToCaller(callerId),
        lt(calendarEvents.startAt, trip.travelEndsAt),
        gt(
          sql`coalesce(${calendarEvents.endAt}, ${calendarEvents.startAt})`,
          trip.travelStartsAt,
        ),
      ),
    )
    .orderBy(asc(calendarEvents.startAt));
}

// A directory entry is evidence of registration. Only the recorded evidence
// describes how a person is connected to the selected edition.
function tripConferenceEvidence(
  trip: Pick<TripPlan, "conferenceEventId" | "outreachOrganizationId">,
  personId: SQLWrapper,
) {
  const { conferenceEventId: eventId, outreachOrganizationId } = trip;
  if (!eventId && !outreachOrganizationId) return sql<string | null>`null::text`;
  const organizer = outreachOrganizationId ? sql<string>`(
    select ${organizations.id} from ${organizations}
    where ${organizations.id} = ${outreachOrganizationId}
      and ${organizations.archivedAt} is null and not ${organizations.anonymous}
  )` : sql<string>`(
    select min(${organizations.id})
    from ${conferenceEvents}
    join ${conferenceTypes} on ${conferenceTypes.id} = ${conferenceEvents.conferenceTypeId}
    join ${organizations} on lower(trim(${organizations.name})) = lower(trim(${conferenceTypes.organizer}))
    where ${conferenceEvents.id} = ${eventId}
      and ${organizations.archivedAt} is null and not ${organizations.anonymous}
    having count(*) = 1
  )`;
  const organizerEvidence = outreachOrganizationId
    ? "Current affiliation with the linked organization"
    : "Current affiliation with the conference organizer";
  return sql<string | null>`coalesce((
    select case
      when ${conferenceAttendance.sourceType} = 'agenda_speaker' then 'Speaker on the conference agenda'
      when ${conferenceAttendance.registrationListed} then 'Listed in the conference directory'
      when ${conferenceAttendance.status} = 'confirmed' then 'Confirmed conference attendance'
      else 'Likely conference attendance'
    end
    from ${conferenceAttendance}
    where ${conferenceAttendance.conferenceEventId} = ${eventId}
      and ${conferenceAttendance.personId} = ${personId}
      and (${conferenceAttendance.registrationListed}
        or ${conferenceAttendance.sourceType} = 'agenda_speaker'
        or ${conferenceAttendance.status} in ('confirmed', 'likely'))
  ), case when exists (
    select 1 from ${peopleEntityRoles}
    where ${peopleEntityRoles.personId} = ${personId}
      and ${peopleEntityRoles.current} = 'current'
      and ${peopleEntityRoles.organizationId} = ${organizer}
  ) then ${organizerEvidence}::text end)`;
}

function newTripCandidate(tripId: string) {
  return sql`not exists (
    select 1 from ${tripVisitCandidates}
    where ${tripVisitCandidates.tripId} = ${tripId}
      and ${tripVisitCandidates.personId} = ${people.id}
  )`;
}

async function tripSummary(trip: TripPlan, callerId: string) {
  const events = (await loadTripEvents(trip, callerId)).filter(
    (event) => event.status !== "cancelled",
  );
  return { ...trip, ...tripAvailability(trip, events) };
}

export async function loadTripTravelMessages(trip: TripPlan, callerId: string, readOnly = false) {
  const gmailEvidence: {
    status: "available" | "partial" | "not_connected" | "refresh_failed" | "fetch_failed" | "not_mailbox_owner";
    message: string | null;
  } = { status: "available", message: null };
  function result<T>(messages: T[]) { return { messages, gmailEvidence }; }
  // Unmatched booking confirmations are inherently personal. Gmail-derived
  // travel facts are therefore visible only to the mailbox owner; teammates
  // can still see booking facts from calendar events allowed by the existing
  // calendar privacy rule.
  if (callerId !== trip.travelerUserId) {
    gmailEvidence.status = "not_mailbox_owner";
    gmailEvidence.message = "Gmail evidence is available only to the mailbox owner.";
    return result([]);
  }
  // Credential maintenance is allowed for machine readers, never CRM/sync writes.
  let grant: Awaited<ReturnType<typeof getValidGoogleAccessTokenForUser>> = null;
  if (readOnly) {
    try {
      grant = await getValidGoogleAccessTokenForUser(trip.travelerUserId, { readOnly: true });
    } catch {
      gmailEvidence.status = "refresh_failed";
      gmailEvidence.message = "Gmail evidence is unavailable because Google credential refresh failed; bookings use calendar evidence only.";
      return result([]);
    }
    if (!grant) {
      gmailEvidence.status = "not_connected";
      gmailEvidence.message = "Gmail evidence is unavailable because Google is not connected; bookings use calendar evidence only.";
      return result([]);
    }
  }
  const searchStart = new Date(
    trip.travelStartsAt.getTime() - 400 * 86_400_000,
  );
  const searchEnd = new Date(trip.travelEndsAt.getTime() + 2 * 86_400_000);
  const travelText = [
    "%flight%",
    "%airline%",
    "%boarding%",
    "%itinerary%",
    "%hotel%",
    "%lodging%",
    "%reservation%",
    "%booking%",
    "%check-in%",
    "%check in%",
    "%trip%",
  ];
  const candidateText = travelText.flatMap((pattern) => [
    ilike(emailMessages.subject, pattern),
    ilike(emailMessages.snippet, pattern),
    ilike(emailMessages.aiSummary, pattern),
  ]);
  const retainedMessages = await db
    .select({
      id: emailMessages.id,
      gmailMessageId: emailMessages.gmailMessageId,
      sentAt: emailMessages.sentAt,
      subject: emailMessages.subject,
      snippet: emailMessages.snippet,
      bodyText: emailMessages.bodyText,
      aiSummary: emailMessages.aiSummary,
      fromEmail: emailMessages.fromEmail,
    })
    .from(emailMessages)
    .where(
      and(
        eq(emailMessages.mailboxUserId, trip.travelerUserId),
        gte(emailMessages.sentAt, searchStart),
        lte(emailMessages.sentAt, searchEnd),
        or(...candidateText),
      ),
    )
    .orderBy(desc(emailMessages.sentAt))
    .limit(500);

  // The normal Gmail sync intentionally stores unmatched messages in a
  // metadata-only skip ledger. Booking confirmations usually come from an
  // airline or hotel rather than a CRM contact, so retrieve only the bounded,
  // travel-shaped candidates from Gmail for the mailbox owner. Their bodies
  // are used transiently and are not persisted.
  const skippedCandidates = await db
    .select({
      gmailMessageId: emailSyncSkip.gmailMessageId,
      subject: emailSyncSkip.subject,
      sentAt: emailSyncSkip.sentAt,
    })
    .from(emailSyncSkip)
    .where(
      and(
        eq(emailSyncSkip.mailboxUserId, trip.travelerUserId),
        gte(emailSyncSkip.sentAt, searchStart),
        lte(emailSyncSkip.sentAt, searchEnd),
        or(
          ...travelText.map((pattern) => ilike(emailSyncSkip.subject, pattern)),
        ),
      ),
    )
    .orderBy(desc(emailSyncSkip.sentAt))
    .limit(50);

  if (!skippedCandidates.length) return result(retainedMessages);

  try {
    grant ??= await getValidGoogleAccessTokenForUser(trip.travelerUserId);
    if (!grant) {
      gmailEvidence.status = "not_connected";
      gmailEvidence.message = "Gmail evidence is unavailable because Google is not connected.";
      return result(retainedMessages);
    }
    const accessToken = grant.accessToken;
    const retainedIds = new Set(
      retainedMessages.map((message) => message.gmailMessageId),
    );
    const fetched = await Promise.allSettled(
      skippedCandidates
        .filter((candidate) => !retainedIds.has(candidate.gmailMessageId))
        .map(async (candidate) => {
          const message = await getMessage(
            accessToken,
            candidate.gmailMessageId,
            "full",
          );
          const parts = extractMessageParts(message.payload);
          return {
            id: `gmail:${candidate.gmailMessageId}`,
            gmailMessageId: candidate.gmailMessageId,
            sentAt: candidate.sentAt,
            subject: getHeader(message.payload, "Subject") ?? candidate.subject,
            snippet: message.snippet ?? null,
            bodyText: parts.bodyText,
            aiSummary: null,
            fromEmail:
              parseAddressHeader(getHeader(message.payload, "From"))[0] ?? null,
          };
        }),
    );
    if (readOnly && fetched.some((result) => result.status === "rejected")) {
      const hasEvidence = retainedMessages.length > 0 ||
        fetched.some((result) => result.status === "fulfilled");
      gmailEvidence.status = hasEvidence ? "partial" : "fetch_failed";
      gmailEvidence.message = hasEvidence
        ? "Some Gmail evidence could not be loaded; available Gmail and calendar evidence are included, but bookings may be incomplete."
        : "Gmail evidence could not be loaded; bookings use calendar evidence only.";
      // Match the trip page: one deleted, inaccessible or transiently failing
      // message must not discard retained evidence or other successful reads.
    }
    return result([
      ...retainedMessages,
      ...fetched.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      ),
    ]);
  } catch (error) {
    gmailEvidence.status = "fetch_failed";
    gmailEvidence.message = "Gmail evidence could not be loaded; bookings may be incomplete.";
    logger.warn(
      { err: error, userId: trip.travelerUserId, tripId: trip.id },
      "Trip travel Gmail evidence lookup failed",
    );
    return result(retainedMessages);
  }
}

export async function loadTripDetail(
  req: Parameters<typeof getAppUser>[0],
  trip: TripPlan,
  options: { readOnly?: boolean } = {},
) {
  const caller = getAppUser(req)!;
  const viewer = getViewer(req);
  const events = await loadTripEvents(trip, caller.id);
  const { messages: travelMessages, gmailEvidence } = await loadTripTravelMessages(trip, caller.id, options.readOnly);
  const travelBookings = deriveTripTravelBookings(trip, [
    ...events.map((event) => ({
      id: event.id,
      source: "calendar" as const,
      title: event.summary,
      description: event.description,
      location: event.location,
      startAt: event.startAt,
      endAt: event.endAt,
      htmlLink: event.htmlLink,
      status: event.status,
    })),
    ...travelMessages.map((message) => ({
      id: message.id,
      source: "gmail" as const,
      title: message.subject,
      description: [message.snippet, message.aiSummary, message.bodyText]
        .filter(Boolean)
        .join("\n"),
      sentAt: message.sentAt,
      fromEmail: message.fromEmail,
      gmailMessageId: message.gmailMessageId,
    })),
  ]);
  const rows = await db
    .select({
      id: tripVisitCandidates.id,
      tripId: tripVisitCandidates.tripId,
      personId: tripVisitCandidates.personId,
      rank: tripVisitCandidates.rank,
      rationale: tripVisitCandidates.rationale,
      conferenceEvidence: tripConferenceEvidence(trip, tripVisitCandidates.personId),
      source: tripVisitCandidates.source,
      notes: tripVisitCandidates.notes,
      nextStep: tripVisitCandidates.nextStep,
      planningUpdatedByUserId: tripVisitCandidates.planningUpdatedByUserId,
      planningUpdatedAt: tripVisitCandidates.planningUpdatedAt,
      planningUpdatedByUserName: sql<string | null>`(
        select coalesce(nullif(u.display_name, ''), nullif(concat_ws(' ', u.first_name, u.last_name), ''), u.email)
        from ${users} u
        where u.id = ${tripVisitCandidates.planningUpdatedByUserId}
      )`,
      evidenceStatus: tripVisitCandidates.evidenceStatus,
      evidenceSummary: tripVisitCandidates.evidenceSummary,
      evidenceConfirmedTime: tripVisitCandidates.evidenceConfirmedTime,
      evidenceConfirmedAt: tripVisitCandidates.evidenceConfirmedAt,
      evidenceReviewedAt: tripVisitCandidates.evidenceReviewedAt,
      archivedAt: tripVisitCandidates.archivedAt,
      createdAt: tripVisitCandidates.createdAt,
      updatedAt: tripVisitCandidates.updatedAt,
      personName: sql<string>`coalesce(nullif(${people.fullName}, ''), nullif(concat_ws(' ', ${people.firstName}, ${people.lastName}), ''), 'Unnamed person')`,
      anonymous: people.anonymous,
      ownerUserId: people.ownerUserId,
      priority: people.priority,
      primaryEmail: sql<string | null>`(
        select e.email from ${emails} e
        where e.person_id = ${people.id}
        order by e.is_preferred desc, e.created_at asc
        limit 1
      )`,
      location: sql<string | null>`(
        select concat_ws(', ', nullif(a.city_name, ''), nullif(a.state_code, ''))
        from ${addresses} a
        where a.person_id = ${people.id}
        order by a.created_at asc
        limit 1
      )`,
    })
    .from(tripVisitCandidates)
    .innerJoin(people, eq(people.id, tripVisitCandidates.personId))
    .where(
      and(
        eq(tripVisitCandidates.tripId, trip.id),
        isNull(tripVisitCandidates.archivedAt),
      ),
    )
    .orderBy(asc(tripVisitCandidates.rank), asc(tripVisitCandidates.createdAt));

  const personIds = rows.map((row) => row.personId);
  const outreachStart = tripOutreachStart(trip);
  const outreachEnd = new Date(trip.travelEndsAt.getTime() + 86_400_000);
  const messages = personIds.length
    ? await db
        .select({
          id: emailMessages.id,
          gmailThreadId: emailMessages.gmailThreadId,
          direction: emailMessages.direction,
          fromEmail: emailMessages.fromEmail,
          toEmails: emailMessages.toEmails,
          sentAt: emailMessages.sentAt,
          subject: emailMessages.subject,
          snippet: emailMessages.snippet,
          bodyText: emailMessages.bodyText,
          aiSummary: emailMessages.aiSummary,
          matchedPersonIds: emailMessages.matchedPersonIds,
          createdAt: emailMessages.createdAt,
        })
        .from(emailMessages)
        .where(
          and(
            eq(emailMessages.mailboxUserId, trip.travelerUserId),
            or(
              eq(emailMessages.isPrivate, false),
              eq(emailMessages.mailboxUserId, caller.id),
            ),
            gte(emailMessages.sentAt, outreachStart),
            lte(emailMessages.sentAt, outreachEnd),
            sql`(${emailMessages.matchedPersonIds} && ARRAY[${sql.join(
              personIds.map((id) => sql`${id}`),
              sql`, `,
            )}]::text[]
              OR ${emailMessages.gmailThreadId} IN (
                SELECT trip_thread.gmail_thread_id FROM email_messages trip_thread
                WHERE trip_thread.mailbox_user_id = ${trip.travelerUserId}
                  AND trip_thread.sent_at >= ${outreachStart} AND trip_thread.sent_at <= ${outreachEnd}
                  AND trip_thread.matched_person_ids && ARRAY[${sql.join(
                    personIds.map((id) => sql`${id}`),
                    sql`, `,
                  )}]::text[]
              ))`,
          ),
        )
        .orderBy(asc(emailMessages.sentAt))
    : [];

  // The canonical bounce detector retains unmatched delivery failures in
  // the proposal ledger. Its private mailbox evidence is visible only to
  // the traveler; exact recipient and chronology tie it to this invitation.
  const bounceEvidence =
    caller.id === trip.travelerUserId && personIds.length
      ? await db
          .select({
            personId: emailProposals.targetPersonId,
            recipient: emailProposals.subjectEmail,
            occurredAt: emailProposals.emailSentAt,
            updatedAt: emailProposals.updatedAt,
            createdAt: emailProposals.createdAt,
          })
          .from(emailProposals)
          .where(
            and(
              eq(emailProposals.mailboxUserId, trip.travelerUserId),
              eq(emailProposals.kind, "bounce_invalid"),
              inArray(emailProposals.status, ["pending", "applied"]),
              inArray(emailProposals.targetPersonId, personIds),
              gte(emailProposals.emailSentAt, outreachStart),
              lte(emailProposals.emailSentAt, outreachEnd),
            ),
          )
      : [];

  const visits = rows.map((row) => {
    const personThreads = new Set(
      messages
        .filter((message) => message.matchedPersonIds?.includes(row.personId))
        .map((message) => message.gmailThreadId)
        .filter(Boolean),
    );
    const personMessages = messages.filter(
      (message) =>
        message.matchedPersonIds?.includes(row.personId) ||
        (message.gmailThreadId && personThreads.has(message.gmailThreadId)),
    );
    const invitation = personMessages
      .filter(
        (message) =>
          message.direction === "sent" &&
          looksLikeTripInvitation(message, trip.destinationCity),
      )
      .at(-1);
    const replies = invitation?.gmailThreadId
      ? personMessages.filter(
          (message) =>
            message.direction === "received" &&
            message.gmailThreadId === invitation.gmailThreadId &&
            message.sentAt > invitation.sentAt,
        )
      : [];
    const bounce = replies
      .filter(
        (message) =>
          isBounceSender(message.fromEmail) &&
          parseBounce(
            message.subject,
            message.bodyText ?? message.snippet,
            null,
          )?.isHard,
      )
      .at(-1);
    const response = replies
      .filter((message) => !isBounceSender(message.fromEmail))
      .at(-1);
    const personBounces = bounceEvidence.filter(
      (item) => item.personId === row.personId,
    );
    const detectedBounce = latestInvitationBounce(
      invitation,
      response?.sentAt,
      personBounces,
    );
    const bounced = Boolean(
      detectedBounce ||
      (bounce && (!response || bounce.sentAt > response.sentAt)),
    );
    const personEvents = events.filter(
      (event) =>
        event.status !== "cancelled" &&
        event.matchedPersonIds?.includes(row.personId),
    );
    const scheduled = personEvents[0];
    const latestEvidenceChange = [
      ...personMessages,
      ...personEvents,
      ...personBounces,
    ].reduce(
      (latest, evidence) =>
        Math.max(
          latest,
          "updatedAt" in evidence && evidence.updatedAt instanceof Date
            ? evidence.updatedAt.getTime()
            : evidence.createdAt.getTime(),
        ),
      0,
    );
    const evidenceReviewIsCurrent =
      !!row.evidenceReviewedAt &&
      latestEvidenceChange <= row.evidenceReviewedAt.getTime();
    return {
      id: row.id,
      tripId: row.tripId,
      personId: row.personId,
      personName:
        maskName(
          row.personName,
          { anonymous: row.anonymous, ownerUserId: row.ownerUserId },
          viewer,
        ) ?? "Unnamed person",
      primaryEmail: row.primaryEmail,
      location: row.location,
      priority: row.priority,
      rank: row.rank,
      rationale: row.rationale,
      conferenceEvidence: row.conferenceEvidence,
      source: row.source as "system_draft" | "manual",
      notes: row.notes,
      nextStep: row.nextStep,
      planningUpdatedByUserId: row.planningUpdatedByUserId,
      planningUpdatedByUserName: row.planningUpdatedByUserName,
      planningUpdatedAt: row.planningUpdatedAt,
      evidenceStatus: evidenceReviewIsCurrent
        ? (row.evidenceStatus as
            | "not_invited"
            | "invited"
            | "responded"
            | "confirmed"
            | "bounced"
            | null)
        : null,
      evidenceSummary: evidenceReviewIsCurrent ? row.evidenceSummary : null,
      evidenceConfirmedTime: evidenceReviewIsCurrent
        ? row.evidenceConfirmedTime
        : null,
      evidenceConfirmedAt: evidenceReviewIsCurrent
        ? row.evidenceConfirmedAt
        : null,
      evidenceReviewedAt: evidenceReviewIsCurrent
        ? row.evidenceReviewedAt
        : null,
      outreachStatus: bounced
        ? ("bounced" as const)
        : response
          ? ("responded" as const)
          : invitation
            ? ("invited" as const)
            : ("not_invited" as const),
      invitationSentAt: invitation?.sentAt ?? null,
      invitationMessageId: invitation?.id ?? null,
      respondedAt: response?.sentAt ?? null,
      responseMessageId: response?.id ?? null,
      scheduledEventId: scheduled?.id ?? null,
      scheduledAt: scheduled?.startAt ?? null,
      archivedAt: row.archivedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
  const comments = await db
    .select({
      id: tripPlanComments.id,
      tripId: tripPlanComments.tripId,
      authorUserId: tripPlanComments.authorUserId,
      authorName: sql<string>`coalesce(nullif(${users.displayName}, ''), nullif(concat_ws(' ', ${users.firstName}, ${users.lastName}), ''), ${users.email})`,
      body: tripPlanComments.body,
      createdAt: tripPlanComments.createdAt,
    })
    .from(tripPlanComments)
    .innerJoin(users, eq(users.id, tripPlanComments.authorUserId))
    .where(eq(tripPlanComments.tripId, trip.id))
    .orderBy(asc(tripPlanComments.createdAt));

  return {
    ...(await tripSummary(trip, caller.id)),
    visits,
    comments,
    calendarEvents: tripCalendarDisplayEvents(trip, events),
    travelBookings,
    gmailEvidence,
  };
}

router.get(
  "/trips",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListTripPlansQueryParams, req.query, res);
    if (!q) return;
    const caller = getAppUser(req)!;
    const filters: SQL[] = [];
    if (q.travelerUserId)
      filters.push(eq(tripPlans.travelerUserId, q.travelerUserId));
    if (q.startAfter)
      filters.push(gte(tripPlans.travelEndsAt, new Date(q.startAfter)));
    if (q.startBefore)
      filters.push(lte(tripPlans.travelStartsAt, new Date(q.startBefore)));
    if (
      !(
        caller.role === "admin" &&
        parseBoolQuery(req, "includeArchived") === true
      )
    ) {
      filters.push(isNull(tripPlans.archivedAt));
    }
    const rows = await db
      .select()
      .from(tripPlans)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(asc(tripPlans.travelStartsAt));
    res.json({
      data: await Promise.all(rows.map((row) => tripSummary(row, caller.id))),
    });
  }),
);

export async function createTripCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const user = canMutate(req, res);
    if (!user) return;
    const body = parseOrBadRequest(CreateTripPlanBody, req.body, res);
    if (!body) return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff") guardConnectorEdit(body);
      const values = await tripValues(body, res,undefined,tx);
      if(!values) return undefined;
      const [row]=await tx
      .insert(tripPlans)
      .values({ id: newId(), createdByUserId: user.id, ...values })
      .returning();
      await auditActivityMutation(tx,req,origin,"trip",undefined,row);
      return row;
    });
    if(!row) return;
    await requestCalendarRefresh([row.travelerUserId]);
    res.status(201).json(await tripSummary(row, user.id));
}
router.post("/trips",asyncHandler((req,res)=>activityCommandResponse(res,()=>createTripCommand(req,res))));

router.get(
  "/trips/:id",
  asyncHandler(async (req, res) => {
    const row = await loadTrip(req, paramId(req));
    if (!row) return notFound(res, "trip");
    res.json(await loadTripDetail(req, row));
  }),
);

export async function updateTripCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const user = canMutate(req, res);
    if (!user) return;
    const body = parseOrBadRequest(UpdateTripPlanBody, req.body, res);
    if (!body) return;
    const saved=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      const [current]=await tx.select().from(tripPlans).where(and(eq(tripPlans.id,paramId(req)),tripVisibleFilter(req))).for("update");
      if(!current || (origin==="chief-of-staff" && current.archivedAt)) throw new ActivityMutationError(404,"Trip not found.");
      if(origin==="chief-of-staff") guardConnectorEdit(body,current);
      const values=await tripValues(body,res,current,tx);
      if(!values) return undefined;
      const [row] = await tx
      .update(tripPlans)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(tripPlans.id, current.id))
      .returning();
      await auditActivityMutation(tx,req,origin,"trip",current,row);
      return {row,priorTraveler:current.travelerUserId};
    });
    if(!saved)return;
    const {row,priorTraveler}=saved;
    await requestCalendarRefresh([priorTraveler,row.travelerUserId]);
    res.json(await tripSummary(row, user.id));
}
router.patch("/trips/:id",asyncHandler((req,res)=>activityCommandResponse(res,()=>updateTripCommand(req,res))));

export async function archiveTripCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const user = canMutate(req, res);
    if (!user) return;
    const row=await db.transaction(async tx=>{
      await requireMutationActor(tx,req,origin);
      const [before]=await tx.select().from(tripPlans).where(and(eq(tripPlans.id,paramId(req)),isNull(tripPlans.archivedAt))).for("update");
      if(!before) return undefined;
      const [row] = await tx
      .update(tripPlans)
      .set({ archivedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(tripPlans.id, paramId(req)), isNull(tripPlans.archivedAt)))
      .returning();
      await auditActivityMutation(tx,req,origin,"trip",before,row,"archive");
      return row;
    });
    if (!row) return notFound(res, "trip");
    await requestCalendarRefresh([row.travelerUserId]);
    res.json(await tripSummary(row, user.id));
}
router.post("/trips/:id/archive",asyncHandler((req,res)=>activityCommandResponse(res,()=>archiveTripCommand(req,res))));

export async function restoreTripCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    if(origin!=="chief-of-staff" && !requireAdmin(req,res))return;
    const row=await db.transaction(async tx=>{
      const user=await requireMutationActor(tx,req,origin);
      if(origin==="chief-of-staff" && user.role!=="admin") throw new ActivityMutationError(403,"Trip restore requires an administrator, as in the CRM.");
      const [before]=await tx.select().from(tripPlans).where(eq(tripPlans.id,paramId(req))).for("update");
      if(!before) return undefined;
      const [row] = await tx
      .update(tripPlans)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(eq(tripPlans.id, paramId(req)))
      .returning();
      await auditActivityMutation(tx,req,origin,"trip",before,row,"unarchive");
      return row;
    });
    if (!row) return notFound(res, "trip");
    await requestCalendarRefresh([row.travelerUserId]);
    res.json(await tripSummary(row, getAppUser(req)!.id));
}
router.post("/trips/:id/unarchive",asyncHandler((req,res)=>activityCommandResponse(res,()=>restoreTripCommand(req,res))));

async function localTripCandidates(trip: TripPlan) {
  const locationFilters: SQL[] = [
    isNull(people.archivedAt),
    eq(people.deceased, false),
    eq(people.anonymous, false),
    newTripCandidate(trip.id),
    sql`lower(trim(${addresses.cityName})) = lower(trim(${trip.destinationCity}))`,
  ];
  if (trip.destinationState) {
    locationFilters.push(
      sql`lower(trim(${addresses.stateCode})) = lower(trim(${trip.destinationState}))`,
    );
  }
  const affiliatedOrganizationPriority = sql<string | null>`(
    select ${organizations.priority}::text
    from ${peopleEntityRoles}
    inner join ${organizations}
      on ${organizations.id} = ${peopleEntityRoles.organizationId}
    where ${peopleEntityRoles.personId} = ${people.id}
      and ${peopleEntityRoles.current} = 'current'
      and ${organizations.archivedAt} is null
      and ${organizations.priority} in ('top', 'high', 'medium')
    order by case ${organizations.priority}
      when 'top' then 0
      when 'high' then 1
      when 'medium' then 2
      else 3
    end
    limit 1
  )`;
  locationFilters.push(
    or(
      inArray(people.priority, ["top", "high", "medium"]),
      sql`${affiliatedOrganizationPriority} is not null`,
    )!,
  );
  const matches = await db
    .selectDistinctOn([people.id], {
      personId: people.id,
      personPriority: people.priority,
      organizationPriority: affiliatedOrganizationPriority,
      ownerUserId: people.ownerUserId,
    })
    .from(people)
    .innerJoin(addresses, eq(addresses.personId, people.id))
    .where(and(...locationFilters))
    .orderBy(people.id);
  const priorityOrder: Record<string, number> = {
    top: 0,
    high: 1,
    medium: 2,
  };
  const effectivePriority = (match: (typeof matches)[number]) =>
    [match.personPriority, match.organizationPriority]
      .filter((value): value is string => !!value && value !== "low")
      .sort(
        (a, b) =>
          (priorityOrder[a] ?? Number.MAX_SAFE_INTEGER) -
          (priorityOrder[b] ?? Number.MAX_SAFE_INTEGER),
      )[0];
  matches.sort(
    (a, b) =>
      (priorityOrder[effectivePriority(a) ?? ""] ?? 3) -
        (priorityOrder[effectivePriority(b) ?? ""] ?? 3) ||
      Number(b.ownerUserId === trip.travelerUserId) -
        Number(a.ownerUserId === trip.travelerUserId),
  );
  return matches.slice(0, 25).map((match) => ({
    personId: match.personId,
    rationale: `${effectivePriority(match)} priority; address matches ${trip.destinationCity}${trip.destinationState ? `, ${trip.destinationState}` : ""}.`,
  }));
}

async function conferenceTripCandidates(trip: TripPlan) {
  const evidence = tripConferenceEvidence(trip, people.id);
  return db.select({ personId: people.id, rationale: evidence }).from(people)
    .where(and(isNull(people.archivedAt), eq(people.deceased, false),
      eq(people.anonymous, false), newTripCandidate(trip.id), sql`${evidence} is not null`))
    .orderBy(
      sql`case ${people.priority} when 'top' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`,
      desc(sql`${people.ownerUserId} is not distinct from ${trip.travelerUserId}`),
      people.id,
    ).limit(25);
}

router.post(
  "/trips/:id/draft-visits",
  asyncHandler(async (req, res) => {
    if (!canMutate(req, res)) return;
    const trip = await loadTrip(req, paramId(req));
    if (!trip) return notFound(res, "trip");
    const query = parseOrBadRequest(DraftTripVisitsQueryParams, req.query, res);
    if (!query) return;
    const hasEventScope = Boolean(trip.conferenceEventId || trip.outreachOrganizationId);
    const scope = query.scope ?? (hasEventScope ? "conference" : "local");
    if (scope === "conference" && !hasEventScope) {
      res.status(409).json({ error: "conference_required", message: "Choose a conference event or outreach organization for this trip." });
      return;
    }
    if (scope === "local" && !trip.destinationCity) {
      res.status(409).json({
        error: "destination_required",
        message: "Add a destination city before suggesting local prospects.",
      });
      return;
    }
    const candidates = scope === "conference"
      ? await conferenceTripCandidates(trip)
      : await localTripCandidates(trip);
    if (candidates.length) {
      await db.transaction(async (tx) => {
        const [latest] = await tx.select().from(tripPlans)
          .where(eq(tripPlans.id, trip.id)).for("update");
        if (!latest || latest.archivedAt || latest.conferenceEventId !== trip.conferenceEventId ||
            latest.outreachOrganizationId !== trip.outreachOrganizationId ||
            latest.destinationCity !== trip.destinationCity || latest.destinationState !== trip.destinationState) return;
        const [{ value: maxRank } = { value: 0 }] = await tx
          .select({ value: max(tripVisitCandidates.rank) })
          .from(tripVisitCandidates)
          .where(eq(tripVisitCandidates.tripId, trip.id));
        await tx.insert(tripVisitCandidates).values(candidates.map((candidate, index) => ({
          ...candidate,
          id: newId(),
          tripId: trip.id,
          rank: Number(maxRank ?? 0) + index + 1,
          source: "system_draft",
        }))).onConflictDoNothing({ target: [tripVisitCandidates.tripId, tripVisitCandidates.personId] });
      });
    }
    res.json(await loadTripDetail(req, trip));
  }),
);

router.post(
  "/trips/:id/visits",
  asyncHandler(async (req, res) => {
    const user = canMutate(req, res);
    if (!user) return;
    const body = parseOrBadRequest(AddTripVisitBody, req.body, res);
    if (!body) return;
    const trip = await loadTrip(req, paramId(req));
    if (!trip) return notFound(res, "trip");
    const person = await db
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.id, body.personId), isNull(people.archivedAt)))
      .then((rows) => rows[0]);
    if (!person) return badTrip(res, "Choose an active person.");
    const existing = await db
      .select()
      .from(tripVisitCandidates)
      .where(
        and(
          eq(tripVisitCandidates.tripId, trip.id),
          eq(tripVisitCandidates.personId, body.personId),
        ),
      )
      .then((rows) => rows[0]);
    if (existing && !existing.archivedAt) {
      res.status(409).json({ error: "person_already_on_trip" });
      return;
    }
    let visitId = existing?.id;
    if (existing) {
      await db
        .update(tripVisitCandidates)
        .set({
          archivedAt: null,
          source: "manual",
          rank: body.rank ?? existing.rank,
          rationale: nullableText(body.rationale) ?? existing.rationale,
          notes: nullableText(body.notes) ?? existing.notes,
          nextStep: nullableText(body.nextStep) ?? existing.nextStep,
          planningUpdatedByUserId: user.id,
          planningUpdatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(tripVisitCandidates.id, existing.id));
    } else {
      const [{ value: maxRank } = { value: 0 }] = await db
        .select({ value: max(tripVisitCandidates.rank) })
        .from(tripVisitCandidates)
        .where(eq(tripVisitCandidates.tripId, trip.id));
      visitId = newId();
      await db.insert(tripVisitCandidates).values({
        id: visitId,
        tripId: trip.id,
        personId: body.personId,
        rank: body.rank ?? Number(maxRank ?? 0) + 1,
        source: "manual",
        rationale: nullableText(body.rationale),
        notes: nullableText(body.notes),
        nextStep: nullableText(body.nextStep),
        planningUpdatedByUserId: user.id,
        planningUpdatedAt: new Date(),
      });
    }
    const detail = await loadTripDetail(req, trip);
    res.status(201).json(detail.visits.find((visit) => visit.id === visitId));
  }),
);

router.patch(
  "/trips/:id/visits/:visitId",
  asyncHandler(async (req, res) => {
    const user = canMutate(req, res);
    if (!user) return;
    const body = parseOrBadRequest(UpdateTripVisitBody, req.body, res);
    if (!body) return;
    const trip = await loadTrip(req, paramId(req));
    if (!trip) return notFound(res, "trip");
    const [row] = await db
      .update(tripVisitCandidates)
      .set({
        ...(body.rank === undefined ? {} : { rank: body.rank }),
        ...(body.rationale === undefined
          ? {}
          : { rationale: nullableText(body.rationale) }),
        ...(body.notes === undefined
          ? {}
          : { notes: nullableText(body.notes) }),
        ...(body.nextStep === undefined
          ? {}
          : { nextStep: nullableText(body.nextStep) }),
        ...(body.notes === undefined && body.nextStep === undefined
          ? {}
          : {
              planningUpdatedByUserId: user.id,
              planningUpdatedAt: new Date(),
            }),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(tripVisitCandidates.id, routeParam(req.params.visitId)),
          eq(tripVisitCandidates.tripId, trip.id),
          isNull(tripVisitCandidates.archivedAt),
        ),
      )
      .returning();
    if (!row) return notFound(res, "trip visit");
    const detail = await loadTripDetail(req, trip);
    res.json(detail.visits.find((visit) => visit.id === row.id));
  }),
);

router.post(
  "/trips/:id/comments",
  asyncHandler(async (req, res) => {
    const user = canMutate(req, res);
    if (!user) return;
    const body = parseOrBadRequest(CreateTripCommentBody, req.body, res);
    if (!body) return;
    const trip = await loadTrip(req, paramId(req));
    if (!trip) return notFound(res, "trip");
    const commentBody = body.body.trim();
    if (!commentBody) return badTrip(res, "Comment cannot be blank.");
    const [comment] = await db
      .insert(tripPlanComments)
      .values({
        id: newId(),
        tripId: trip.id,
        authorUserId: user.id,
        body: commentBody,
      })
      .returning();
    res.status(201).json({
      ...comment,
      authorName:
        user.displayName ??
        ([user.firstName, user.lastName].filter(Boolean).join(" ") ||
          user.email),
    });
  }),
);

router.post(
  "/trips/:id/visits/:visitId/archive",
  asyncHandler(async (req, res) => {
    if (!canMutate(req, res)) return;
    const [row] = await db
      .update(tripVisitCandidates)
      .set({ archivedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(tripVisitCandidates.id, routeParam(req.params.visitId)),
          eq(tripVisitCandidates.tripId, paramId(req)),
          isNull(tripVisitCandidates.archivedAt),
        ),
      )
      .returning({ id: tripVisitCandidates.id });
    if (!row) return notFound(res, "trip visit");
    res.status(204).end();
  }),
);

router.post(
  "/trips/:id/visits/:visitId/refresh-evidence",
  asyncHandler(async (req, res) => {
    if (!canMutate(req, res)) return;
    const trip = await loadTrip(req, paramId(req));
    if (!trip) return notFound(res, "trip");
    const visitId = routeParam(req.params.visitId);
    const visit = await db
      .select({
        id: tripVisitCandidates.id,
        personId: tripVisitCandidates.personId,
        personName: sql<string>`coalesce(nullif(${people.fullName}, ''), nullif(concat_ws(' ', ${people.firstName}, ${people.lastName}), ''), 'Unnamed person')`,
        anonymous: people.anonymous,
        ownerUserId: people.ownerUserId,
      })
      .from(tripVisitCandidates)
      .innerJoin(people, eq(people.id, tripVisitCandidates.personId))
      .where(
        and(
          eq(tripVisitCandidates.id, visitId),
          eq(tripVisitCandidates.tripId, trip.id),
          isNull(tripVisitCandidates.archivedAt),
        ),
      )
      .then((rows) => rows[0]);
    if (!visit) return notFound(res, "trip visit");
    const caller = getAppUser(req)!;
    const personName =
      maskName(
        visit.personName,
        { anonymous: visit.anonymous, ownerUserId: visit.ownerUserId },
        getViewer(req),
      ) ?? "Unnamed person";
    const outreachStart = tripOutreachStart(trip);
    const outreachEnd = new Date(trip.travelEndsAt.getTime() + 86_400_000);
    // Record the evidence snapshot boundary before reading. If a sync inserts
    // or updates anything while the AI call is running, loadTripDetail will
    // treat this review as stale instead of letting it overwrite newer facts.
    const evidenceSnapshotAt = new Date();
    const latestMessages = await db
      .select({
        id: emailMessages.id,
        gmailMessageId: emailMessages.gmailMessageId,
        direction: emailMessages.direction,
        sentAt: emailMessages.sentAt,
        subject: emailMessages.subject,
        snippet: emailMessages.snippet,
        bodyText: emailMessages.bodyText,
        aiSummary: emailMessages.aiSummary,
      })
      .from(emailMessages)
      .where(
        and(
          eq(emailMessages.mailboxUserId, trip.travelerUserId),
          or(
            eq(emailMessages.isPrivate, false),
            eq(emailMessages.mailboxUserId, caller.id),
          ),
          gte(emailMessages.sentAt, outreachStart),
          lte(emailMessages.sentAt, outreachEnd),
          sql`${emailMessages.matchedPersonIds} @> ARRAY[${visit.personId}]::text[]`,
        ),
      )
      .orderBy(desc(emailMessages.sentAt))
      .limit(30);
    let liveMessages: VisitEvidenceMessage[] = [];
    try {
      liveMessages = await loadLiveVisitGmailEvidence({
        trip,
        callerId: caller.id,
        personId: visit.personId,
        outreachStart,
        outreachEnd,
      });
    } catch (error) {
      logger.warn(
        { err: error, tripId: trip.id, visitId },
        "Live trip-visit Gmail evidence lookup failed; using synced evidence",
      );
    }
    const messagesByGmailId = new Map<string, VisitEvidenceMessage>();
    for (const message of [...latestMessages, ...liveMessages]) {
      messagesByGmailId.set(message.gmailMessageId ?? message.id, message);
    }
    const reviewMessages = [...messagesByGmailId.values()]
      .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
      .slice(-30);
    const matchingEvents = (await loadTripEvents(trip, caller.id))
      .filter(
        (event) =>
          event.status !== "cancelled" &&
          event.matchedPersonIds?.includes(visit.personId),
      )
      .map((event) => ({
        id: event.id,
        summary: event.summary,
        description: event.description,
        location: event.location,
        startAt: event.startAt,
        endAt: event.endAt,
        status: event.status,
      }));
    const review = await reviewTripVisitEvidence({
      trip,
      personName,
      messages: reviewMessages,
      calendarEvents: matchingEvents,
    });
    const updatedAt = new Date();
    await db
      .update(tripVisitCandidates)
      .set({
        evidenceStatus: review.status,
        evidenceSummary: review.summary,
        evidenceConfirmedTime: review.confirmedTime,
        evidenceConfirmedAt: review.confirmedAt
          ? new Date(review.confirmedAt)
          : null,
        evidenceReviewedAt: evidenceSnapshotAt,
        updatedAt,
      })
      .where(eq(tripVisitCandidates.id, visit.id));

    const refreshedDetail = await loadTripDetail(req, trip);
    const refreshedVisit = refreshedDetail.visits.find(
      (row) => row.id === visitId,
    );
    if (!refreshedVisit) return notFound(res, "trip visit");
    res.json(refreshedVisit);
  }),
);

export default router;
