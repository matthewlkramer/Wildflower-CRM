---
status: ratified
last_verified: 2026-12-01
---

# Meeting-note links

## Which calendar meetings belong in the CRM

The shared `crmMeeting` service owns eligibility for calendar ingestion, meeting
lists, dashboard meeting cards and donor-meeting transcript imports. A meeting
needs at least one actual external invitee whose exact email address belongs to
an active CRM person. The calendar owner, team-user addresses, internal domains
and person suppression windows do not qualify. A known organization domain,
organization-only match, unknown external invitee, title or attendee count is
not sufficient. An external CRM person qualifies regardless of the meeting
title or size; never classify a meeting from its title.

Trip-window calendar rows remain a separate private scheduling/evidence source:
flights and other travel can be retained there without becoming CRM meetings.
Automatic calendar-note transcript capture uses the same rule (no prior gift,
pledge or grant-maker flag is required), retaining its shareability/privacy
requirements. Weekly staff development agendas and
manually authored notes are not auto-synced donor meetings.

Existing and newly disqualified CRM meetings are **automatically archived,
never deleted**. Archive state is derived live by the shared service from the
current attendee/person rule, historical admission, manual archives and explicit
staff restores. No sync cleanup updates or deletes the event, its notes,
attendees, links or tasks. One qualifying staff-calendar copy qualifies the
physical meeting; an incomplete older copy must not produce a false archive.

Meetings → **Archived by rule** (formerly Review inclusion) lists these across
all dates with bounded pages and existing privacy checks, independently of “No
notes needed.” **Restore meeting** saves a staff exception keyed to the physical
meeting in `calendar_event_inclusion_restores`. It remains restored on future
syncs, even if it still fails the rule. Explicitly archiving again clears that
exception and uses the existing manual archive. Manual archives are not undone
by a contact change.

A rule-archived meeting returns automatically as soon as an active qualifying
person/email link exists; no resync is required. Likewise, losing qualification
archives it immediately unless staff restored it. Admission remains historical
preservation metadata, not another eligibility rule: new raw trip-only rows have
NULL admission, and do not become CRM meetings or appear in this archive list.
Restoring a view does not invent qualifying attendees or bypass private-source
rules for automatic transcript capture.

The shared attendee line lists linked CRM people first with record links and
current organizations, followed by remaining external invitees by name/email.
An unmatched external invitee may be displayed but cannot qualify the meeting.
Team attendees remain separately available. Calendar event visibility and
private-note rules are unchanged.

### Release and review

Apply the additive migrations in development before checks. For 0286, production schema
receives one nullable timestamp column with `DEFAULT now()`. The initial column
default records historical admission for existing rows, including through
normal managed Publish; sync explicitly inserts NULL for new trip-only rows.
The idempotent file can also be human-run before publication:

```sh
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0286_crm_meeting_person_rule.sql
```

The production SQL command is human-run only. The initial default only adds
admission metadata, never changes notes, attendees or other meeting data.
Replaying the migration never fills newer NULLs. If the column already exists
without the reviewed default/initial population, stop for a separately reviewed
recovery instead of guessing which NULLs are historical.
Adding a correct person email association
can make a rule-archived meeting qualify without resync. Historical rows may contain an organizer
in their old attendee array; new ingestion stores actual human invitees only.
Legacy title/count configuration remains stored for compatibility but no
longer controls calendar ingestion.

#### Reviewed one-time historical archive at Publish

Apply `0289_calendar_meeting_inclusion_restores.sql` to development; managed
Publish adds only the restore-exception table for this change. The historical
archive is the **reviewed code rollout**, not a batch of destructive data writes:
once published, the same live predicate archives all admitted nonqualifying
meetings idempotently. There is no startup backfill, new sync cursor, copied
eligibility SQL or automatic production data-migration command.

**Before publishing**, run this read-only preview from the project root and
review its exact `physical_meetings` and `calendar_rows` counts:

