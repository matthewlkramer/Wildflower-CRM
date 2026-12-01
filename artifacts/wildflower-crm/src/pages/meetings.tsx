import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useDismissCalendarEventNotes,
  getListCalendarEventsQueryKey,
  useListCalendarEvents,
  useListUsers,
  useGetCurrentUser,
  type CalendarEvent,
} from "@workspace/api-client-react";
import { userDisplayName } from "@/components/user-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertTriangle,
  CalendarCheck2,
  CheckCircle2,
  ExternalLink,
  NotebookPen,
  MessageSquareOff,
  ListX,
} from "lucide-react";
import {
  nextStepsNotNeeded,
  useDismissNextSteps,
} from "@/lib/dashboard-review-api";
import { useBrowserPreference } from "@/hooks/use-browser-preference";
import { useToast } from "@/hooks/use-toast";
import { MeetingAttendeeLine } from "@/components/meeting-attendee-line";
import { MeetingInclusionReviewAction } from "@/components/meeting-inclusion-review-action";

export const MEETING_HISTORY_DAYS = 60;

export function meetingHistoryStart(now: Date) {
  return new Date(
    now.getTime() - MEETING_HISTORY_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
}

export function shouldShowNoNotesAction(
  event: Pick<CalendarEvent, "hasMeetingNotes">,
): boolean {
  return !event.hasMeetingNotes;
}

export function shouldShowNoNextStepsAction(
  event: Pick<CalendarEvent, "hasNextSteps" | "nextStepsNotNeeded">,
): boolean {
  return !event.hasNextSteps && !nextStepsNotNeeded(event);
}

export function meetingStaffNames(
  event: Pick<
    CalendarEvent,
    "attendeeEmails" | "organizerEmail" | "calendarUserId"
  >,
  team: Array<{
    id: string;
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    displayName?: string | null;
  }>,
): string {
  const participantEmails = new Set(
    [...(event.attendeeEmails ?? []), event.organizerEmail]
      .filter((email): email is string => Boolean(email?.trim()))
      .map((email) => email.trim().toLowerCase()),
  );
  const names = team
    .filter(
      (member) =>
        member.id === event.calendarUserId ||
        participantEmails.has(member.email.trim().toLowerCase()),
    )
    .map((member) => {
      const display = member.displayName?.trim();
      if (display) return display;
      const full = [member.firstName, member.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();
      return full || member.email;
    })
    .filter((name, index, all) => Boolean(name) && all.indexOf(name) === index);
  return names.join(", ");
}

function meetingDate(event: CalendarEvent): string {
  const start = new Date(event.startAt);
  const end = event.endAt ? new Date(event.endAt) : null;
  const date = start.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const startTime = start.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const endTime = end?.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${date} · ${startTime}${endTime ? `–${endTime}` : ""}`;
}

export type MeetingStatusLabel =
  | "archived"
  | "complete"
  | "upcoming"
  | "notes-missing"
  | "next-steps-missing"
  | "both-missing";

/**
 * Status for the Meetings badge. "Not needed" flags resolve their own
 * requirement only; they never imply notes or tasks exist.
 */
export function meetingStatusLabel(
  event: Pick<
    CalendarEvent,
    | "inclusionReviewPending"
    | "hasMeetingNotes"
    | "hasNextSteps"
    | "notesNotNeeded"
    | "nextStepsNotNeeded"
  >,
  future: boolean,
): MeetingStatusLabel {
  if (event.inclusionReviewPending) return "archived";
  if (future && !event.hasMeetingNotes && !event.hasNextSteps) return "upcoming";
  const notesMissing = !event.hasMeetingNotes && event.notesNotNeeded !== true;
  const stepsMissing = !event.hasNextSteps && !nextStepsNotNeeded(event);
  if (notesMissing && stepsMissing) return "both-missing";
  if (notesMissing) return "notes-missing";
  if (stepsMissing) return "next-steps-missing";
  return "complete";
}

/** Text for the resolved badge: names only what actually exists. */
export function meetingResolvedText(
  event: Pick<
    CalendarEvent,
    "hasMeetingNotes" | "hasNextSteps" | "notesNotNeeded" | "nextStepsNotNeeded"
  >,
): string {
  const notes = event.hasMeetingNotes ? "Notes" : "No notes needed";
  const steps = event.hasNextSteps ? "next steps" : "no next steps needed";
  return `${notes} · ${steps}`;
}

function StatusBadge({
  event,
  future,
}: {
  event: CalendarEvent;
  future: boolean;
}) {
  const status = meetingStatusLabel(event, future);
  if (status === "archived") return <Badge variant="secondary">Archived by rule</Badge>;
  if (status === "upcoming") return <Badge variant="secondary">Upcoming</Badge>;
  if (status === "complete") {
    const real = event.hasMeetingNotes && event.hasNextSteps;
    return (
      <Badge
        className={real ? "gap-1 bg-emerald-700" : "gap-1"}
        variant={real ? "default" : "secondary"}
        data-testid={`badge-meeting-status-${event.id}`}
      >
        <CheckCircle2 className="h-3 w-3" />{" "}
        {real ? "Notes + next steps" : meetingResolvedText(event)}
      </Badge>
    );
  }
  if (status === "next-steps-missing") {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-amber-400 text-amber-700 dark:text-amber-300"
        data-testid={`badge-meeting-status-${event.id}`}
      >
        <AlertTriangle className="h-3 w-3" /> Next steps missing
      </Badge>
    );
  }
  return (
    <Badge
      variant="destructive"
      className="gap-1"
      data-testid={`badge-meeting-status-${event.id}`}
    >
      <AlertTriangle className="h-3 w-3" />{" "}
      {status === "both-missing" ? "Notes + next steps missing" : "Notes missing"}
    </Badge>
  );
}

function MeetingRow({
  event,
  future,
  staffNames,
  dismissing,
  onNoNotes,
  canEdit = true,
  dismissingNextSteps = false,
  onNoNextSteps,
}: {
  event: CalendarEvent;
  future: boolean;
  staffNames: string;
  dismissing: boolean;
  onNoNotes: () => void;
  canEdit?: boolean;
  dismissingNextSteps?: boolean;
  onNoNextSteps?: () => void;
}) {
  const title = event.summary?.trim() || "(no title)";

  return (
    <div className="flex flex-col gap-3 border-b px-4 py-4 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium">{title}</h3>
          <StatusBadge event={event} future={future} />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {meetingDate(event)} · {staffNames || "Unknown team member"}
        </p>
        <MeetingAttendeeLine event={event} />
        {event.location ? (
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {event.location}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <MeetingInclusionReviewAction event={event} />
        {event.htmlLink ? (
          <Button asChild variant="outline" size="sm">
            <a href={event.htmlLink} target="_blank" rel="noreferrer">
              <ExternalLink className="mr-1 h-3.5 w-3.5" /> Calendar
            </a>
          </Button>
        ) : null}
        {!future && canEdit && onNoNextSteps && shouldShowNoNextStepsAction(event) ? (
          <Button
            variant="outline"
            size="sm"
            onClick={onNoNextSteps}
            disabled={dismissingNextSteps}
            data-testid={`button-no-next-steps-${event.id}`}
          >
            <ListX className="mr-1 h-3.5 w-3.5" />
            {dismissingNextSteps ? "Saving…" : "No next steps"}
          </Button>
        ) : null}
        {canEdit && shouldShowNoNotesAction(event) ? (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={onNoNotes}
              disabled={dismissing}
              data-testid={`button-no-notes-${event.id}`}
            >
              <MessageSquareOff className="mr-1 h-3.5 w-3.5" />
              {dismissing ? "Removing…" : "No notes"}
            </Button>
            <Button asChild size="sm">
              <Link href={`/meetings/${event.id}`}>
                <NotebookPen className="mr-1 h-3.5 w-3.5" /> Open meeting
              </Link>
            </Button>
          </>
        ) : (
          <Button asChild size="sm">
            <Link href={`/meetings/${event.id}`}>
              <NotebookPen className="mr-1 h-3.5 w-3.5" /> Open meeting
            </Link>
          </Button>
        )}
      </div>
    </div>
  );
}

export default function MeetingsPage() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [tab, setTab] = useState("history");
  const [reviewPage, setReviewPage] = useState(1);
  const [search, setSearch] = useState("");
  const { data: viewer } = useGetCurrentUser();
  const [ownerId, setOwnerId] = useBrowserPreference(
    viewer?.id,
    "meetings-owner",
    "all",
  );
  const now = useMemo(() => new Date(), []);
  const nowIso = now.toISOString();
  const historyStart = meetingHistoryStart(now);
  const { data: users } = useListUsers();
  const shared = {
    search: search.trim() || undefined,
    calendarUserId: ownerId === "all" ? undefined : ownerId,
    excludeNotesNotNeeded: true,
    crmMatchedOnly: true,
    limit: 500,
  };
  const future = useListCalendarEvents(
    { ...shared, startAfter: nowIso, order: "asc" },
    {
      query: {
        queryKey: getListCalendarEventsQueryKey({
          ...shared,
          startAfter: nowIso,
          order: "asc",
        }),
      },
    },
  );
  const history = useListCalendarEvents(
    {
      ...shared,
      startAfter: historyStart,
      startBefore: nowIso,
      order: "desc",
    },
    {
      query: {
        queryKey: getListCalendarEventsQueryKey({
          ...shared,
          startAfter: historyStart,
          startBefore: nowIso,
          order: "desc",
        }),
      },
    },
  );
  const reviewParams = {
      search: search.trim() || undefined,
      calendarUserId: ownerId === "all" ? undefined : ownerId,
      inclusionReviewOnly: true,
      limit: 100,
      page: reviewPage,
      order: "desc" as const,
    };
  const review = useListCalendarEvents(
    reviewParams,
    { query: { enabled: tab === "review", queryKey: getListCalendarEventsQueryKey(reviewParams) } },
  );
  const dismissNotes = useDismissCalendarEventNotes({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: getListCalendarEventsQueryKey(),
        });
      },
      onError: () => {
        toast({
          title: "Meeting could not be removed",
          description: "Please try the No notes action again.",
          variant: "destructive",
        });
      },
    },
  });
  const dismissNextSteps = useDismissNextSteps({
    onError: () =>
      toast({
        title: "Could not mark No next steps",
        description: "Please try the No next steps action again.",
        variant: "destructive",
      }),
  });
  const futureRows = (future.data?.data ?? []).filter(
    (event) => event.status !== "cancelled",
  );
  const historyRows = (history.data?.data ?? []).filter(
    (event) => event.status !== "cancelled",
  );
  const missingNotes = historyRows.filter(
    (event) => !event.hasMeetingNotes,
  ).length;
  const missingNextSteps = historyRows.filter(
    (event) => event.hasMeetingNotes && !event.hasNextSteps,
  ).length;

  const rows = tab === "review" ? review.data?.data ?? [] : tab === "future" ? futureRows : historyRows;
  const loading = tab === "review" ? review.isLoading : tab === "future" ? future.isLoading : history.isLoading;
  const failed = tab === "review" ? review.isError : tab === "future" ? future.isError : history.isError;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <CalendarCheck2 className="h-6 w-6 text-primary" />
        <div>
          <h1 className="text-3xl font-serif font-bold">Meetings</h1>
          <p className="text-sm text-muted-foreground">
            Upcoming and past meetings, with follow-up gaps called out clearly.
          </p>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardContent className="p-5">
            <div className="text-xs uppercase text-muted-foreground">
              Upcoming
            </div>
            <div className="mt-1 text-2xl font-semibold">
              {futureRows.length}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-5">
            <div className="text-xs uppercase text-muted-foreground">
              Past 60 days missing notes
            </div>
            <div className="mt-1 text-2xl font-semibold text-destructive">
              {missingNotes}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-5">
            <div className="text-xs uppercase text-muted-foreground">
              Past 60 days missing next steps
            </div>
            <div className="mt-1 text-2xl font-semibold text-amber-700 dark:text-amber-300">
              {missingNextSteps}
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-wrap gap-2">
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search meeting title, description, or location…"
          className="min-w-[280px] flex-1"
        />
        <Select value={ownerId} onValueChange={setOwnerId}>
          <SelectTrigger
            className="w-[220px]"
            data-testid="filter-meetings-owner"
          >
            <SelectValue placeholder="Everyone" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Everyone on our team</SelectItem>
            {(users ?? []).map((user) => (
              <SelectItem key={user.id} value={user.id}>
                {userDisplayName(user)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="history">Meeting history · 60 days</TabsTrigger>
          <TabsTrigger value="future">Future meetings</TabsTrigger>
          <TabsTrigger value="review">Archived by rule</TabsTrigger>
        </TabsList>
        {(["history", "future", "review"] as const).map((value) => (
          <TabsContent key={value} value={value}>
            {value === "review" ? <p className="my-3 text-sm text-muted-foreground">
              These meetings were archived automatically because no external invitee links to an active CRM person.
              Notes, attendees, links and tasks are unchanged. Restore keeps a meeting visible on future syncs.
              Meetings return automatically if a qualifying person email is added.
            </p> : null}
            <Card>
              <CardContent className="p-0">
                {loading ? (
                  <p className="p-5 text-sm text-muted-foreground">
                    Loading meetings…
                  </p>
                ) : failed ? (
                  <p className="p-5 text-sm text-destructive">
                    Meetings could not be loaded.
                  </p>
                ) : rows.length === 0 ? (
                  <p className="p-5 text-sm text-muted-foreground">
                    No meetings match these filters.
                  </p>
                ) : (
                  rows.map((event) => (
                    <MeetingRow
                      key={event.id}
                      event={event}
                      future={tab === "future"}
                      staffNames={meetingStaffNames(event, users ?? [])}
                      dismissing={
                        dismissNotes.isPending &&
                        dismissNotes.variables?.id === event.id
                      }
                      onNoNotes={() => dismissNotes.mutate({ id: event.id })}
                      canEdit={Boolean(viewer) && viewer?.role !== "read_only"}
                      dismissingNextSteps={
                        dismissNextSteps.isPending &&
                        dismissNextSteps.variables?.id === event.id
                      }
                      onNoNextSteps={() =>
                        dismissNextSteps.mutate({ id: event.id })
                      }
                    />
                  ))
                )}
              </CardContent>
            </Card>
            {value === "review" ? <div className="mt-3 flex items-center gap-3">
              <Button variant="outline" disabled={reviewPage <= 1} onClick={() => setReviewPage((page) => page - 1)}>Previous</Button>
              <span className="text-sm">Page {reviewPage} · {review.data?.pagination.total ?? 0} meetings</span>
              <Button variant="outline" disabled={reviewPage * 100 >= (review.data?.pagination.total ?? 0)} onClick={() => setReviewPage((page) => page + 1)}>Next</Button>
            </div> : null}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
