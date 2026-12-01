import { useEffect, useMemo, useRef, useState } from "react";
import {
  useListMeetingNotes,
  useCreateMeetingNote,
  useUpdateMeetingNote,
  useDeleteMeetingNote,
  usePromoteMeetingActionItem,
  useRegenerateMeetingSummary,
  useGenerateMeetingNextSteps,
  useGetCurrentUser,
  useListPeople,
  useListOrganizations,
  useListHouseholds,
  useListUsers,
  useApplyMeetingNextSteps,
  getListMeetingNotesQueryKey,
  getGetMeetingNoteQueryKey,
  getListPeopleQueryKey,
  getListOrganizationsQueryKey,
  getListHouseholdsQueryKey,
  getListTasksQueryKey,
  getListCalendarEventsQueryKey,
  type MeetingNote,
  type MeetingActionItem,
  type MeetingNextStepProposal,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Sparkles,
  Trash2,
  CheckCircle2,
  ListChecks,
  Lock,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Upload,
  X,
  Check,
  Building2,
  AudioLines,
  FileImage,
  Home,
  Users as UsersIcon,
} from "lucide-react";
import { useUserNameMap } from "@/components/user-picker";
import { meetingLinkIds, uniqueMeetingLinks } from "@/lib/meeting-links";

export interface MeetingContext {
  personId?: string;
  organizationId?: string;
  householdId?: string;
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * Standalone panel kept for backwards compatibility, but the canonical
 * surface for meeting notes is now the activity timeline (which renders
 * `MeetingNoteRow` directly alongside emails/calendar/interactions).
 * Detail pages should prefer the timeline; this panel remains for any
 * future page that wants a meeting-notes-only view.
 */
export function MeetingNotesPanel(ctx: MeetingContext) {
  const { data, isLoading } = useListMeetingNotes({
    personId: ctx.personId,
    organizationId: ctx.organizationId,
    householdId: ctx.householdId,
    limit: 50,
  });
  const rows: MeetingNote[] = data?.data ?? [];
  return (
    <Card data-testid="meeting-notes-panel">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-lg flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          Meeting notes
        </CardTitle>
        <AddMeetingNoteDialog ctx={ctx} />
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No meeting notes yet. Paste a transcript and we'll summarize it and
            extract action items.
          </p>
        ) : (
          <ul className="space-y-3">
            {rows.map((m) => (
              <MeetingNoteRow key={m.id} note={m} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Renders a single meeting note row. Exported so the activity timeline
 * can drop it inline alongside the other timeline sources.
 *
 * Editing model: a single "Edit" button toggles the whole row into edit
 * mode where the summary becomes a textarea, action items become
 * editable inputs with add/remove controls, and Save/Cancel commit or
 * revert via PATCH. Promote-to-task is hidden in edit mode (you can't
 * promote a stale draft).
 */
export function MeetingNoteRow({ note, workspace = false }: { note: MeetingNote; workspace?: boolean }) {
  if (note.developmentWeek) {
    return (
      <div className="space-y-1 rounded-md border p-3">
        <Link href={"/meetings/development/" + note.id} className="font-medium text-primary hover:underline">
          {note.title ?? "Weekly development meeting"}
        </Link>
        <p className="text-xs text-muted-foreground">{formatWhen(note.meetingDate)}</p>
        {note.aiSummary && <p className="line-clamp-3 text-sm">{note.aiSummary}</p>}
      </div>
    );
  }
  return <EditableMeetingNoteRow note={note} workspace={workspace} />;
}

function RegenerateSummaryDialog({ note }: { note: MeetingNote }) {
  const [open, setOpen] = useState(false);
  const [reviewerContext, setReviewerContext] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const regenerate = useRegenerateMeetingSummary({
    mutation: {
      onSuccess: async (updated) => {
        queryClient.setQueryData(getGetMeetingNoteQueryKey(note.id), updated);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getListMeetingNotesQueryKey() }),
          queryClient.invalidateQueries({ queryKey: getListCalendarEventsQueryKey() }),
        ]);
        setOpen(false);
        setReviewerContext("");
        toast({ title: "Meeting summary refreshed" });
      },
      onError: (error) => toast({
        title: "Could not refresh the summary",
        description: error.message,
        variant: "destructive",
      }),
    },
  });

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!regenerate.isPending) setOpen(value); }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">Regenerate summary</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Regenerate meeting summary</DialogTitle>
          <DialogDescription>
            Refresh the summary and suggested action items.
            The CRM uses the saved sources and recent shared relationship history.
          </DialogDescription>
        </DialogHeader>
        <Label htmlFor={`summary-context-${note.id}`}>Review observations (optional)</Label>
        <Textarea
          id={`summary-context-${note.id}`}
          value={reviewerContext}
          onChange={(event) => setReviewerContext(event.target.value)}
          maxLength={6000}
          disabled={regenerate.isPending}
          rows={5}
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={regenerate.isPending}>Cancel</Button>
          <Button
            type="button"
            disabled={regenerate.isPending}
            onClick={() => regenerate.mutate({ id: note.id, data: { reviewerContext } })}
          >
            {regenerate.isPending ? "Regenerating…" : "Regenerate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditableMeetingNoteRow({ note, workspace }: { note: MeetingNote; workspace: boolean }) {
  const { data: currentUser } = useGetCurrentUser();
  const [showTranscript, setShowTranscript] = useState(false);
  const visibleTranscript = (note.artifacts ?? []).some(
    (artifact) => artifact.transcript,
  )
    ? (note.artifacts ?? [])
        .filter((artifact) => artifact.transcript)
        .map((artifact) => `${artifact.fileName}\n${artifact.transcript}`)
        .join("\n\n")
    : note.rawTranscript;
  const [editing, setEditing] = useState(false);
  const userMap = useUserNameMap();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const del = useDeleteMeetingNote({
    mutation: {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: getListMeetingNotesQueryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: getGetMeetingNoteQueryKey(note.id),
          }),
          queryClient.invalidateQueries({
            queryKey: getListCalendarEventsQueryKey(),
          }),
        ]);
        toast({ title: "Meeting note deleted" });
      },
    },
  });
  const update = useUpdateMeetingNote({
    mutation: {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: getListMeetingNotesQueryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: getGetMeetingNoteQueryKey(note.id),
          }),
          queryClient.invalidateQueries({
            queryKey: getListCalendarEventsQueryKey(),
          }),
        ]);
        toast({ title: "Meeting note updated" });
        setEditing(false);
      },
      onError: (err: unknown) => {
        toast({
          title: "Save failed",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        });
      },
    },
  });
  const promote = usePromoteMeetingActionItem({
    mutation: {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: getListMeetingNotesQueryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: getListTasksQueryKey(),
          }),
        ]);
        toast({ title: "Task created from action item" });
      },
      onError: (err: unknown) => {
        toast({
          title: "Promote failed",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        });
      },
    },
  });
  const items: MeetingActionItem[] = (note.actionItems ??
    []) as MeetingActionItem[];

  if (editing) {
    return (
      <MeetingNoteEditor
        note={note}
        onCancel={() => setEditing(false)}
        onSave={(patch) => update.mutate({ id: note.id, data: patch })}
        saving={update.isPending}
        workspace={workspace}
      />
    );
  }

  return (
    <li
      className={workspace ? "text-sm space-y-3" : "border rounded-md p-3 text-sm space-y-2"}
      data-testid={`meeting-note-row-${note.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        {workspace ? <h2 className="text-lg font-semibold">Meeting summary</h2> : <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
            <Badge variant="secondary">Meeting</Badge>
            <span className="text-xs text-muted-foreground">
              {formatWhen(note.meetingDate)}
            </span>
            {note.summaryOnly ? (
              <Badge
                variant="outline"
                className="gap-1 text-amber-700 border-amber-300 dark:text-amber-400 dark:border-amber-900/60"
              >
                <Lock className="h-3 w-3" /> Summary-only
              </Badge>
            ) : null}
          </div>
          <div className="font-medium truncate mt-1">
            {note.title || "(untitled meeting)"}
          </div>
          <Link
            href={`/meetings/notes/${note.id}`}
            className="text-xs text-primary hover:underline"
          >
            Open workspace to edit linked records and source notes
          </Link>
          <div className="text-xs text-muted-foreground">
            by {userMap.get(note.creatorUserId) ?? note.creatorUserId}
          </div>
          {note.attendees && note.attendees.length > 0 ? (
            <div className="text-xs text-muted-foreground mt-0.5">
              Attendees: {note.attendees.join(", ")}
            </div>
          ) : null}
        </div>}
        <div className="flex items-center gap-0.5 shrink-0">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-muted-foreground hover:text-primary"
            onClick={() => setEditing(true)}
            aria-label="Edit meeting note"
            data-testid={`button-edit-meeting-note-${note.id}`}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-muted-foreground hover:text-destructive"
            onClick={() => {
              if (confirm("Delete this meeting note?"))
                del.mutate({ id: note.id });
            }}
            disabled={del.isPending}
            aria-label="Delete meeting note"
            data-testid={`button-delete-meeting-note-${note.id}`}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {note.aiSummary ? (
        <p className="whitespace-pre-wrap text-muted-foreground">
          {note.aiSummary}
        </p>
      ) : workspace ? <p className="text-sm text-muted-foreground">Add notes or a transcript to generate a summary.</p> : null}
      {currentUser && currentUser.role !== "read_only" &&
      (note.manualNotes?.trim() || note.rawTranscript?.trim() ||
        note.artifacts?.some((artifact) => artifact.transcript.trim())) ? (
        <RegenerateSummaryDialog note={note} />
      ) : null}
      {!workspace && note.manualNotes ? (
        <div className="space-y-1">
          <div className="text-xs font-medium">Staff notes</div>
          <p className="whitespace-pre-wrap text-muted-foreground">
            {note.manualNotes}
          </p>
        </div>
      ) : null}
      {!workspace && note.artifacts && note.artifacts.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs font-medium">Source material</div>
          <ul className="space-y-1">
            {note.artifacts.map((artifact) => (
              <li
                key={artifact.id}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                {artifact.kind === "handwritten_notes" ? (
                  <FileImage className="h-3.5 w-3.5" />
                ) : (
                  <AudioLines className="h-3.5 w-3.5" />
                )}
                <span>{artifact.fileName}</span>
                {(artifact.sourcePages?.length
                  ? artifact.sourcePages
                  : [artifact]
                ).map((page, index) => (
                  <a
                    key={`${page.objectPath}-${index}`}
                    href={`/api/storage${page.objectPath}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary hover:underline"
                  >
                    {artifact.sourcePages?.length
                      ? `Page ${index + 1}`
                      : "Source file"}
                  </a>
                ))}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {items.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs font-medium flex items-center gap-1">
            <ListChecks className="h-3.5 w-3.5" /> Action items
          </div>
          <ul className="space-y-1">
            {items.map((it, i) => (
              <li
                key={i}
                className="flex items-center justify-between gap-2 text-xs border-l-2 border-muted pl-2"
                data-testid={`meeting-action-item-${note.id}-${i}`}
              >
                <div className="min-w-0">
                  <div className={workspace ? "break-words" : "truncate"}>{it.title}</div>
                  <div className="text-muted-foreground">
                    {it.assigneeName ? `${it.assigneeName}` : "Unassigned"}
                    {it.dueDate ? ` · due ${it.dueDate}` : ""}
                  </div>
                </div>
                {it.promotedTaskId ? (
                  <Badge variant="outline" className="gap-1 shrink-0">
                    <CheckCircle2 className="h-3 w-3" /> Task
                  </Badge>
                ) : !it.kind || it.kind === "task" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs shrink-0"
                    disabled={promote.isPending}
                    onClick={() =>
                      promote.mutate({
                        id: note.id,
                        data: {
                          index: i,
                          dueDate: it.dueDate ?? undefined,
                        },
                      })
                    }
                    data-testid={`button-promote-action-item-${note.id}-${i}`}
                  >
                    Promote to task
                  </Button>
                ) : <Badge variant="outline">{it.appliedAt ? "Applied" : <Link href={`/meetings/notes/${note.id}`}>Review in workspace</Link>}</Badge>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!workspace && visibleTranscript ? (
        <div>
          <button
            type="button"
            className="text-xs text-muted-foreground inline-flex items-center gap-1 hover:underline"
            onClick={() => setShowTranscript((v) => !v)}
            data-testid={`button-toggle-transcript-${note.id}`}
          >
            {showTranscript ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            {showTranscript ? "Hide transcript" : "Show transcript"}
          </button>
          {showTranscript ? (
            <pre className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground bg-muted/40 rounded p-2 max-h-64 overflow-auto">
              {visibleTranscript}
            </pre>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * In-place editor for a saved meeting note. Local draft state so the
 * Cancel button can revert without a refetch round-trip.
 */
function MeetingNoteEditor({
  note,
  onCancel,
  onSave,
  saving,
  workspace,
}: {
  note: MeetingNote;
  onCancel: () => void;
  onSave: (patch: {
    title?: string | null;
    aiSummary?: string | null;
    manualNotes?: string | null;
    actionItems?: MeetingActionItem[];
  }) => void;
  saving: boolean;
  workspace: boolean;
}) {
  const [title, setTitle] = useState(note.title ?? "");
  const [summary, setSummary] = useState(note.aiSummary ?? "");
  const [manualNotes, setManualNotes] = useState(note.manualNotes ?? "");
  const [items, setItems] = useState<MeetingActionItem[]>(
    (note.actionItems ?? []) as MeetingActionItem[],
  );

  function setItem(i: number, patch: Partial<MeetingActionItem>) {
    setItems((arr) =>
      arr.map((it, idx) => (idx === i ? { ...it, ...patch } : it)),
    );
  }
  function addItem() {
    setItems((arr) => [...arr, { title: "" }]);
  }
  function removeItem(i: number) {
    setItems((arr) => arr.filter((_, idx) => idx !== i));
  }

  return (
    <li
      className="border rounded-md p-3 text-sm space-y-3 bg-muted/20"
      data-testid={`meeting-note-editor-${note.id}`}
    >
      {!workspace && <div className="space-y-1.5">
        <Label htmlFor={`edit-title-${note.id}`} className="text-xs">
          Title
        </Label>
        <Input
          id={`edit-title-${note.id}`}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          data-testid={`input-edit-meeting-title-${note.id}`}
        />
      </div>}
      <div className="space-y-1.5">
        <Label htmlFor={`edit-summary-${note.id}`} className="text-xs">
          Summary
        </Label>
        <Textarea
          id={`edit-summary-${note.id}`}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          rows={5}
          data-testid={`input-edit-meeting-summary-${note.id}`}
        />
      </div>
      {!workspace && <div className="space-y-1.5">
        <Label htmlFor={`edit-manual-notes-${note.id}`} className="text-xs">
          Staff notes
        </Label>
        <Textarea
          id={`edit-manual-notes-${note.id}`}
          value={manualNotes}
          onChange={(e) => setManualNotes(e.target.value)}
          rows={7}
          data-testid={`input-edit-meeting-manual-notes-${note.id}`}
        />
      </div>}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="text-xs">Action items</Label>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={addItem}
            data-testid={`button-add-action-item-${note.id}`}
          >
            <Plus className="h-3 w-3 mr-1" /> Add
          </Button>
        </div>
        {items.length === 0 ? (
          <p className="text-xs text-muted-foreground">No action items.</p>
        ) : (
          <ul className="space-y-2">
            {items.map((it, i) => (
              <li
                key={i}
                className="grid grid-cols-[1fr_140px_120px_auto] gap-2 items-start"
                data-testid={`edit-action-item-${note.id}-${i}`}
              >
                <Input
                  value={it.title}
                  onChange={(e) => setItem(i, { title: e.target.value })}
                  placeholder="Action item"
                  data-testid={`input-action-title-${note.id}-${i}`}
                />
                <Input
                  value={it.assigneeName ?? ""}
                  onChange={(e) =>
                    setItem(i, { assigneeName: e.target.value || undefined })
                  }
                  placeholder="Assignee"
                  data-testid={`input-action-assignee-${note.id}-${i}`}
                />
                <Input
                  type="date"
                  value={it.dueDate ?? ""}
                  onChange={(e) =>
                    setItem(i, { dueDate: e.target.value || undefined })
                  }
                  data-testid={`input-action-due-${note.id}-${i}`}
                  disabled={!!it.promotedTaskId}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9 text-muted-foreground hover:text-destructive"
                  onClick={() => removeItem(i)}
                  disabled={!!it.promotedTaskId}
                  aria-label="Remove action item"
                  title={
                    it.promotedTaskId
                      ? "Already promoted to a task — can't remove"
                      : "Remove"
                  }
                  data-testid={`button-remove-action-item-${note.id}-${i}`}
                >
                  <X className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onCancel}
          disabled={saving}
          data-testid={`button-cancel-edit-meeting-${note.id}`}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() =>
            // Drop empty-title action items on save so users don't have to
            // manually delete a row they just clicked Add on.
            onSave({
              ...(!workspace ? { title: title.trim() || null, manualNotes: manualNotes.trim() || null } : {}),
              aiSummary: summary.trim() || null,
              actionItems: items
                .map((it) => ({ ...it, title: it.title.trim() }))
                .filter((it) => it.title.length > 0),
            })
          }
          disabled={saving}
          data-testid={`button-save-edit-meeting-${note.id}`}
        >
          <Check className="h-3.5 w-3.5 mr-1" />
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </li>
  );
}

/**
 * Paste-or-upload-transcript dialog. Pinned context seeds an explicit link;
 * the global launcher can attach multiple CRM records or a calendar event.
 */
export function AddMeetingNoteDialog({
  ctx,
  unpinned,
  trigger,
  prefill,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  ctx?: MeetingContext;
  unpinned?: boolean;
  trigger?: React.ReactNode;
  /**
   * Optional initial values for title / meeting date (ISO string) / attendees
   * (comma-separated). Used by the dashboard "upcoming meetings" widget to
   * seed the form from a calendar event. Applied whenever the dialog opens.
   */
  prefill?: {
    title?: string;
    meetingDate?: string;
    attendees?: string;
    calendarEventId?: string;
  };
  /** Optional controlled open state for external triggers (e.g. dashboard widget). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (v: boolean) => {
    if (!isControlled) setUncontrolledOpen(v);
    controlledOnOpenChange?.(v);
  };
  const [title, setTitle] = useState(prefill?.title ?? "");
  const [meetingDate, setMeetingDate] = useState(prefill?.meetingDate ?? "");
  const [attendees, setAttendees] = useState(prefill?.attendees ?? "");
  const [notes, setNotes] = useState("");
  const [transcript, setTranscript] = useState("");
  // "notes" = hand-typed notes (stored verbatim, no AI); "transcript" = paste
  // a transcript and let the model summarize. We default to "notes" because
  // that's what people will use until the transcript flow is figured out.
  const [mode, setMode] = useState<"notes" | "transcript">("notes");
  const [pickedContacts, setPickedContacts] = useState<PickedContact[]>([]);
  const [generateAfterSave, setGenerateAfterSave] = useState(false);
  const [proposals, setProposals] = useState<MeetingNextStepProposal[]>([]);
  const [proposalNoteId, setProposalNoteId] = useState("");
  const applyProposals = useApplyMeetingNextSteps();
  const [proposalOpen, setProposalOpen] = useState(false);
  const generate = useGenerateMeetingNextSteps({
    mutation: {
      onSuccess: (result, variables) => {
        setProposalNoteId(variables.id);
        setProposals(result.proposals);
        setProposalOpen(true);
      },
      onError: (err: unknown) =>
        toast({
          title: "Next steps failed",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        }),
    },
  });

  // Reseed from prefill each time the dialog opens so the dashboard widget
  // can reuse a single dialog instance across multiple meetings. Also reset
  // the tab to the "Type notes" default — if the user opened the dialog,
  // switched to transcript, then closed without saving, the next open
  // should land back on the default tab rather than remembering the prior
  // choice.
  useEffect(() => {
    if (!open) return;
    setMode("notes");
    if (prefill?.title !== undefined) setTitle(prefill.title);
    if (prefill?.meetingDate !== undefined) setMeetingDate(prefill.meetingDate);
    if (prefill?.attendees !== undefined) setAttendees(prefill.attendees);
    // We intentionally only react to `open` flipping true; prefill is a stable
    // snapshot passed in by the caller for this open cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: me } = useGetCurrentUser();
  const isSummaryOnly = me?.emailSyncMode === "summary_only";

  const create = useCreateMeetingNote({
    mutation: {
      onSuccess: async (saved) => {
        if (generateAfterSave) {
          setGenerateAfterSave(false);
          await queryClient.invalidateQueries({
            queryKey: getListMeetingNotesQueryKey(),
          });
          generate.mutate({ id: saved.id });
          return;
        }
        await queryClient.invalidateQueries({
          queryKey: getListMeetingNotesQueryKey(),
        });
        await queryClient.invalidateQueries({
          queryKey: getListCalendarEventsQueryKey(),
        });
        toast({ title: "Meeting note saved" });
        setOpen(false);
        setTitle("");
        setMeetingDate("");
        setAttendees("");
        setNotes("");
        setTranscript("");
        setMode("notes");
        setPickedContacts([]);
      },
      onError: (err: unknown) => {
        toast({
          title: "Save failed",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        });
      },
    },
  });

  const linkedIds = meetingLinkIds(
    uniqueMeetingLinks([
      ...(ctx?.personId ? [{ kind: "person" as const, id: ctx.personId }] : []),
      ...(ctx?.organizationId
        ? [{ kind: "organization" as const, id: ctx.organizationId }]
        : []),
      ...(ctx?.householdId
        ? [{ kind: "household" as const, id: ctx.householdId }]
        : []),
      ...pickedContacts,
    ]),
  );
  const bodyText = mode === "notes" ? notes : transcript;
  const canSubmit =
    bodyText.trim().length > 0 &&
    (Boolean(prefill?.calendarEventId) ||
      linkedIds.personIds.length +
        linkedIds.organizationIds.length +
        linkedIds.householdIds.length >
        0);

  // File upload: accept text-shaped transcript files and read them
  // client-side into the textarea so the user can still tweak before
  // submitting. We deliberately don't try to parse VTT cue timestamps —
  // the model handles raw VTT fine, and it preserves speaker labels.
  async function handleFile(file: File | null | undefined) {
    if (!file) return;
    const ext = file.name.toLowerCase().split(".").pop() ?? "";
    const okExt = ["txt", "vtt", "md", "markdown", "srt"].includes(ext);
    const okMime = /^(text\/|application\/(json|x-subrip)$)/i.test(file.type);
    if (!okExt && !okMime) {
      toast({
        title: "Unsupported file type",
        description: "Upload a .txt, .vtt, .srt, or .md transcript.",
        variant: "destructive",
      });
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast({
        title: "File too large",
        description: "Transcript files must be under 2 MB.",
        variant: "destructive",
      });
      return;
    }
    const text = await file.text();
    setTranscript(text);
    // Uploaded files are always transcripts — flip to that tab so the user
    // can see what they just loaded, even if they were on the notes tab.
    setMode("transcript");
    if (!title.trim()) {
      // Use the filename (sans extension) as a sensible default title.
      setTitle(file.name.replace(/\.[^.]+$/, ""));
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!create.isPending) setOpen(v);
      }}
    >
      <DialogTrigger asChild>
        {trigger ?? (
          <Button
            size="sm"
            variant="outline"
            data-testid="button-add-meeting-note"
          >
            <Sparkles className="h-3.5 w-3.5 mr-1" /> New meeting
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New meeting note</DialogTitle>
          <DialogDescription>
            Type notes by hand as the meeting happens, or paste a full
            transcript afterwards and we'll summarize it for you.
          </DialogDescription>
        </DialogHeader>
        {isSummaryOnly ? (
          <div
            className="rounded-md border border-amber-200 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-900/40 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
            data-testid="meeting-summary-only-banner"
          >
            <Lock className="h-4 w-4 mt-0.5 shrink-0" />
            <div>
              Your account is in <strong>summary-only</strong> mode. The raw
              transcript will be discarded after we extract the summary and
              action items.
            </div>
          </div>
        ) : null}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit) return;
            const attendeesList = attendees
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            create.mutate({
              data: {
                // Send exactly one of transcript or summary based on the
                // active tab — the server treats them differently
                // (transcript → AI; summary → stored verbatim).
                transcript:
                  mode === "transcript" ? transcript.trim() : undefined,
                summary: mode === "notes" ? notes.trim() : undefined,
                title: title.trim() || undefined,
                meetingDate: meetingDate
                  ? new Date(meetingDate).toISOString()
                  : undefined,
                attendees: attendeesList.length ? attendeesList : undefined,
                ...linkedIds,
                calendarEventId: prefill?.calendarEventId,
              },
            });
          }}
          className="space-y-3"
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="mtg-title">Title (optional)</Label>
              <Input
                id="mtg-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Q3 grant check-in"
                data-testid="input-meeting-title"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mtg-date">Meeting date</Label>
              <Input
                id="mtg-date"
                type="datetime-local"
                value={meetingDate}
                onChange={(e) => setMeetingDate(e.target.value)}
                data-testid="input-meeting-date"
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="mtg-attendees">Attendees (comma-separated)</Label>
            <Input
              id="mtg-attendees"
              value={attendees}
              onChange={(e) => setAttendees(e.target.value)}
              placeholder="Alex Lee, Sam Patel"
              data-testid="input-meeting-attendees"
            />
          </div>
          {unpinned ? (
            <div className="space-y-1.5">
              <Label>Linked CRM records</Label>
              {pickedContacts.map((contact) => (
                <div
                  key={`${contact.kind}:${contact.id}`}
                  className="flex items-center justify-between rounded border px-2 py-1 text-sm"
                >
                  <span>
                    {contact.label}{" "}
                    <span className="text-muted-foreground">
                      ({contact.kind})
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6"
                    aria-label={`Unlink ${contact.label}`}
                    onClick={() =>
                      setPickedContacts((current) =>
                        current.filter(
                          (item) =>
                            item.kind !== contact.kind ||
                            item.id !== contact.id,
                        ),
                      )
                    }
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
              <ContactPicker
                value={null}
                onChange={(contact) => {
                  if (contact)
                    setPickedContacts((current) =>
                      current.some(
                        (item) =>
                          item.kind === contact.kind && item.id === contact.id,
                      )
                        ? current
                        : [...current, contact],
                    );
                }}
              />
              {!prefill?.calendarEventId && pickedContacts.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Link at least one person, organization, or household to save
                  this note.
                </p>
              ) : null}
            </div>
          ) : null}
          <Tabs
            value={mode}
            onValueChange={(v) => setMode(v as "notes" | "transcript")}
            className="space-y-2"
          >
            <TabsList className="grid grid-cols-2 w-full">
              <TabsTrigger value="notes" data-testid="tab-mode-notes">
                Type notes
              </TabsTrigger>
              <TabsTrigger value="transcript" data-testid="tab-mode-transcript">
                Paste transcript
              </TabsTrigger>
            </TabsList>
            <TabsContent value="notes" className="space-y-1.5 mt-0">
              <Label htmlFor="mtg-notes" className="sr-only">
                Notes
              </Label>
              <Textarea
                id="mtg-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={10}
                placeholder="Type notes as the meeting happens…"
                autoFocus={mode === "notes"}
                data-testid="input-meeting-notes"
              />
              <p className="text-xs text-muted-foreground">
                Saved verbatim — no AI summary, no action-item extraction.
              </p>
            </TabsContent>
            <TabsContent value="transcript" className="space-y-1.5 mt-0">
              <div className="flex items-center justify-between">
                <Label htmlFor="mtg-transcript">Transcript</Label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="button-upload-transcript"
                >
                  <Upload className="h-3.5 w-3.5 mr-1" />
                  Upload file
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.vtt,.srt,.md,.markdown,text/plain,text/vtt,text/markdown"
                  className="hidden"
                  onChange={(e) => {
                    void handleFile(e.target.files?.[0]);
                    // Reset so re-selecting the same file fires onChange.
                    e.target.value = "";
                  }}
                  data-testid="input-transcript-file"
                />
              </div>
              <Textarea
                id="mtg-transcript"
                value={transcript}
                onChange={(e) => setTranscript(e.target.value)}
                rows={10}
                placeholder="Paste the full meeting transcript here, or upload a .txt / .vtt / .md file…"
                autoFocus={mode === "transcript"}
                data-testid="input-meeting-transcript"
              />
              <p className="text-xs text-muted-foreground">
                We'll summarize and extract action items you can promote to
                tasks.
              </p>
            </TabsContent>
          </Tabs>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={create.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!canSubmit || create.isPending}
              onClick={() => setGenerateAfterSave(false)}
              data-testid="button-save-meeting-note"
            >
              {create.isPending
                ? mode === "transcript"
                  ? "Summarizing…"
                  : "Saving…"
                : "Save"}
            </Button>
            <Button
              type="submit"
              variant="secondary"
              disabled={!canSubmit || create.isPending || generate.isPending}
              onClick={() => setGenerateAfterSave(true)}
              data-testid="button-save-and-generate-next-steps"
            >
              {generate.isPending
                ? "Generating…"
                : "Save and generate next steps"}
            </Button>
          </DialogFooter>
        </form>
        <MeetingNextStepsProposalDialog
          open={proposalOpen}
          proposals={proposals}
          onOpenChange={setProposalOpen}
          onConfirm={async (selected) => {
            await applyProposals.mutateAsync({ id: proposalNoteId, data: { proposals: selected } });
            await queryClient.invalidateQueries({
              queryKey: getListTasksQueryKey(),
            });
            setProposalOpen(false);
            setOpen(false);
            toast({
              title: `${selected.length} task${selected.length === 1 ? "" : "s"} created`,
            });
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

export function MeetingNextStepsProposalDialog({
  open,
  proposals,
  onOpenChange,
  onConfirm,
  inline = false,
}: {
  open: boolean;
  proposals: MeetingNextStepProposal[];
  onOpenChange: (open: boolean) => void;
  onConfirm: (proposals: MeetingNextStepProposal[]) => Promise<void>;
  inline?: boolean;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState<MeetingNextStepProposal[]>([]);
  const [unchecked, setUnchecked] = useState<number[]>([]);
  const [reviewError, setReviewError] = useState("");
  const { data: proposalUsers = [] } = useListUsers();
  useEffect(() => { setDraft(proposals); setUnchecked([]); setReviewError(""); }, [proposals]);
  const content = (
    <>
        <DialogHeader>
          {inline ? <h3 className="font-semibold">Review proposed next steps</h3> : <DialogTitle>Review proposed next steps</DialogTitle>}
          <p className="text-sm text-muted-foreground">Check the proposals to apply, edit their details and choose an owner. Nothing is applied until you confirm.</p>
        </DialogHeader>
        <div className="space-y-2 max-h-[65vh] overflow-y-auto">
          {draft.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No explicit follow-up tasks found. You can add one below.
            </p>
          )}
          {draft.map((proposal, index) => (
            <div
              key={index}
              className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_140px_140px_auto] gap-2 items-start rounded-md border p-3"
            >
              <label className="flex gap-2 text-sm sm:col-span-4">
                <input type="checkbox" checked={!unchecked.includes(index)}
                  aria-label={`Apply proposal ${index + 1}`}
                  onChange={e => setUnchecked(items => e.target.checked ? items.filter(i => i !== index) : [...items, index])} />
                {proposal.kind?.replaceAll("_", " ") ?? "task"}
                {proposal.assignmentNeedsReview && <span className="text-amber-700">Unassigned — fallback owner; confirm or reassign</span>}
              </label>
              <Textarea
                rows={3}
                maxLength={160}
                className="min-w-0 break-words"
                value={proposal.title}
                onChange={(event) =>
                  setDraft((items) =>
                    items.map((item, i) =>
                      i === index
                        ? { ...item, title: event.target.value }
                        : item,
                    ),
                  )
                }
                aria-label={`Proposed task ${index + 1}`}
              />
              <select
                className="h-10 rounded-md border bg-background px-2 text-sm"
                value={proposal.assigneeUserId ?? ""}
                onChange={(event) =>
                  setDraft((items) =>
                    items.map((item, i) =>
                      i === index
                        ? { ...item, assigneeUserId: event.target.value || null,
                            assigneeName: proposalUsers.find(u => u.id === event.target.value)?.displayName ?? null,
                            assignmentNeedsReview: false }
                        : item,
                    ),
                  )
                }
                aria-label={`Assignee for proposed task ${index + 1}`}
              >
                <option value="">Choose owner</option>
                {proposal.assigneeUserId && !proposalUsers.some(user => user.id === proposal.assigneeUserId) &&
                  <option value={proposal.assigneeUserId} disabled>Unavailable owner — choose another</option>}
                {proposalUsers.map(user => <option key={user.id} value={user.id} disabled={user.role === "read_only" || !!user.archivedAt}>
                  {user.displayName || user.email}{user.role === "read_only" ? " — read-only account" : user.archivedAt ? " — archived" : ""}
                </option>)}
              </select>
              <Input
                type="date"
                value={proposal.dueDate ?? ""}
                onChange={(event) =>
                  setDraft((items) =>
                    items.map((item, i) =>
                      i === index
                        ? { ...item, dueDate: event.target.value || null }
                        : item,
                    ),
                  )
                }
                aria-label={`Due date for proposed task ${index + 1}`}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() =>
                  { setDraft((items) => items.filter((_, i) => i !== index)); setUnchecked(items => items.filter(i => i !== index).map(i => i > index ? i - 1 : i)); }
                }
                aria-label="Delete proposed task"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
              <Textarea
                value={proposal.description ?? ""}
                rows={2}
                maxLength={1000}
                className="min-w-0 sm:col-span-4 break-words"
                placeholder="Task context (optional)"
                aria-label={`Context for proposed task ${index + 1}`}
                onChange={(event) => setDraft((items) => items.map((item, i) => i === index ? { ...item, description: event.target.value || null } : item))}
              />
              {proposal.evidence && <p className="text-xs text-muted-foreground sm:col-span-4">Evidence: “{proposal.evidence}”</p>}
              {(proposal.kind === "person_update" || proposal.kind === "organization_update") && <div className="sm:col-span-4 space-y-1 text-sm">
                <p>{proposal.field}: {proposal.currentValue || "(not recorded)"} →</p>
                <Textarea aria-label={`New profile value ${index + 1}`} value={proposal.newValue ?? ""}
                  onChange={e => setDraft(items => items.map((p, i) => i === index ? { ...p, newValue: e.target.value } : p))} />
              </div>}
              {proposal.kind === "answer" && <div className="sm:col-span-4 text-sm"><p>{proposal.answer}</p><p className="text-xs text-muted-foreground">CRM evidence: {proposal.answerEvidence}</p></div>}
              {proposal.kind === "email" && <div className="sm:col-span-4 space-y-2">
                <Input aria-label={`Follow-up subject ${index + 1}`} value={proposal.subject ?? ""}
                  onChange={e => setDraft(items => items.map((p, i) => i === index ? { ...p, subject: e.target.value } : p))} />
                <Textarea rows={6} aria-label={`Follow-up body ${index + 1}`} value={proposal.body ?? ""}
                  onChange={e => setDraft(items => items.map((p, i) => i === index ? { ...p, body: e.target.value } : p))} />
                <p className="text-xs text-muted-foreground">Applying saves this draft only. Opening it in your mail app is a separate action; nothing is sent automatically.</p>
              </div>}
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              setDraft((items) => [
                ...items,
                {
                  id: crypto.randomUUID(),
                  kind: "task",
                  title: "",
                  assigneeUserId: null,
                  assigneeName: null,
                  assignmentDate: new Date().toISOString().slice(0, 10),
                  dueDate: null,
                  description: null,
                },
              ])
            }
          >
            <Plus className="h-4 w-4 mr-1" /> Add task
          </Button>
        </div>
        {reviewError && <p role="alert" className="text-sm text-destructive">{reviewError}</p>}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={
              submitting ||
              draft.every((_, i) => unchecked.includes(i)) ||
              draft.some((item, i) => !unchecked.includes(i) && (!item.title.trim() || !item.assigneeUserId ||
                !proposalUsers.some(u => u.id === item.assigneeUserId && !u.archivedAt && u.role !== "read_only")))
            }
            onClick={async () => {
              setSubmitting(true);
              setReviewError("");
              try {
                await onConfirm(
                  draft.filter((_, i) => !unchecked.includes(i)).map((item) => ({ ...item, title: item.title.trim() })),
                );
              } catch (error) {
                setReviewError(error instanceof Error ? error.message : "The proposals could not be applied. Review and retry.");
              } finally {
                setSubmitting(false);
              }
            }}
            data-testid="button-confirm-create-next-steps"
          >
            {inline ? "Apply checked items" : "Confirm and create tasks"}
          </Button>
        </DialogFooter>
    </>
  );
  return inline ? <section className="space-y-3 rounded-lg border bg-card p-4">{content}</section> :
    <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="w-[calc(100vw-2rem)] sm:max-w-5xl max-h-[90dvh] overflow-auto sm:resize">{content}</DialogContent></Dialog>;
}

/** Debounced cross-entity contact picker for the unpinned dialog. */
export type PickedContact =
  | { kind: "person"; id: string; label: string }
  | { kind: "organization"; id: string; label: string }
  | { kind: "household"; id: string; label: string };

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const ALL_CONTACT_KINDS: readonly PickedContact["kind"][] = ["person", "organization", "household"];

export function ContactPicker({
  value,
  onChange,
  kinds = ALL_CONTACT_KINDS,
}: {
  value: PickedContact | null;
  onChange: (v: PickedContact | null) => void;
  kinds?: readonly PickedContact["kind"][];
}) {
  const [q, setQ] = useState("");
  const debounced = useDebounced(q.trim(), 180);
  const enabled = !value && debounced.length >= 2;
  const params = { search: debounced, limit: 5 };
  const people = useListPeople(params, {
    query: { enabled: enabled && kinds.includes("person"), queryKey: getListPeopleQueryKey(params) },
  });
  const funders = useListOrganizations(params, {
    query: { enabled: enabled && kinds.includes("organization"), queryKey: getListOrganizationsQueryKey(params) },
  });
  const households = useListHouseholds(params, {
    query: { enabled: enabled && kinds.includes("household"), queryKey: getListHouseholdsQueryKey(params) },
  });

  const results = useMemo<PickedContact[]>(() => {
    if (!enabled) return [];
    const out: PickedContact[] = [];
    for (const p of kinds.includes("person") ? people.data?.data ?? [] : []) {
      out.push({
        kind: "person",
        id: p.id,
        label:
          p.fullName ??
          [p.firstName, p.lastName].filter(Boolean).join(" ") ??
          p.id,
      });
    }
    for (const f of kinds.includes("organization") ? funders.data?.data ?? [] : []) {
      out.push({ kind: "organization", id: f.id, label: f.name });
    }
    for (const h of kinds.includes("household") ? households.data?.data ?? [] : []) {
      out.push({ kind: "household", id: h.id, label: h.name });
    }
    return out;
  }, [enabled, kinds, people.data, funders.data, households.data]);

  if (value) {
    return (
      <div
        className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5 text-sm"
        data-testid="picked-contact"
      >
        <div className="flex items-center gap-2 min-w-0">
          <ContactKindIcon kind={value.kind} />
          <span className="truncate">{value.label}</span>
          <Badge variant="outline" className="text-[10px]">
            {value.kind}
          </Badge>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-6 w-6"
          onClick={() => onChange(null)}
          aria-label="Clear selected contact"
          data-testid="button-clear-contact"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <Input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={kinds.length === 1 && kinds[0] === "organization" ? "Search funders…" : "Search people, funders, or households…"}
        aria-label={kinds.length === 1 && kinds[0] === "organization" ? "Search funders" : "Search people, funders, or households"}
        data-testid="input-contact-search"
      />
      {enabled ? (
        results.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {people.isFetching || funders.isFetching || households.isFetching
              ? "Searching…"
              : "No matches."}
          </p>
        ) : (
          <ul
            className="max-h-48 overflow-y-auto rounded-md border divide-y"
            data-testid="contact-search-results"
          >
            {results.map((r) => (
              <li key={`${r.kind}-${r.id}`}>
                <button
                  type="button"
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-sm hover:bg-muted text-left"
                  onClick={() => {
                    setQ("");
                    onChange(r);
                  }}
                  data-testid={`pick-${r.kind}-${r.id}`}
                >
                  <ContactKindIcon kind={r.kind} />
                  <span className="truncate flex-1">{r.label}</span>
                  <Badge variant="outline" className="text-[10px]">
                    {r.kind}
                  </Badge>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : (
        <p className="text-xs text-muted-foreground">
          Type at least 2 characters.
        </p>
      )}
    </div>
  );
}

function ContactKindIcon({ kind }: { kind: PickedContact["kind"] }) {
  const cls = "h-3.5 w-3.5 shrink-0 text-muted-foreground";
  if (kind === "organization") return <Building2 className={cls} />;
  if (kind === "household") return <Home className={cls} />;
  return <UsersIcon className={cls} />;
}