```sh
PROD_DATABASE_URL="$PROD_DATABASE_URL" pnpm --filter @workspace/api-server exec tsx src/scripts/preview-meeting-rule-archives.ts --production
```

It uses the actual shared rule, runs SELECTs in a read-only transaction, returns
aggregate counts only, excludes existing manual archives/restores, and anticipates
0286's historical admission default if that column has not shipped yet. Re-run
immediately before Publish if contact/calendar data changed. The agent may also
compile its parameterized SELECT (`--emit-query`) and run it on the managed
production read replica; no production connection string is exposed.

After Publish, review **Archived by rule** and restore any exceptions. Repeated
Publish or sync does not duplicate archives or erase restore decisions. Removing
or changing a person link can change the count dynamically, by design. The
restore-exception table has no retention job and never rewrites meeting evidence.

A meeting note is one record, optionally anchored to one synced calendar event, and can be explicitly linked to any number of people, organizations, and households. None of those CRM links is "primary." A calendar-anchored note may have no CRM match yet; a standalone note needs a CRM link or a weekly development agenda.

`meeting_notes.person_ids`, `organization_ids`, and `household_ids` are the authoritative CRM links, following the existing free-form `notes` and `interactions` array pattern. The meeting workspace initially selects all calendar-matched records, lets staff remove incorrect matches or add other records, and never infers an exclusive person-versus-organization choice. A note appears once in each linked record's activity and meeting views. Promoted tasks inherit the complete set of note links.

The former `person_id`, `organization_id`, and `household_id` columns are migration-only compatibility columns. They must not be read or written by the new application. Migration 0272 backfills the arrays from them and removes the old XOR constraint. Their transitional constraint allowance exists only to admit old-app writes between migration and Publish; rerun 0272 immediately after Publish to backfill any such rows. Once that release window is closed and verified, a later cleanup can drop the legacy columns and tighten the constraint to array links or event only.

The calendar event remains the meeting's identity anchor and is unique on `meeting_notes`; linking several CRM records never creates duplicate notes. Calendar sync owns matched-record suggestions, while meeting-note links are staff-editable CRM associations and do not change when a person changes organizations.

## Capture and follow-up tasks

Voice dictation is cleaned for readability without summarizing distinct facts;
if cleanup fails, the original transcription remains available. Next-step
proposals use the shared Anthropic integration, concurrency limit, and retry
boundary. Only staff notes and source transcripts establish tasks: generated
summaries and earlier generated action items are not evidence of a commitment.
Each proposal must quote source evidence and duplicates are removed. The
task-only extraction action returns at most six explicit commitments; zero
tasks is valid. **Process notes** extends this same extractor and review
workflow to bounded sets of up to 40 tasks, profile additions/corrections,
CRM-grounded answers and post-meeting follow-up proposals.

### Process notes and review-only drafts

The workspace's **Process notes** button is below the source notes and before
Add task / Draft follow-up email. It previews the current unsaved source text:
processing does not silently save those notes, create tasks, update profiles,
create email drafts in Gmail or send mail. The existing proposal review renders
inline with checkboxes; staff can uncheck proposals, edit them, add missing tasks
and select actual team-user IDs (not free-text assignee names).

On automatic Zoom transcript arrival for an eligible, shareable CRM meeting,
the same processor saves **pending review-only proposals** in
`meeting_notes.action_items`, alongside the saved source/summary. This draft
persistence was explicitly approved so proposals survive reloads and are
available to other staff. There is no parallel proposal queue. No suggested
CRM change is applied automatically.

Only linked, visible people/organizations enter profile processing. Supported
profile text fields are details, about/aboutMe, website, LinkedIn and organization
priority-area notes. Each proposal shows **current → new**. Applying uses the
same profile commands and atomic audit as manual editing, with an expected-value
check under the row lock. Unsupported structured changes should be proposed as
review tasks rather than guessed mutations. Questions need quoted CRM evidence
for an answer; otherwise the processor proposes a research/preparation task.
Private mail and private calendar-linked notes are never processing context,
including when the current user owns them.

