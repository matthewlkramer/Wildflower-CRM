import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useDismissCalendarEventNotes,
  useGetCurrentUser,
  useListCalendarEvents,
  useListGiftsAndPayments,
  useUpdateGiftOrPayment,
  type CalendarEvent,
  type ListGiftsAndPaymentsParams,
  getListCalendarEventsQueryKey,
  getListGiftsAndPaymentsQueryKey,
} from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { formatCurrency, formatDate } from "@/lib/format";
import { useEntityFilter } from "@/lib/entity-filter-context";
import { DonorCell } from "@/components/donor-cell";
import { MeetingAttendeeLine } from "@/components/meeting-attendee-line";
import {
  nextStepsNotNeeded,
  notesNotNeeded,
  useDismissNextSteps,
  withNeedsThankYou,
} from "@/lib/dashboard-review-api";

export const DASHBOARD_LIST_LIMIT = 5;

type FollowUpEvent = Pick<
  CalendarEvent,
  | "status"
  | "hasMeetingNotes"
  | "hasNextSteps"
  | "notesNotNeeded"
  | "nextStepsNotNeeded"
  | "startAt"
  | "endAt"
>;

/** Notes and next steps are independent requirements; dismissing one never satisfies the other. */
export function missingFollowUps(event: FollowUpEvent) {
  return {
    notes: !event.hasMeetingNotes && !notesNotNeeded(event),
    nextSteps: !event.hasNextSteps && !nextStepsNotNeeded(event),
  };
}

export function meetingNeedsFollowUp(event: FollowUpEvent, now: number) {
  const missing = missingFollowUps(event);
  return (
    event.status !== "cancelled" &&
    new Date(event.endAt ?? event.startAt).getTime() < now &&
    (missing.notes || missing.nextSteps)
  );
}

function ViewAll({ href, label, count }: { href: string; label: string; count?: number }) {
  return (
    <Link
      href={href}
      className="mt-1.5 inline-block text-xs font-medium text-primary hover:underline"
    >
      {label}
      {count != null && count > DASHBOARD_LIST_LIMIT
        ? ` (${count - DASHBOARD_LIST_LIMIT} more)`
        : ""}
    </Link>
  );
}

