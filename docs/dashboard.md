---
status: current-status
last_verified: 2026-12-01
---

# Personal dashboard

## Meeting next-step ownership alerts

The Open tasks card separately queries the current user's slipping meeting
steps (overdue, or undated for seven days), using the server's shared rule
also consumed when the weekly development agenda is created/reopened. It
shows the total and first 25, with source meeting and follow-up drafting
actions. Fallback-owned tasks retain an **Unassigned** review label and
quick confirm/reassignment control. See `meeting-notes.md` for the admin
setting, review boundary and human-run historical backfill.

Customize dashboard lets each signed-in user hide and restore cards. Visibility is stored per CRM user ID in this browser's local storage; it is not synchronized between devices. The dashboard uses compact headers and meeting rows, and groups past-meeting and thank-you cards side by side on wide screens. Hidden standalone cards are unmounted, so their card-specific queries do not run; the shared dashboard summary still supplies the fiscal-year heading. New accounts retain all cards by default. Data cleanup and integrity is the former Worklists card; its contents and API-owned counts are unchanged.

Past meeting follow-ups considers the user's 50 most recent CRM-matched calendar events within the last 60 days. It respects the existing no-notes-needed dismissal, excludes cancelled and still-running meetings, and uses the API's `hasMeetingNotes` and `hasNextSteps` flags. It highlights missing notes or missing next steps, not task-completion status. The link to Meetings opens the full work queue.

Gifts needing thank-yous lists the viewer's ten most recent active gifts with no recorded thank-you sent date, using the existing owner and thank-you presence filters and the global entity scope. The recorded sent date remains authoritative; this card does not infer acknowledgements from attachments or email content.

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
dashboard for updates.