After a held meeting, the host/calendar owner (or note creator for standalone
notes) owns the follow-up. With missing information, this is a follow-up task
that waits for research/preparation; otherwise a ready-to-review email draft.
Applying an email proposal retains a reviewed draft on the meeting. **Open draft
in mail app** is separate; the user still reviews recipients and sends manually.
Meeting tasks also offer **Draft follow-up**, using the existing meeting draft
action once prerequisites are ready. There is no automatic sending.

Each selected proposal has a stable ID. Repeating Apply returns its existing
receipt/task rather than creating a duplicate. Each task and profile mutation
is audited through the shared app path. A batch can partially succeed if a
later item is refused; the UI reports that explicitly and retries keep completed
receipts. Changed notes/links require reprocessing before applying an unsaved
preview. Staff edits, applied proposals and linked tasks survive transcript
refreshes.

### Ownership and slipping next steps

Applied meeting steps require an active writable team owner. Unknown owners,
especially research/preparation, use **Admin → Users → Meeting next steps →
Unassigned next steps go to**, initially Erica Cantoni. The default resolves one
active account by exact name; absent/ambiguous matches fail explicitly.
Changing the setting never silently reassigns existing work.

Tasks assigned by this safety net appear in the fallback owner's ordinary open
tasks with **Unassigned — fallback owner**, separately from their actual owner
ID. Confirm/reassign clears the review flag. Clearing a meeting-task owner
routes it back to the configured fallback rather than leaving it orphaned.
Task promotion, the legacy review dialog and agenda assignment all use the
same task write boundary and record the source meeting note.

One shared SQL rule marks an open/waiting meeting step as slipping when its due
date is before today in Chicago, or it has no due date and is at least seven
days old. The owner's dashboard queries these separately so undated work is
not lost behind ordinary pagination. The existing create/reopen weekly-agenda
boundary includes them in **Meeting next steps needing review**, with idempotent
task links. It creates no extra tasks or nightly proposal pipeline. Private
meeting sources are excluded from the shared agenda.

### Release and reviewed historical backfill

`0287_meeting_next_step_ownership.sql` prepares the additive development schema:
one fallback-owner configuration table; nullable task source-note FK; a
non-null/default-false assignment-review flag; source index and owner-required
check. Managed Publish carries this schema to production. There is no startup
data migration.

After publishing, Matt reviews and runs the separate idempotent data step from
the repository root:

```sh
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0288_backfill_unassigned_meeting_steps.sql
```

This is **not automatic and has not been run in production by the agent**.
It respects an existing configured fallback, otherwise resolves Erica uniquely;
links already-promoted meeting tasks, assigns only unowned ones, and turns
pending unnamed/unowned meeting action items (including eligible old Tom Weber
next steps) into fallback-owned tasks with receipts and audit. Assigned tasks
keep their owners. It excludes private meetings and non-task proposals and
preserves the original note creation date on newly
backfilled historical tasks so undated old work is immediately flagged as
slipping rather than receiving a new seven-day grace period. It reports
aggregate counts, and is a no-op on replay. Missing/conflicting promoted links,
possible unlinked task duplicates, invalid dates or ambiguous fallback identity
stop and roll back the entire file. Historical generic tasks without a reliable
meeting link cannot safely be guessed; review and explicitly link those before
rerunning. Rehearsal tests run the exact file twice against isolated temporary
tables, not production or constituent records.

Meeting summaries and follow-ups use the closing exchange to reconcile earlier
requests, outcomes, and ownership. A funder's volunteered next step belongs in
the summary with its scope. Suggested tasks cover the CRM team's commitments.
For linked donors, analysis uses a bounded sample of shared email and earlier
meetings, notes, and interactions. Private mail and private calendar-linked
notes are excluded. History can clarify the relationship or what has already
been shared. Meeting source material establishes new commitments.