export function PastMeetingFollowUpsCard() {
  const { data: user } = useGetCurrentUser();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const canEdit = Boolean(user) && user?.role !== "read_only";
  const window = useMemo(() => {
    const now = Date.now();
    return {
      now,
      startAfter: new Date(now - 60 * 86400000).toISOString(),
      startBefore: new Date(now).toISOString(),
    };
  }, []);
  // excludeNotesNotNeeded is intentionally NOT sent: a meeting marked
  // "No notes" may still be missing next steps.
  const params = {
    calendarUserId: user?.id,
    startAfter: window.startAfter,
    startBefore: window.startBefore,
    crmMatchedOnly: true,
    order: "desc" as const,
    limit: 50,
  };
  const query = useListCalendarEvents(params, {
    query: {
      enabled: Boolean(user?.id),
      queryKey: getListCalendarEventsQueryKey(params),
    },
  });
  const dismissNotes = useDismissCalendarEventNotes({
    mutation: {
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: getListCalendarEventsQueryKey(),
        }),
      onError: () =>
        toast({
          title: "Could not mark No notes",
          description: "Please try again.",
          variant: "destructive",
        }),
    },
  });
  const dismissNextSteps = useDismissNextSteps({
    onError: () =>
      toast({
        title: "Could not mark No next steps",
        description: "Please try again.",
        variant: "destructive",
      }),
  });
  const events = (query.data?.data ?? []).filter((event) =>
    meetingNeedsFollowUp(event, window.now),
  );
  const visible = events.slice(0, DASHBOARD_LIST_LIMIT);
  return (
    <Card data-testid="card-past-meeting-follow-ups">
      <CardHeader className="px-3 pb-1 pt-2">
        <CardTitle className="text-base">Past meeting follow-ups</CardTitle>
        <p className="text-xs text-muted-foreground">
          CRM meetings from the last 60 days missing notes or next steps.
        </p>
      </CardHeader>
      <CardContent className="px-3 pb-2">
        {!user || query.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading meetings…</p>
        ) : query.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load meeting follow-ups.{" "}
            <button className="underline" onClick={() => void query.refetch()}>
              Retry
            </button>
          </p>
        ) : events.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No missing notes or next steps in these recent meetings.
          </p>
        ) : (
          <ul className="divide-y">
            {visible.map((event) => {
              const missing = missingFollowUps(event);
              const notesBusy =
                dismissNotes.isPending && dismissNotes.variables?.id === event.id;
              const stepsBusy =
                dismissNextSteps.isPending &&
                dismissNextSteps.variables?.id === event.id;
              return (
                <li
                  key={event.id}
                  className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 py-1"
                  data-testid={`row-follow-up-${event.id}`}
                >
                  <div className="min-w-0 flex-1">
                    <Link
                      className="block truncate text-sm text-primary hover:underline"
                      href={`/meetings/${event.id}`}
                    >
                      {event.summary || "Untitled meeting"} ·{" "}
                      {formatDate(event.startAt)}
                    </Link>
                    <MeetingAttendeeLine event={event} />
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {missing.notes ? (
                      <Badge variant="outline" className="text-[10px]">
                        Notes missing
                      </Badge>
                    ) : null}
                    {missing.nextSteps ? (
                      <Badge variant="outline" className="text-[10px]">
                        Next steps missing
                      </Badge>
                    ) : null}
                    {canEdit && missing.notes ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-xs"
                        disabled={notesBusy}
                        onClick={() => dismissNotes.mutate({ id: event.id })}
                        data-testid={`button-no-notes-${event.id}`}
                      >
                        {notesBusy ? "Saving…" : "No notes"}
                      </Button>
                    ) : null}
                    {canEdit && missing.nextSteps ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-xs"
                        disabled={stepsBusy}
                        onClick={() => dismissNextSteps.mutate({ id: event.id })}
                        data-testid={`button-no-next-steps-${event.id}`}
                      >
                        {stepsBusy ? "Saving…" : "No next steps"}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <ViewAll href="/meetings" label="View all meetings" count={events.length} />
      </CardContent>
    </Card>
  );
}

export function GiftThankYousCard() {
  const { data: user } = useGetCurrentUser();
  const { selected } = useEntityFilter();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const canEdit = Boolean(user) && user?.role !== "read_only";
  const [pendingId, setPendingId] = useState<string | null>(null);
  // needsThankYou excludes government and thank-you-not-needed gifts server-side.
  const params: ListGiftsAndPaymentsParams = {
    ownerUserId: user?.id ? [user.id] : undefined,
    ...withNeedsThankYou(),
    entityId: selected.length ? selected : undefined,
    sort: "date_desc" as const,
    limit: 25,
  };
  const query = useListGiftsAndPayments(params, {
    query: {
      enabled: Boolean(user?.id),
      queryKey: getListGiftsAndPaymentsQueryKey(params),
    },
  });
  const update = useUpdateGiftOrPayment();
  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: getListGiftsAndPaymentsQueryKey(),
    });
  function setNotNeeded(id: string, value: boolean) {
    setPendingId(id);
    update.mutate(
      {
        id,
        data: { thankYouNotNeeded: value },
      },
      {
        onSuccess: () => {
          void invalidate();
          if (value) {
            toast({
              title: "Marked no thank-you needed",
              action: (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setNotNeeded(id, false)}
                  data-testid={`button-undo-thank-you-${id}`}
                >
                  Undo
                </Button>
              ),
            });
          }
        },
        onError: () =>
          toast({
            title: "Could not update the gift",
            description: "Please try again.",
            variant: "destructive",
          }),
        onSettled: () => setPendingId(null),
      },
    );
  }
  const gifts = query.data?.data ?? [];
  const total = query.data?.pagination?.total ?? gifts.length;
  const visible = gifts.slice(0, DASHBOARD_LIST_LIMIT);
  return (
    <Card data-testid="card-gift-thank-yous">
      <CardHeader className="px-3 pb-1 pt-2">
        <CardTitle className="text-base">Gifts needing thank-yous</CardTitle>
        <p className="text-xs text-muted-foreground">
          Your most recent non-government gifts without a recorded thank-you.
        </p>
      </CardHeader>
      <CardContent className="px-3 pb-2">
        {!user || query.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading gifts…</p>
        ) : query.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load gifts needing thank-yous.{" "}
            <button className="underline" onClick={() => void query.refetch()}>
              Retry
            </button>
          </p>
        ) : gifts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            All your gifts in this scope have a recorded thank-you.
          </p>
        ) : (
          <ul className="divide-y">
            {visible.map((gift) => (
              <li
                key={gift.id}
                className="flex items-center justify-between gap-2 py-1"
                data-testid={`row-thank-you-${gift.id}`}
              >
                <span className="min-w-0 truncate text-sm">
                  <DonorCell
                    organizationId={gift.organizationId}
                    organizationName={gift.organizationName}
                    householdId={gift.householdId}
                    householdName={gift.householdName}
                    individualGiverPersonId={gift.individualGiverPersonId}
                    individualGiverPersonName={gift.individualGiverPersonName}
                  />
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Link
                    href={`/gifts/${gift.id}`}
                    className="text-sm tabular-nums text-primary hover:underline"
                    data-testid={`link-thank-you-gift-${gift.id}`}
                  >
                    {formatCurrency(gift.amount)}
                  </Link>
                  {canEdit ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-xs"
                      disabled={pendingId === gift.id}
                      onClick={() => setNotNeeded(gift.id, true)}
                      data-testid={`button-no-thank-you-${gift.id}`}
                    >
                      {pendingId === gift.id ? "Saving…" : "No thank-you needed"}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        <ViewAll href="/gifts?needsThankYou=true" label="View all gifts" count={total} />
      </CardContent>
    </Card>
  );
}
