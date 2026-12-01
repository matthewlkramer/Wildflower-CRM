// Shared helpers for the Dec 1 dashboard review, backed directly by the
// generated API client. The dashboard and Meetings use the same hooks.
import { useQueryClient } from "@tanstack/react-query";
import {
  getListCalendarEventsQueryKey,
  useDismissCalendarEventNextSteps,
  type CalendarEvent,
  type ListGiftsAndPaymentsParams,
} from "@workspace/api-client-react";

export function isDraftEmail(row: { isDraft?: boolean } | null | undefined) {
  return row?.isDraft === true;
}

export function nextStepsNotNeeded(
  event: Pick<CalendarEvent, "nextStepsNotNeeded">,
) {
  return event.nextStepsNotNeeded === true;
}

export function notesNotNeeded(event: Pick<CalendarEvent, "notesNotNeeded">) {
  return event.notesNotNeeded === true;
}

/** Gifts-list params for the thank-you queue (server excludes government). */
export function withNeedsThankYou(): Pick<
  ListGiftsAndPaymentsParams,
  "needsThankYou"
> {
  return { needsThankYou: true };
}

export function useDismissNextSteps(options?: { onError?: () => void }) {
  const queryClient = useQueryClient();
  return useDismissCalendarEventNextSteps({
    mutation: {
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: getListCalendarEventsQueryKey(),
        }),
      onError: options?.onError,
    },
  });
}