**Regenerate summary** on a saved donor meeting uses its source material and
optional reviewer observations. It refreshes the summary and suggested action
items, preserving linked tasks and action items marked as staff-edited. Review
observations apply to that run. Regeneration does not create tasks or send mail.

Opportunity follow-ups distinguish Wildflower deliverables, funder-owned
commitments, and material already shared. Meeting suggestions reconcile the
closing discussion and relevant shared email, then staff can track them on an
opportunity. The read status of shared material is independent of delivery.
The optional Wildflower deliverable starts a waiting item's check-in clock on
its recorded send date. The internal check-in uses a 14-day default and is
independent of the funder's agreed date. The point person sees due check-ins
on the dashboard. The app reviews subsequent shared replies in a linked email
thread for explicit resolutions and allows staff to record a check-in, resolve
the item, or reopen it. Meeting briefings include the tracked state.

The meeting workspace opens upcoming meetings with their briefing available
and past meetings with the saved summary and action items in view. Typed
notes, photos, dictation, recordings, and saved or added transcripts share
one source section. The Calendar link opens the original invitation.

On synced calendar meetings, attendance uses named speakers in saved timed
captions. Strong name matches identify invitees, and unmatched speaker names
are shown for review. An invitee with no speaking cue stays unconfirmed.
CRM absence edits take precedence and survive calendar sync.

The legacy Save-and-generate-tasks dialog saves the current source notes silently; Process notes previews do not. The independent Save
notes action keeps its save notification. The review dialog uses wrapped task
text, expands on desktop, fits mobile, and blocks repeated confirmation while
creation is pending. The Meetings owner filter is stored for each CRM account
in browser storage until the user changes it.

## Weekly development meetings

Meetings → Weekly development meetings opens a shared agenda for the selected
Chicago calendar week. The occurrence uses the regular meeting note with a
unique week as its anchor. It can exist before any CRM donor or synced
calendar event is attached. Staff can reorder and run the agenda, add public
findings or shared Grant Leads, pick donors, and record item-level notes and
decisions. The donor panel shows the relationship owner, open asks and
pledges, recent interactions, and open tasks.

Agenda tasks use regular CRM tasks. Staff choose the assignee and may set a
due date. Pending or deferred discussion items and their open tasks carry
forward to the next agenda, with prior decisions retained in history. Staff
can filter meeting history by donor and review linked task statuses.
Concurrent edits are checked against the saved agenda item revision.

Staff can paste or upload a transcript into the occurrence to generate a
summary and proposed next steps. The existing summary-only privacy preference
still controls raw transcript retention. Suggestions from saved discussion
notes use the existing evidence-based task proposal workflow. Staff choose
the agenda item and assignee before creating a task. The
[Zoom transcript integration](zoom-integration.md) imports transcripts
automatically for the configured development series and matched donor calls
once enabled.

Apply database migration 0279 after 0272 and before publishing the app that
opens development agendas. Migration 0279 extends the meeting note anchor
constraint and creates the agenda and funder scan tables. Keep the 0279
constraint in place for existing weekly agendas.

## Weekly development meetings

Open the weekly agenda from Team Operations. The same meeting URLs continue to
serve upcoming and historical agendas. Standing check-ins come first, followed
by discussion and decisions. New agendas follow National Development's
Talkspirit sequence of team check-in, standing checklists, development metrics,
and project updates. The checklist includes reminders at their existing
weekly, twice-monthly, monthly, and quarterly cadences.
When a week is created or its current or upcoming agenda is reopened,
unfinished discussion items and items with open tasks are carried from the
previous agenda, including work added after the next week was first opened. Their discussion notes, donor and
finding links, and open task references follow them. The prior agenda keeps its
own decisions and remains linked from the new item. Each week has one shared
agenda. Reopening it keeps one copy per carried item and respects removals.

Mark complete records that an item was discussed. Remove from agenda is
available for items without saved notes, decisions, or tasks.
