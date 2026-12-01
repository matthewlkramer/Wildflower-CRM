import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetTripPlanQueryKey,
  getListTripPlansQueryKey,
  useArchiveTripPlan,
  useArchiveTripVisit,
  useCreateTripPlan,
  useCreateTripComment,
  useDraftTripVisits,
  useGetCurrentUser,
  useGetTripPlan,
  useListTripPlans,
  useListUsers,
  useListConferenceEvents,
  useGetOrganization,
  getListConferenceEventsQueryKey,
  getGetOrganizationQueryKey,
  useRefreshTripVisitEvidence,
  useUnarchiveTripPlan,
  useUpdateTripPlan,
  useUpdateTripVisit,
  type CreateTripPlanBody,
  type TripPlanDetail,
  type TripPlanSummary,
  type TripVisit,
  type UpdateTripPlanBody,
} from "@workspace/api-client-react";
import {
  Archive,
  CalendarDays,
  Eye,
  EyeOff,
  ExternalLink,
  Hotel,
  MapPin,
  MessageSquare,
  Pencil,
  Plane,
  Plus,
  RotateCcw,
  Sparkles,
  UserRound,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { ContactPicker, type PickedContact } from "@/components/meeting-notes-panel";
import { userDisplayName } from "@/components/user-picker";
import { AddPeopleToTripDialog } from "@/components/trip-add-people-dialog";
import { TripVisitActions } from "@/components/trip-visit-actions";
import {
  formatTripDate,
  formatTripDateTime,
  inferTripTimeZone,
  toZonedInput,
  TRIP_TIME_ZONES,
  tripTimeZoneAbbreviation,
  zonedInputToIso,
} from "@/lib/trip-time-zone";

type CalendarDisplayEvent = Pick<
  TripPlanDetail["calendarEvents"][number],
  "id" | "status" | "summary" | "description" | "gcalCalendarId" | "gcalEventId" | "tripDisplay"
>;

export function tripCalendarEventKey(event: CalendarDisplayEvent): string {
  return `${event.gcalCalendarId}:${event.gcalEventId}`;
}

export function getTripCalendarDisplay<T extends CalendarDisplayEvent>(
  events: readonly T[],
  manuallyHiddenEventIds: readonly string[],
  showHidden: boolean,
  manuallyShownEventIds: readonly string[] = [],
) {
  const manuallyHidden = new Set(manuallyHiddenEventIds);
  const manuallyShown = new Set(manuallyShownEventIds);
  const displayEvents = events
    .filter((event) => event.status !== "cancelled")
    .map((event) => {
      const birthday = event.tripDisplay === "birthday";
      const manuallyHiddenEvent =
        manuallyHidden.has(tripCalendarEventKey(event)) ||
        manuallyHidden.has(event.id);
      return {
        event,
        birthday,
        manuallyHidden: manuallyHiddenEvent,
        hidden: manuallyHiddenEvent ||
          (event.tripDisplay !== "relevant" && !manuallyShown.has(tripCalendarEventKey(event))),
      };
    });

  return {
    hiddenCount: displayEvents.filter((item) => item.hidden).length,
    events: showHidden
      ? displayEvents
      : displayEvents.filter((item) => !item.hidden),
  };
}

function whenLabel(
  start: string,
  end: string | null | undefined,
  timeZone: string,
) {
  return `${formatTripDateTime(start, timeZone)}${end ? ` – ${formatTripDateTime(end, timeZone)}` : ""}`;
}

function tripLabel(trip: TripPlanSummary) {
  return (
    trip.title?.trim() || trip.destinationCity?.trim() || "Destination TBD"
  );
}

function bookingDateLabel(
  start: string | null | undefined,
  end: string | null | undefined,
  timeZone: string,
) {
  if (!start) return null;
  return whenLabel(start, end, timeZone);
}

export function groupTripTravelBookings(
  bookings: TripPlanDetail["travelBookings"],
) {
  return {
    flights: bookings.filter((booking) => booking.kind === "flight"),
    hotels: bookings.filter((booking) => booking.kind === "hotel"),
  };
}

function TravelBookingSummary({ trip }: { trip: TripPlanDetail }) {
  const { flights, hotels } = groupTripTravelBookings(trip.travelBookings);
  const BookingRows = ({
    bookings,
  }: {
    bookings: TripPlanDetail["travelBookings"];
  }) => (
    <div className="space-y-2">
      {bookings.map((booking) => (
        <div
          key={`${booking.source}-${booking.sourceId}`}
          className="rounded-md border bg-background/70 p-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-medium">{booking.title}</p>
              {booking.provider &&
              !booking.title
                .toLowerCase()
                .includes(booking.provider.toLowerCase()) ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {booking.provider}
                </p>
              ) : null}
              {bookingDateLabel(
                booking.startAt,
                booking.endAt,
                trip.timeZone,
              ) ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {bookingDateLabel(
                    booking.startAt,
                    booking.endAt,
                    trip.timeZone,
                  )}
                  {booking.location ? ` · ${booking.location}` : ""}
                </p>
              ) : null}
              {booking.confirmationNumber ? (
                <p className="mt-1 text-xs">
                  Confirmation {booking.confirmationNumber}
                </p>
              ) : null}
            </div>
            <div className="flex items-center gap-1">
              <Badge variant="secondary">
                {booking.source === "calendar" ? "Calendar" : "Gmail"}
              </Badge>
              {booking.sourceUrl ? (
                <Button asChild variant="ghost" size="icon">
                  <a
                    href={booking.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open ${booking.title}`}
                  >
                    <ExternalLink className="h-4 w-4" />
                  </a>
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <div className="rounded-md bg-muted p-3 text-sm">
        <div className="mb-2 flex items-center gap-2">
          <Plane className="h-4 w-4" />
          <p className="text-xs font-medium text-muted-foreground">Flights</p>
        </div>
        {flights.length ? (
          <BookingRows bookings={flights} />
        ) : (
          <Badge variant="outline">No flights</Badge>
        )}
      </div>
      <div className="rounded-md bg-muted p-3 text-sm">
        <div className="mb-2 flex items-center gap-2">
          <Hotel className="h-4 w-4" />
          <p className="text-xs font-medium text-muted-foreground">Hotel</p>
        </div>
        {hotels.length ? (
          <BookingRows bookings={hotels} />
        ) : (
          <Badge variant="outline">No hotel booked</Badge>
        )}
      </div>
    </div>
  );
}

export function filterTripsByTraveler(
  trips: readonly TripPlanSummary[],
  travelerUserId: string,
) {
  return travelerUserId === "all"
    ? [...trips]
    : trips.filter((trip) => trip.travelerUserId === travelerUserId);
}

export type TripFormState = {
  travelerUserId: string;
  title: string;
  destinationCity: string;
  conferenceEventId?: string;
  outreachOrganizationId?: string;
  destinationState: string;
  timeZone: string;
  availableStartsAt: string;
  availableEndsAt: string;
  notes: string;
};

function initialTripForm(trip?: TripPlanSummary): TripFormState {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  tomorrow.setHours(9, 0, 0, 0);
  const nextDay = new Date(tomorrow.getTime() + 24 * 60 * 60 * 1000);
  nextDay.setHours(18, 0, 0, 0);
  const timeZone = trip?.timeZone ?? inferTripTimeZone(trip?.destinationState);
  return {
    travelerUserId: trip?.travelerUserId ?? "",
    title: trip?.title ?? "",
    destinationCity: trip?.destinationCity ?? "",
    conferenceEventId: trip?.conferenceEventId ?? "",
    outreachOrganizationId: trip?.outreachOrganizationId ?? "",
    destinationState: trip?.destinationState ?? "",
    timeZone,
    availableStartsAt: trip
      ? toZonedInput(
          trip.meetingWindowStartsAt ?? trip.travelStartsAt,
          timeZone,
        )
      : toZonedInput(tomorrow.toISOString(), timeZone),
    availableEndsAt: trip
      ? toZonedInput(trip.meetingWindowEndsAt ?? trip.travelEndsAt, timeZone)
      : toZonedInput(nextDay.toISOString(), timeZone),
    notes: trip?.notes ?? "",
  };
}

function tripErrorDescription(error: unknown) {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: unknown }).data;
    if (data && typeof data === "object" && "message" in data) {
      const message = (data as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    }
  }
  return error instanceof Error ? error.message : "Please try again.";
}

export function buildTripData(
  form: TripFormState,
): CreateTripPlanBody | UpdateTripPlanBody {
  return {
    travelerUserId: form.travelerUserId,
    title: form.title.trim() || null,
    destinationCity: form.destinationCity.trim() || null,
    conferenceEventId: form.conferenceEventId === undefined ? undefined : form.conferenceEventId || null,
    outreachOrganizationId: form.outreachOrganizationId === undefined ? undefined : form.outreachOrganizationId || null,
    destinationState: form.destinationState.trim() || null,
    timeZone: form.timeZone,
    // The API retains these field names for compatibility, but the product has
    // one authoritative window: the time the traveler is available.
    travelStartsAt: zonedInputToIso(form.availableStartsAt, form.timeZone),
    travelEndsAt: zonedInputToIso(form.availableEndsAt, form.timeZone),
    meetingWindowStartsAt: null,
    meetingWindowEndsAt: null,
    outboundTravelMinutes: null,
    returnTravelMinutes: null,
    notes: form.notes.trim() || null,
  };
}

function TripFormDialog({
  open,
  onOpenChange,
  trip,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trip?: TripPlanSummary;
  onSaved: (trip: TripPlanSummary) => void;
}) {
  const { data: users } = useListUsers();
  const { toast } = useToast();
  const [form, setForm] = useState(() => initialTripForm(trip));
  const conferences = useListConferenceEvents(undefined, {
    query: { queryKey: getListConferenceEventsQueryKey(), enabled: open },
  });
  const [organizationLabel, setOrganizationLabel] = useState("");
  const organizationId = form.outreachOrganizationId ?? "";
  const outreachOrganization = useGetOrganization(organizationId, {
    query: {
      queryKey: getGetOrganizationQueryKey(organizationId),
      enabled: open && Boolean(organizationId) && !organizationLabel,
    },
  });
  const conferenceOptions = conferences.data?.filter((event) =>
    event.status !== "cancelled" || event.id === form.conferenceEventId,
  ) ?? [];
  useEffect(() => {
    if (open) {
      setForm(initialTripForm(trip));
      setOrganizationLabel("");
    }
  }, [open, trip]);
  const create = useCreateTripPlan({
    mutation: {
      onSuccess: onSaved,
      onError: (error: unknown) =>
        toast({
          title: "Trip could not be created",
          description: tripErrorDescription(error),
          variant: "destructive",
        }),
    },
  });
  const update = useUpdateTripPlan({
    mutation: {
      onSuccess: onSaved,
      onError: (error: unknown) =>
        toast({
          title: "Trip could not be updated",
          description: tripErrorDescription(error),
          variant: "destructive",
        }),
    },
  });
  const save = () => {
    if (
      !form.travelerUserId ||
      !form.availableStartsAt ||
      !form.availableEndsAt
    ) {
      toast({
        title: "Choose a traveler and enter the available time window.",
        variant: "destructive",
      });
      return;
    }
    if (
      new Date(zonedInputToIso(form.availableEndsAt, form.timeZone)) <=
      new Date(zonedInputToIso(form.availableStartsAt, form.timeZone))
    ) {
      toast({
        title: "Available until must be after available from.",
        variant: "destructive",
      });
      return;
    }
    const data = buildTripData(form);
    if (trip) update.mutate({ id: trip.id, data });
    else create.mutate({ data: data as CreateTripPlanBody });
  };
  const pending = create.isPending || update.isPending;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{trip ? "Edit trip" : "Add a trip"}</DialogTitle>
          <DialogDescription>
            A destination is optional. Enter the one window when the traveler is
            available for meetings.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 py-2 sm:grid-cols-2">
          <div className="space-y-2 sm:col-span-2">
            <Label>Traveler</Label>
            <Select
              value={form.travelerUserId}
              onValueChange={(value) =>
                setForm({ ...form, travelerUserId: value })
              }
            >
              <SelectTrigger data-testid="trip-traveler">
                <SelectValue placeholder="Choose a team member" />
              </SelectTrigger>
              <SelectContent>
                {(users ?? []).map((user) => (
                  <SelectItem key={user.id} value={user.id}>
                    {userDisplayName(user)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="trip-title">Trip name (optional)</Label>
            <Input
              id="trip-title"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="Boston relationship-building trip"
            />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="trip-conference">Conference event (optional)</Label>
            <select
              id="trip-conference"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              value={form.conferenceEventId ?? ""}
              disabled={conferences.isLoading || conferences.isError}
              onChange={(event) => setForm({ ...form, conferenceEventId: event.target.value })}
            >
              <option value="">No linked conference</option>
              {form.conferenceEventId && !conferenceOptions.some((event) => event.id === form.conferenceEventId) && (
                <option value={form.conferenceEventId}>Linked conference</option>
              )}
              {conferenceOptions.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.nameOverride || event.conferenceTypeName} ({event.year})
                </option>
              ))}
            </select>
            {conferences.isError && (
              <Button type="button" variant="ghost" size="sm" onClick={() => void conferences.refetch()}>
                Retry loading conference events
              </Button>
            )}
          </div>
          <div className="space-y-2 sm:col-span-2">
            <div className="text-sm font-medium">Outreach organization (optional)</div>
            <ContactPicker
              kinds={["organization"]}
              value={organizationId ? {
                kind: "organization", id: organizationId,
                label: organizationLabel || outreachOrganization.data?.name || "Linked organization",
              } : null}
              onChange={(value: PickedContact | null) => {
                setOrganizationLabel(value?.label ?? "");
                setForm({ ...form, outreachOrganizationId: value?.id ?? "" });
              }}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="trip-city">Destination city (optional)</Label>
            <Input
              id="trip-city"
              value={form.destinationCity}
              onChange={(e) =>
                setForm({ ...form, destinationCity: e.target.value })
              }
              placeholder="Boston"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="trip-state">State / region (optional)</Label>
            <Input
              id="trip-state"
              value={form.destinationState}
              onChange={(e) =>
                setForm({
                  ...form,
                  destinationState: e.target.value,
                  timeZone: inferTripTimeZone(e.target.value, form.timeZone),
                })
              }
              placeholder="MA"
            />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label>Trip time zone</Label>
            <Select
              value={form.timeZone}
              onValueChange={(value) => setForm({ ...form, timeZone: value })}
            >
              <SelectTrigger data-testid="trip-time-zone">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRIP_TIME_ZONES.map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              All trip and meeting times are shown in this time zone.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="trip-start">
              Available from (
              {TRIP_TIME_ZONES.find(
                ([value]) => value === form.timeZone,
              )?.[1] ?? form.timeZone}
              )
            </Label>
            <Input
              id="trip-start"
              type="datetime-local"
              value={form.availableStartsAt}
              onChange={(e) =>
                setForm({ ...form, availableStartsAt: e.target.value })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="trip-end">
              Available until (
              {TRIP_TIME_ZONES.find(
                ([value]) => value === form.timeZone,
              )?.[1] ?? form.timeZone}
              )
            </Label>
            <Input
              id="trip-end"
              type="datetime-local"
              value={form.availableEndsAt}
              onChange={(e) =>
                setForm({ ...form, availableEndsAt: e.target.value })
              }
            />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="trip-notes">Team scratchpad</Label>
            <Textarea
              id="trip-notes"
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder="Travel constraints, goals, lodging, or context…"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} disabled={pending}>
            {pending ? "Saving…" : "Save trip"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditVisitDialog({
  tripId,
  visit,
  open,
  onOpenChange,
  onSaved,
}: {
  tripId: string;
  visit: TripVisit;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [rank, setRank] = useState(String(visit.rank));
  const [rationale, setRationale] = useState(visit.rationale ?? "");
  const [notes, setNotes] = useState(visit.notes ?? "");
  const [nextStep, setNextStep] = useState(visit.nextStep ?? "");
  useEffect(() => {
    if (open) {
      setRank(String(visit.rank));
      setRationale(visit.rationale ?? "");
      setNotes(visit.notes ?? "");
      setNextStep(visit.nextStep ?? "");
    }
  }, [open, visit]);
  const update = useUpdateTripVisit({
    mutation: {
      onSuccess: () => {
        onSaved();
        onOpenChange(false);
      },
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Refine {visit.personName}</DialogTitle>
          <DialogDescription>
            Change their order or add team judgment to the system draft.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label>Priority order</Label>
            <Input
              type="number"
              min={1}
              value={rank}
              onChange={(e) => setRank(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Why visit</Label>
            <Textarea
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Planning notes</Label>
            <Textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`trip-visit-next-step-${visit.id}`}>
              Next step
            </Label>
            <Textarea
              id={`trip-visit-next-step-${visit.id}`}
              value={nextStep}
              onChange={(e) => setNextStep(e.target.value)}
              placeholder="Who will do what next?"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={update.isPending}
            onClick={() =>
              update.mutate({
                id: tripId,
                visitId: visit.id,
                data: {
                  rank: Math.max(1, Number(rank) || 1),
                  rationale: rationale.trim() || null,
                  notes: notes.trim() || null,
                  nextStep: nextStep.trim() || null,
                },
              })
            }
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OutreachBadge({ visit }: { visit: TripVisit }) {
  const status = visit.evidenceStatus ?? visit.outreachStatus;
  if (status === "bounced") return <Badge variant="destructive">Bounced</Badge>;
  if (status === "confirmed")
    return <Badge className="bg-blue-700">Confirmed</Badge>;
  if (status === "responded")
    return <Badge className="bg-emerald-700">Responded</Badge>;
  if (status === "invited")
    return <Badge variant="secondary">Invitation sent</Badge>;
  return <Badge variant="outline">Not invited</Badge>;
}

// The reviewed status can supersede an unrelated older message. Do not show
// dates from the raw keyword match beside that reviewed conclusion; the
// review summary is the evidence in that state.
export function showRawOutreachDates(
  visit: Pick<TripVisit, "evidenceStatus">,
): boolean {
  return visit.evidenceStatus == null;
}

function VisitRow({
  tripId,
  visit,
  onChanged,
  timeZone,
  timeZoneReference,
}: {
  tripId: string;
  visit: TripVisit;
  onChanged: () => void;
  timeZone: string;
  timeZoneReference: string;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const { toast } = useToast();
  const archive = useArchiveTripVisit({
    mutation: {
      onSuccess: () => {
        toast({
          title: `${visit.personName} marked unavailable`,
          description: "They have been hidden from this trip’s visit list.",
        });
        onChanged();
      },
      onError: (error: unknown) => {
        toast({
          title: "Could not mark this person unavailable",
          description: error instanceof Error ? error.message : String(error),
          variant: "destructive",
        });
      },
    },
  });
  const refreshEvidence = useRefreshTripVisitEvidence();
  return (
    <div
      className="rounded-lg border p-4"
      data-testid={`trip-visit-${visit.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{visit.personName}</span>
            {visit.priority ? (
              <Badge variant="outline">{visit.priority} priority</Badge>
            ) : null}
            <Badge
              variant={
                visit.source === "system_draft" ? "secondary" : "outline"
              }
            >
              {visit.source === "system_draft"
                ? "Suggested"
                : visit.planningUpdatedByUserName
                  ? `Added by ${visit.planningUpdatedByUserName}`
                  : "Added manually"}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {visit.location ||
              visit.primaryEmail ||
              "No city or email recorded"}
          </p>
        </div>
        <TripVisitActions
          visit={visit}
          onEdit={() => setEditOpen(true)}
          onUpdateEvidence={async () => {
            const refreshedVisit = await refreshEvidence.mutateAsync({
              id: tripId,
              visitId: visit.id,
            });
            onChanged();
            return refreshedVisit;
          }}
          onUnavailable={() =>
            archive.mutate({ id: tripId, visitId: visit.id })
          }
          unavailablePending={archive.isPending}
          timeZone={timeZone}
        />
      </div>
      {visit.rationale && <p className="mt-3 text-sm">{visit.rationale}</p>}
      {visit.conferenceEvidence && visit.conferenceEvidence !== visit.rationale && (
        <p className="mt-1 text-sm text-muted-foreground">{visit.conferenceEvidence}</p>
      )}
      {visit.notes ? (
        <div className="mt-2 rounded bg-muted px-3 py-2 text-sm">
          <p className="text-xs font-medium text-muted-foreground">Notes</p>
          <p>{visit.notes}</p>
        </div>
      ) : null}
      {visit.nextStep ? (
        <div className="mt-2 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-sm">
          <p className="text-xs font-medium text-blue-800">Next step</p>
          <p>{visit.nextStep}</p>
        </div>
      ) : null}
      {visit.evidenceSummary ? (
        <div className="mt-2 rounded border border-violet-200 bg-violet-50 px-3 py-2 text-sm">
          <p className="text-xs font-medium text-violet-800">
            Latest Gmail &amp; Calendar review
          </p>
          <p>{visit.evidenceSummary}</p>
          {visit.evidenceReviewedAt ? (
            <p className="mt-1 text-xs text-muted-foreground">
              Reviewed {new Date(visit.evidenceReviewedAt).toLocaleString()}
            </p>
          ) : null}
        </div>
      ) : null}
      {visit.planningUpdatedByUserName && visit.planningUpdatedAt ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Updated by {visit.planningUpdatedByUserName} ·{" "}
          {new Date(visit.planningUpdatedAt).toLocaleString()}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <OutreachBadge visit={visit} />
        {showRawOutreachDates(visit) && visit.invitationSentAt ? (
          <span>
            Sent {new Date(visit.invitationSentAt).toLocaleDateString()}
          </span>
        ) : null}
        {showRawOutreachDates(visit) && visit.respondedAt ? (
          <span>
            · Reply {new Date(visit.respondedAt).toLocaleDateString()}
          </span>
        ) : null}
        {visit.evidenceStatus === "confirmed" &&
        (visit.evidenceConfirmedTime || visit.evidenceConfirmedAt) ? (
          <Badge className="bg-blue-700">
            Confirmed{" "}
            {visit.evidenceConfirmedAt
              ? formatTripDateTime(visit.evidenceConfirmedAt, timeZone)
              : `${visit.evidenceConfirmedTime} (${tripTimeZoneAbbreviation(
                  timeZone,
                  timeZoneReference,
                )})`}
          </Badge>
        ) : visit.scheduledAt ? (
          <Badge className="bg-blue-700">
            Scheduled {formatTripDateTime(visit.scheduledAt, timeZone)}
          </Badge>
        ) : null}
      </div>
      <EditVisitDialog
        tripId={tripId}
        visit={visit}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSaved={onChanged}
      />
    </div>
  );
}

function Schedule({ trip }: { trip: TripPlanDetail }) {
  const hiddenStorageKey = `wildflower.trip-planner.${trip.id}.hidden-events`;
  const shownStorageKey = `wildflower.trip-planner.${trip.id}.shown-events`;
  const [manuallyShownEventIds, setManuallyShownEventIds] = useState<string[]>(() => {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(shownStorageKey) ?? "[]");
      return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
  const [manuallyHiddenEventIds, setManuallyHiddenEventIds] = useState<
    string[]
  >(() => {
    try {
      const stored = window.localStorage.getItem(hiddenStorageKey);
      const parsed: unknown = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  const [showHidden, setShowHidden] = useState(false);
  const calendarDisplay = useMemo(
    () =>
      getTripCalendarDisplay(
        trip.calendarEvents,
        manuallyHiddenEventIds,
        showHidden,
        manuallyShownEventIds,
      ),
    [manuallyHiddenEventIds, manuallyShownEventIds, showHidden, trip.calendarEvents],
  );
  const grouped = useMemo(() => {
    const groups = new Map<string, (typeof calendarDisplay.events)[number][]>();
    for (const item of calendarDisplay.events) {
      const { event } = item;
      const key = new Intl.DateTimeFormat(undefined, {
        timeZone: trip.timeZone,
        weekday: "long",
        month: "long",
        day: "numeric",
      }).format(new Date(event.startAt));
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    return [...groups.entries()];
  }, [calendarDisplay.events, trip.timeZone]);
  const calendarBookings = useMemo(
    () =>
      new Map(
        trip.travelBookings
          .filter((booking) => booking.source === "calendar")
          .map((booking) => [booking.sourceId, booking]),
      ),
    [trip.travelBookings],
  );
  const gmailScheduleBookings = useMemo(
    () =>
      trip.travelBookings
        .filter((booking) => booking.source === "gmail" && !!booking.startAt)
        .sort((a, b) => (a.startAt ?? "").localeCompare(b.startAt ?? "")),
    [trip.travelBookings],
  );
  const setEventHidden = (event: CalendarDisplayEvent, hidden: boolean) => {
    setManuallyShownEventIds((current) => {
      const key = tripCalendarEventKey(event);
      const next = hidden ? current.filter((id) => id !== key) : [...new Set([...current, key])];
      try { window.localStorage.setItem(shownStorageKey, JSON.stringify(next)); } catch {
        // The choice still works for this view when browser storage is unavailable.
      }
      return next;
    });
    setManuallyHiddenEventIds((current) => {
      const key = tripCalendarEventKey(event);
      const next = hidden
        ? [...new Set([...current, key])]
        : current.filter((id) => id !== key && id !== event.id);
      try {
        window.localStorage.setItem(hiddenStorageKey, JSON.stringify(next));
      } catch {
        // Hiding still works for this view when browser storage is unavailable.
      }
      return next;
    });
  };
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-lg">
            <CalendarDays className="h-5 w-5" />
            Travel-day calendar
          </CardTitle>
          {calendarDisplay.hiddenCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowHidden((current) => !current)}
            >
              {showHidden ? (
                <EyeOff className="mr-2 h-4 w-4" />
              ) : (
                <Eye className="mr-2 h-4 w-4" />
              )}
              {showHidden
                ? "Hide hidden events"
                : `Show hidden (${calendarDisplay.hiddenCount})`}
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {gmailScheduleBookings.length ? (
          <div>
            <h3 className="mb-2 text-sm font-semibold">
              Travel bookings from Gmail
            </h3>
            <div className="space-y-2 border-l-2 border-primary/30 pl-4">
              {gmailScheduleBookings.map((booking) => (
                <div
                  key={`gmail-${booking.sourceId}`}
                  className="rounded-md border bg-background p-3"
                >
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    {booking.kind === "flight" ? (
                      <Plane className="h-4 w-4" />
                    ) : (
                      <Hotel className="h-4 w-4" />
                    )}
                    {booking.title}
                    <Badge variant="secondary">
                      {booking.kind === "flight" ? "Flight" : "Hotel"}
                    </Badge>
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {bookingDateLabel(
                      booking.startAt,
                      booking.endAt,
                      trip.timeZone,
                    )}
                    {booking.location ? ` · ${booking.location}` : ""}
                    {booking.confirmationNumber
                      ? ` · Confirmation ${booking.confirmationNumber}`
                      : ""}
                  </p>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {grouped.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {calendarDisplay.hiddenCount > 0
              ? "All calendar events in these travel dates are hidden from this view."
              : "No synced CRM calendar events fall inside the travel dates yet."}
          </p>
        ) : (
          grouped.map(([day, events]) => (
            <div key={day}>
              <h3 className="mb-2 text-sm font-semibold">{day}</h3>
              <div className="space-y-2 border-l-2 border-primary/30 pl-4">
                {events.map(({ event, birthday, manuallyHidden, hidden }) => {
                  const travelBooking = calendarBookings.get(event.id);
                  return (
                    <div
                      key={event.id}
                      className={`rounded-md border bg-background p-3 ${
                        hidden ? "opacity-60" : ""
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="font-medium">
                            {event.summary || "Untitled event"}
                            {travelBooking ? (
                              <Badge variant="secondary" className="ml-2">
                                {travelBooking.kind === "flight" ? (
                                  <Plane className="mr-1 h-3 w-3" />
                                ) : (
                                  <Hotel className="mr-1 h-3 w-3" />
                                )}
                                {travelBooking.kind === "flight"
                                  ? "Flight"
                                  : "Hotel"}
                              </Badge>
                            ) : null}
                            {event.transparency === "transparent" ? (
                              <Badge variant="outline" className="ml-2">
                                Free
                              </Badge>
                            ) : null}
                            {manuallyHidden ? (
                              <Badge variant="secondary" className="ml-2">Hidden by you</Badge>
                            ) : hidden ? (
                              <Badge variant="secondary" className="ml-2">
                                {birthday ? "Birthday" : "Other event"} · hidden automatically
                              </Badge>
                            ) : null}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {whenLabel(
                              event.startAt,
                              event.endAt,
                              trip.timeZone,
                            )}
                            {event.location ? ` · ${event.location}` : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setEventHidden(event, !hidden)}
                            >
                              {hidden ? (
                                <Eye className="mr-2 h-4 w-4" />
                              ) : (
                                <EyeOff className="mr-2 h-4 w-4" />
                              )}
                              {hidden ? "Restore" : "Hide"}
                            </Button>
                          {event.htmlLink ? (
                            <Button asChild variant="ghost" size="icon">
                              <a
                                href={event.htmlLink}
                                target="_blank"
                                rel="noreferrer"
                                aria-label="Open in Google Calendar"
                              >
                                <ExternalLink className="h-4 w-4" />
                              </a>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
        <p className="text-xs text-muted-foreground">
          Trip-date sync includes events from the traveler’s primary calendar.
          Unmatched personal events default to private, and events marked free
          do not reduce estimated availability. Hiding an event only cleans up
          this trip view; it does not change Google Calendar or the availability
          estimate. Travel bookings, destination-city events and CRM meetings are
          shown initially. Use Show hidden and Restore for other events. Suspected
          phishing notifications are excluded.
        </p>
      </CardContent>
    </Card>
  );
}

function TripDiscussion({
  trip,
  onChanged,
}: {
  trip: TripPlanDetail;
  onChanged: () => void;
}) {
  const [body, setBody] = useState("");
  const { toast } = useToast();
  const createComment = useCreateTripComment({
    mutation: {
      onSuccess: () => {
        setBody("");
        onChanged();
      },
      onError: (error: unknown) => {
        toast({
          title: "Comment could not be added",
          description: error instanceof Error ? error.message : String(error),
          variant: "destructive",
        });
      },
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <MessageSquare className="h-5 w-5" />
          Team discussion
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {trip.comments.length ? (
          <div className="space-y-3">
            {trip.comments.map((comment) => (
              <div key={comment.id} className="rounded-md border p-3">
                <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {comment.authorName}
                  </span>
                  <span>{new Date(comment.createdAt).toLocaleString()}</span>
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm">
                  {comment.body}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No comments yet.</p>
        )}
        <div className="space-y-2">
          <Label htmlFor={`trip-comment-${trip.id}`}>New comment</Label>
          <Textarea
            id={`trip-comment-${trip.id}`}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder="Add a comment for the team…"
          />
          <Button
            disabled={!body.trim() || createComment.isPending}
            onClick={() =>
              createComment.mutate({ id: trip.id, data: { body: body.trim() } })
            }
          >
            Add comment
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function TripDetailPanel({
  tripId,
  onHide,
}: {
  tripId: string;
  onHide?: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [editOpen, setEditOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [showNearby, setShowNearby] = useState(false);
  const detail = useGetTripPlan(tripId);
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: getGetTripPlanQueryKey(tripId) });
    queryClient.invalidateQueries({ queryKey: getListTripPlansQueryKey() });
  };
  const draft = useDraftTripVisits({
    mutation: {
      onSuccess: (updated, variables) => {
        if (variables.params?.scope === "local") setShowNearby(true);
        const added = Math.max(
          0,
          updated.visits.length - (detail.data?.visits.length ?? 0),
        );
        refresh();
        toast({
          title:
            added > 0
              ? `${added} outreach ${added === 1 ? "suggestion" : "suggestions"} added`
              : "No new outreach suggestions",
          description:
            added > 0
              ? "Review the suggested people in the visit list."
              : variables.params?.scope === "conference"
                ? "No additional people had recorded evidence for this event or linked organization."
                : "Local suggestions require a matching city and medium, high, or top solicitation priority.",
        });
      },
      onError: (error) =>
        toast({
          title: "Outreach could not be suggested",
          description: tripErrorDescription(error),
          variant: "destructive",
        }),
    },
  });
  const trip = detail.data;
  if (detail.isLoading)
    return (
      <Card>
        <CardContent className="p-6 text-sm text-muted-foreground">
          Loading trip plan…
        </CardContent>
      </Card>
    );
  if (!trip)
    return (
      <Card>
        <CardContent className="p-6 text-sm text-destructive">
          This trip could not be loaded.
        </CardContent>
      </Card>
    );
  const hasEventScope = Boolean(trip.conferenceEventId || trip.outreachOrganizationId);
  const nearby = hasEventScope ? trip.visits.filter((visit) =>
    visit.source === "system_draft" && !visit.conferenceEvidence &&
    !visit.planningUpdatedAt && !visit.notes && !visit.nextStep &&
    !visit.evidenceReviewedAt && visit.outreachStatus === "not_invited",
  ) : [];
  const nearbyIds = new Set(nearby.map((visit) => visit.id));
  const visibleVisits = trip.visits.filter((visit) => showNearby || !nearbyIds.has(visit.id));
  return (
    <div className="space-y-5">
      <Card>
        <CardContent className="p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-2xl font-serif font-bold">
                {tripLabel(trip)}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {whenLabel(
                  trip.travelStartsAt,
                  trip.travelEndsAt,
                  trip.timeZone,
                )}
              </p>
              <p className="mt-1 flex items-center gap-1 text-sm">
                <MapPin className="h-4 w-4" />
                {[trip.destinationCity, trip.destinationState]
                  .filter(Boolean)
                  .join(", ") || "Destination not planned yet"}
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setEditOpen(true)}>
                <Pencil className="mr-2 h-4 w-4" />
                Edit
              </Button>
              {onHide && (
                <Button variant="ghost" onClick={onHide}>
                  <EyeOff className="mr-2 h-4 w-4" />
                  Hide completed trip
                </Button>
              )}
            </div>
          </div>
          {trip.notes ? (
            <div className="mt-4 rounded-md bg-muted p-3 text-sm">
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                Team scratchpad
              </p>
              <p className="whitespace-pre-wrap">{trip.notes}</p>
            </div>
          ) : null}
          <TravelBookingSummary trip={trip} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-lg">
                <UserRound className="h-5 w-5" />
                Priority people to visit
              </CardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                The system watches synced email and calendar evidence for each
                person.
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setAddOpen(true)}>
                <Plus className="mr-2 h-4 w-4" />
                Add person
              </Button>
              {hasEventScope && (
                <Button
                  disabled={draft.isPending}
                  onClick={() => draft.mutate({ id: trip.id, params: { scope: "conference" } })}
                >
                  <Sparkles className="mr-2 h-4 w-4" />
                  {draft.isPending ? "Finding suggestions…" : trip.conferenceEventId ? "Suggest conference contacts" : "Suggest organization contacts"}
                </Button>
              )}
              <Button
                variant={hasEventScope ? "outline" : "default"}
                disabled={!trip.destinationCity || draft.isPending}
                onClick={() => draft.mutate({ id: trip.id, params: { scope: "local" } })}
              >
                Suggest local prospects
              </Button>
            </div>
          </div>
          {!trip.destinationCity && (
            <p className="text-xs text-muted-foreground">
              Add a destination city to suggest local prospects.
            </p>
          )}
          {nearby.length > 0 && (
            <Button type="button" size="sm" variant="ghost" className="w-fit"
              aria-expanded={showNearby} onClick={() => setShowNearby(!showNearby)}>
              {showNearby ? "Hide" : "Show"} local suggestions ({nearby.length})
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {visibleVisits.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Add someone manually or suggest people for this trip.
            </p>
          ) : (
            visibleVisits.map((visit) => (
              <VisitRow
                key={visit.id}
                tripId={trip.id}
                visit={visit}
                onChanged={refresh}
                timeZone={trip.timeZone}
                timeZoneReference={trip.travelStartsAt}
              />
            ))
          )}
        </CardContent>
      </Card>
      <TripDiscussion trip={trip} onChanged={refresh} />
      <Schedule key={trip.id} trip={trip} />
      <TripFormDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        trip={trip}
        onSaved={() => {
          setEditOpen(false);
          refresh();
        }}
      />
      <AddPeopleToTripDialog
        tripId={trip.id}
        open={addOpen}
        onOpenChange={setAddOpen}
        onSaved={refresh}
      />
    </div>
  );
}

type TripPeriod = "upcoming" | "past" | "archived";

export function tripPeriod(
  trip: Pick<TripPlanSummary, "archivedAt" | "travelEndsAt">,
  now: number,
): TripPeriod {
  if (trip.archivedAt) return "archived";
  return Date.parse(trip.travelEndsAt) < now ? "past" : "upcoming";
}

export default function TripPlannerPage() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: viewer } = useGetCurrentUser();
  const isAdmin = viewer?.role === "admin";
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<TripPlanSummary | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [travelerFilter, setTravelerFilter] = useState("all");
  const [period, setPeriod] = useState<TripPeriod>("upcoming");
  const [now] = useState(Date.now);
  const { data: users } = useListUsers();
  const usersById = useMemo(
    () =>
      new Map((users ?? []).map((user) => [user.id, userDisplayName(user)])),
    [users],
  );
  const trips = useListTripPlans(
    isAdmin && period === "archived" ? { includeArchived: true } : undefined,
  );
  const filteredTrips = filterTripsByTraveler(
    trips.data?.data ?? [],
    travelerFilter,
  ).filter((trip) => tripPeriod(trip, now) === period);
  if (period === "past" || period === "archived") filteredTrips.reverse();
  const selectedTrip =
    period === "archived"
      ? undefined
      : (filteredTrips.find((trip) => trip.id === selectedId) ??
        filteredTrips[0]);
  const refreshAfterChange = (trip: TripPlanSummary) => {
    queryClient.invalidateQueries({ queryKey: getListTripPlansQueryKey() });
    queryClient.invalidateQueries({
      queryKey: getGetTripPlanQueryKey(trip.id),
    });
  };
  const archive = useArchiveTripPlan({
    mutation: {
      onSuccess: (trip) => {
        refreshAfterChange(trip);
        toast({ title: "Trip archived" });
      },
      onError: () =>
        toast({ title: "Could not archive trip", variant: "destructive" }),
    },
  });
  const unarchive = useUnarchiveTripPlan({
    mutation: {
      onSuccess: (trip) => {
        refreshAfterChange(trip);
        setPeriod(tripPeriod(trip, now));
        setSelectedId(trip.id);
        toast({ title: "Trip restored" });
      },
      onError: () =>
        toast({ title: "Could not restore trip", variant: "destructive" }),
    },
  });
  const onSaved = (trip: TripPlanSummary) => {
    setCreateOpen(false);
    setTravelerFilter(trip.travelerUserId);
    setPeriod(tripPeriod(trip, now));
    setSelectedId(trip.id);
    queryClient.invalidateQueries({ queryKey: getListTripPlansQueryKey() });
  };
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <Plane className="h-7 w-7 text-primary" />
          <div>
            <h1 className="text-3xl font-serif font-bold">Trip Planner</h1>
            <p className="text-sm text-muted-foreground">
              Plan team travel, prioritize visits, monitor outreach, and see the
              synced schedule.
            </p>
          </div>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="mr-2 h-4 w-4" />
          Add trip
        </Button>
      </div>
      <div className="grid gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
        <Card className="h-fit">
          <CardHeader className="space-y-3">
            <CardTitle className="text-base">Trips</CardTitle>
            <div
              role="group"
              aria-label="Trip dates"
              className="flex flex-wrap gap-1"
            >
              {(
                [
                  "upcoming",
                  "past",
                  ...(isAdmin ? ["archived"] : []),
                ] as TripPeriod[]
              ).map((view) => (
                <Button
                  key={view}
                  size="sm"
                  variant={period === view ? "secondary" : "ghost"}
                  className="capitalize"
                  aria-pressed={period === view}
                  onClick={() => {
                    setPeriod(view);
                    setSelectedId(null);
                  }}
                >
                  {view}
                </Button>
              ))}
            </div>
            <Select value={travelerFilter} onValueChange={setTravelerFilter}>
              <SelectTrigger aria-label="Filter trips by team member">
                <SelectValue placeholder="All team members" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All team members</SelectItem>
                {(users ?? []).map((user) => (
                  <SelectItem key={user.id} value={user.id}>
                    {userDisplayName(user)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </CardHeader>
          <CardContent className="space-y-2">
            {trips.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : null}
            {filteredTrips.map((trip) => (
              <div
                key={trip.id}
                className={`flex items-start justify-between gap-1 rounded-lg border p-3 ${selectedTrip?.id === trip.id ? "border-primary bg-primary/5" : ""}`}
              >
                <div className="min-w-0">
                  <p className="font-medium">{tripLabel(trip)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {usersById.get(trip.travelerUserId) ?? "Team member"}
                  </p>
                  {trip.destinationCity ? (
                    <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                      <MapPin className="h-3 w-3 shrink-0" />
                      {[trip.destinationCity, trip.destinationState]
                        .filter(Boolean)
                        .join(", ")}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {formatTripDate(trip.travelStartsAt, trip.timeZone)} –{" "}
                    {formatTripDate(trip.travelEndsAt, trip.timeZone)}
                  </p>
                </div>
                <div className="flex shrink-0">
                  {period === "archived" ? (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      title="Restore trip"
                      aria-label={`Restore ${tripLabel(trip)}`}
                      disabled={unarchive.isPending}
                      onClick={() => unarchive.mutate({ id: trip.id })}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        title="Open trip"
                        aria-label={`Open ${tripLabel(trip)}`}
                        aria-pressed={selectedTrip?.id === trip.id}
                        onClick={() => setSelectedId(trip.id)}
                      >
                        <ExternalLink className="h-4 w-4" />
                      </Button>
                      {viewer && viewer.role !== "read_only" && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          title="Archive trip"
                          aria-label={`Archive ${tripLabel(trip)}`}
                          disabled={archive.isPending}
                          onClick={() => setArchiveTarget(trip)}
                        >
                          <Archive className="h-4 w-4" />
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
            {!trips.isLoading && filteredTrips.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No {period} trips.
              </p>
            ) : null}
          </CardContent>
        </Card>
        {selectedTrip ? (
          <TripDetailPanel
            key={selectedTrip.id}
            tripId={selectedTrip.id}
            onHide={
              period === "past"
                ? () => {
                    setPeriod("upcoming");
                    setSelectedId(null);
                  }
                : undefined
            }
          />
        ) : (
          <Card>
            <CardContent className="flex min-h-64 flex-col items-center justify-center gap-3 p-8 text-center">
              <Plane className="h-10 w-10 text-muted-foreground" />
              <p className="font-medium">
                {period === "archived"
                  ? "Restore an archived trip to open it."
                  : `No ${period} trip selected.`}
              </p>
              {period === "upcoming" && (
                <Button onClick={() => setCreateOpen(true)}>Add trip</Button>
              )}
            </CardContent>
          </Card>
        )}
      </div>
      <TripFormDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSaved={onSaved}
      />
      <AlertDialog
        open={!!archiveTarget}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Archive {archiveTarget ? tripLabel(archiveTarget) : "trip"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The trip will move to Archived. A CRM administrator can restore
              it. Completed trips are already available under Past.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep trip</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (archiveTarget) archive.mutate({ id: archiveTarget.id });
              }}
            >
              Archive trip
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
