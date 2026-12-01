import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useDraftMeetingFollowUp, useListUsers, useUpdateTask, type Task } from "@workspace/api-client-react";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { useToast } from "@/hooks/use-toast";

export function MeetingTaskControls({ task }: { task: Task }) {
  const { data: users = [] } = useListUsers();
  const cache = useQueryClient();
  const update = useUpdateTask();
  const draft = useDraftMeetingFollowUp();
  const { toast } = useToast();
  const [error, setError] = useState("");
  if (!task.sourceMeetingNoteId) return null;
  return <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
    {task.slippingMeetingStep && <Badge variant="destructive">Slipping next step</Badge>}
    {task.assignmentNeedsReview && <>
      <Badge variant="outline">Unassigned — fallback owner</Badge>
      <select className="max-w-48 rounded border bg-background p-1" aria-label={`Reassign ${task.title}`}
        value="" disabled={update.isPending} onChange={async e => {
          if (!e.target.value) return;
          try { await update.mutateAsync({ id: task.id, data: { assigneeUserId: e.target.value } }); await cache.invalidateQueries(); setError(""); }
          catch { setError("Reassignment failed. The existing owner was kept."); }
        }}>
        <option value="">Confirm or reassign owner…</option>
        {users.map(u => <option key={u.id} value={u.id} disabled={u.role === "read_only" || !!u.archivedAt}>
          {u.displayName || u.email}{u.role === "read_only" ? " — read-only" : u.archivedAt ? " — archived" : ""}
        </option>)}
      </select>
    </>}
    <Link href={`/meetings/notes/${task.sourceMeetingNoteId}`} className="text-primary underline">Source meeting</Link>
    <Button size="sm" variant="ghost" className="h-6 px-1 text-xs" disabled={draft.isPending} onClick={async () => {
      try {
        const result = await draft.mutateAsync({ id: task.sourceMeetingNoteId! });
        window.location.href = `mailto:${result.recipients.join(",")}?subject=${encodeURIComponent(result.subject)}&body=${encodeURIComponent(result.body)}`;
      } catch { toast({ title: "Could not draft meeting follow-up", variant: "destructive" }); }
    }}>Draft follow-up</Button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
