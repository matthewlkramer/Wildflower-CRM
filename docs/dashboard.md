---
status: current-status
last_verified: 2026-12-01
---

# Personal dashboard

## Priorities and email delivery state

Top priorities is one table for funders and individuals, with All / Funders /
Individuals filters (All by default), the existing Mine / Team scope, and
largest open opportunity first. It shows owner, open opportunities, open tasks,
recent threads, gift/pledge summary and People. People shows four links initially,
then an expandable remainder: active affiliated people for a funder, current
organizations and the primary household for an individual. Anonymous identities
and private subjects retain their server-side masking.

Unsent Gmail messages have a **Draft** tag on priority threads, activity feeds
and the message detail dialog. `emailDeliveryState.ts` owns the delivery/reply
derivation. Gmail's DRAFT label is retained as a source fact; From and the
legacy sent/received direction alone are not proof that mail was sent.
Drafts do not advance evidence-derived contact dates, clear reply flags or
become sent thank-you acknowledgements.

“Donor replied — awaiting our response” requires a delivered incoming message
whose sender is the person, funder or a current funder contact, not merely a
message containing them in To/Cc. Later delivered outreach to that sender
(including another thread) clears a stale flag; a draft does not. Consumer
email domains are never treated as whole funder domains. Private subjects are
still visible only to their mailbox owner. The displayed dates remain Gmail
internal timestamps; the fix does not relabel old messages with a newer year.

## Meeting next-step ownership alerts

The Open tasks card separately queries the current user's slipping meeting
steps (overdue, or undated for seven days), using the server's shared rule
also consumed when the weekly development agenda is created/reopened. It
shows the total and first 25, with source meeting and follow-up drafting
actions. Fallback-owned tasks retain an **Unassigned** review label and
quick confirm/reassignment control. See `meeting-notes.md` for the admin
setting, review boundary and human-run historical backfill.

Customize dashboard lets each signed-in user hide and restore cards. Visibility is stored per CRM user ID in this browser's local storage; it is not synchronized between devices. The dashboard uses compact headers and meeting rows, and groups past-meeting and thank-you cards side by side on wide screens. Hidden standalone cards are unmounted, so their card-specific queries do not run; the shared dashboard summary still supplies the fiscal-year heading. New accounts retain all cards by default. Data cleanup and integrity is the former Worklists card; its contents and API-owned counts are unchanged.

Past meeting follow-ups considers the user's 50 most recent CRM-matched calendar
events within the last 60 days, excluding cancelled and still-running meetings.
It uses actual notes/next-step evidence plus separate **No notes** and **No next
steps** decisions. Each action uses the same audited physical-event disposition
as Meetings and applies across calendar copies, without creating/deleting notes
or tasks. On the dashboard, dismissing one requirement leaves the other visible
if it is still missing. The notes-focused Meetings history keeps its existing
`excludeNotesNotNeeded` filter. Status badges distinguish real evidence from
“not needed.” Read-only users cannot dismiss requirements.

Gifts needing thank-yous uses the viewer's ownership and global entity scope.
The server's `needsThankYou` filter is applied before paging: active gifts with
no sent date, no explicit dismissal, and no organization donor typed
`government`. It never guesses government status from a name. Rows show the
masked donor identity, not the gift label. **No thank-you needed** is an audited,
reversible metadata edit with Undo; it never records a sent date. Like other
gift edits, existing validation and closed-year controls still apply.
Both side-by-side reminder cards show at most five rows and provide View all
links. The gifts link opens `?needsThankYou=true`; ordinary list filters and
saved views remain available.

The Moves, Application/close deadlines, and Projections navigation cards are also individually available in Customize dashboard and use the same account/browser preferences.

Upcoming meetings lets CRM editors archive a synced meeting for the team.
Both meeting cards use the shared attendee-based inclusion rule documented in
`meeting-notes.md`, not organization-domain matches or title heuristics. They
use the same linked-person/organization and remaining-external attendee line
as Meetings and the workspace header. Existing and newly non-qualifying meetings
are automatically archived reversibly by that same rule. Meetings → Archived
by rule offers persistent staff restores; adding a qualifying person email
brings a meeting back automatically. New trip-only calendar rows do not qualify.
The archive applies to each CRM copy of that physical event, including in
meeting lists, activity feeds, and the meeting workspace. The dashboard offers
Undo after archiving. Google Calendar, existing notes, and the Trip Planner
calendar used for availability remain independently available.

This week in fundraising shows up to five actionable findings from the last
seven days, ranked by category, application urgency, relationship signals,
strategic fit, and source quality. The card combines verified public findings
with team-shared Grant Leads from Email Intelligence. Reviewers can mark a
finding useful, dismiss it, or add it to a development agenda. Reviews apply
to the team. Fundraising brief groups recent findings by funder and shows
successful, partial, and failed checks separately. The pilot uses the CRM
dashboard for updates. Its compact view uses one line per finding with icon
actions. The opportunity-size selector offers $5,000 / $10,000 / $25,000 /
$50,000 / $100,000, default $50,000. It filters only funding-opportunity
findings, before ranking/paging; it never queries or filters gifts. Recognized
lead-amount ranges use their ceiling. Unknown opportunity amounts are excluded
at a threshold, but remain available in the full findings view. News and other
non-opportunity findings are unaffected. No weekly development agenda behavior
or records were changed.

Accounting Data, FY Report, Reporting Deadlines and Projections are under
Team Operations; their existing URLs and access controls are unchanged.

## Publish steps for the Dec 1 dashboard review

1. Review the normal managed schema diff. This request adds only four defaulted
   boolean columns in `0290_dashboard_draft_and_followup_dispositions.sql`:
   Gmail draft state, gift thank-you dismissal, and the two independent meeting
   dispositions. The development schema is prepared. Preserve the previously
   reviewed meeting-inclusion rollout steps; the archive preview remains a
   separate read-only preflight.
2. Publish is human-initiated. No startup data backfill or agenda mutation runs.
3. Cached messages from before this release do not contain historical Gmail
   labels. New ingestion, backfill and relevant Gmail label-history updates now
   retain delivery state, but cannot infer every old unsent draft from From.
   For the one explicitly reviewed November 29 legacy draft, first confirm it
   is still unsent in Gmail, then run the guarded, idempotent repair **after**
   the new column exists, from the repository root:

   ```bash
   psql "$PROD_DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0291_reviewed_nancy_draft_correction.sql
   ```

   Expected first-run correction: **one** cached message; repeat runs: zero.
   It stops if the identifying metadata no longer yields exactly one record.
   Do not run it if that draft has since been sent. It changes only its draft
   flag, not dates, content, recipients, gifts, tasks, cursors or agenda entries.
   Other pre-release cached drafts require provider metadata revalidation rather
   than a guessed bulk classification.
