import { useQueryClient } from "@tanstack/react-query";
import { useRestoreCalendarEvent, getListCalendarEventsQueryKey, type CalendarEvent } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

/** Rule archives are derived; only an explicit restore writes an exception. */
export function MeetingInclusionReviewAction({ event }: { event: CalendarEvent }) {
  const client = useQueryClient();
  const { toast } = useToast();
  const restore = useRestoreCalendarEvent({ mutation: {
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: getListCalendarEventsQueryKey() });
      toast({ title: "Meeting restored", description: "It will stay restored on future syncs. Notes and tasks were unchanged." });
    },
    onError: () => toast({ title: "Could not restore meeting", variant: "destructive" }),
  } });
  if (!event.inclusionReviewPending) return null;
  return <Button variant="outline" size="sm" disabled={restore.isPending}
    onClick={() => restore.mutate({ id: event.id })}>Restore meeting</Button>;
}
