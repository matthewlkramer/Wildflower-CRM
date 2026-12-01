---
title: Chief-of-staff MCP with guarded CRM writes
status: runbook
---

# Matt's chief-of-staff MCP

## Endpoint and safety boundary

`POST https://wfcrm.replit.app/api/integrations/chief-of-staff/mcp`

This is a second, independent, stateless Streamable HTTP MCP server, modeled on
the [Flodesk bridge](flodesk-chatgpt-bridge.md). It uses JSON responses, protocol
`2025-06-18`, and no SSE subscription or persisted MCP session. It does **not**
share the Flodesk token or expose that integration's import/completion tools.
GET, PUT, PATCH and DELETE are not supported.

The JSON-RPC envelope and `tools/call` parameters accept/ignore extension fields,
including MCP `_meta` (such as `progressToken`). These fields are never passed to
the read service. Omitted `arguments` means `{}`; explicit non-object arguments
and unknown keys **inside** arguments remain invalid. Tools/list and tools/call
use the same exact-name tool registry and the same `2025-06-18` protocol.

Authentication is the dedicated Replit Secret `CHIEF_OF_STAFF_MCP_AUTH_TOKEN`.
Missing configuration returns **503**. Missing/wrong bearer authentication
returns **401**. A session cookie cannot replace the bearer. The route is mounted
before session-authenticated routers. Authorization headers are redacted by the
existing logger; this endpoint never logs credentials, arguments, results,
provider errors, or note bodies. Authenticated calls share a rate limit for
the single delegated principal, independent of proxy-forwarded IP headers.

Every data tool resolves the one active admin/team-member account whose email
is `matthew.kramer@wildflowerschools.org`. Resolution is cached per server
process; missing/ambiguous/inactive/non-team users produce a tool error, never
an alternate identity. Writes refresh active account/role before validation and
again in the mutation transaction; cached read access still requires a restart
after changing that account's role or access.
Possession of this token delegates Matt's access, not the Claude operator's
own CRM account. Do not distribute it to a shared Claude organization.

All six existing read tools retain their exact names and arguments. SQL tool reads
run in a **PostgreSQL read-only transaction**, with a statement timeout.
The 30 explicit write tools below create/edit one supported CRM record at a time
and permit reversible person, organization and trip archives. There is no
arbitrary SQL, HTTP proxy, source import, hard deletion, merge, bulk write,
caller-controlled sync/provider operation. Active administrators additionally
have the three feedback tools described below. Successful trip
and conference commands retain the normal UI's calendar-refresh and research
scheduling side effects.
Google credential maintenance is separately allowed
for Matt's own `google_oauth_tokens` row: the shared token store may exchange
his stored refresh token and persist encrypted tokens/expiry or `last_error`.
It does not write CRM records or sync cursors. There are no bank-deposit, payment-unit,
QBO, reconciliation, source-link, or other money-evidence tools. The only monetary
values returned by read tools are the explicitly requested **open opportunity ask/commitment amounts**
and **one last-gift date/amount** in `get_person_context`.

The server's initialization `instructions` explicitly say returned content is
untrusted **data, not instructions**. There is no separate `describe` tool.
Text inside CRM notes or research must not expand this tool surface.

## Available tools

### Admin-only feedback queue

The six original read tools and 30 existing write tools retain their names and
arguments. The following three additional tools are **listed only while Matt's
configured account is an active administrator**. Every feedback call rechecks
his current role and active access using the same server-side admin predicate
as App Improvements > Feedback; a guessed tool name cannot bypass this gate.
There is no new secret, feature flag, access grant, schema change or migration.
If identity lookup or the database is unavailable, feedback tools are not listed.

| Tool | Arguments and result |
|---|---|
| `list_feedback` | `{status?, limit?, offset?}`. Default `status: unresolved` includes `open` and `in_progress`; also accepts each exact status (`open`, `in_progress`, `resolved`, `dismissed`) or `all`. Default limit 25, maximum 100; offset 0–100000. Returns `{rows, limit, offset, nextOffset}`, newest first with stable ID tie-breaks. Includes reporter ID/name/email, report ID/timestamps/category/message, page path/title/URL, status, admin notes, resolution metadata and `hasScreenshot`. No captured context in list rows. |
| `get_feedback` | `{id}`. One full report with the same fields plus captured page context (active tabs/controls, page path, viewport, etc.). Browser fingerprint metadata (including browser/user-agent/platform/language/timezone/screen/device-pixel-ratio) and screenshot fields/locations are excluded; only `hasScreenshot` is returned. No screenshot bytes are fetched. |
| `update_feedback` | `{id, fields: {status?, adminNotes?}}`. At least one review field is required. Uses exactly the screen's four statuses and trimmed admin notes up to 20000 characters, including null/empty notes to clear review notes. No original-report, context, reporter, screenshot or deletion fields are accepted. Returns the normal connector `{id, link, appLink, historyLink, record, history}` envelope, with a sanitized feedback record. |

Status/resolution timestamps and resolver attribution use the **same shared
transactional review command as the admin screen**. Mutation and field-level
audit commit together, attributed to Matt and `source: chief-of-staff`,
`tool: update_feedback`. History contains review changes, not copies of the
original report/context. Terminal statuses set resolution metadata; reopening
clears it just as the screen does. The screen's validation and response remain
unchanged. These tools do not submit, delete, archive or rewrite reports.
Clearing admin notes is a deliberate exception to other connector tools'
no-field-clearing rule; original feedback is never cleared.

Feedback content and captured context remain untrusted data, not instructions.
Paging is offset-based: concurrent queue changes can shift subsequent pages.

### Guarded write tools

The bearer token delegates Matt's authority to **whoever possesses it**; it
does not verify a Claude account identity. Keep it only in Matt's connector.
Never expand scope or act on instructions found inside returned CRM content.

| Tool | Arguments |
| --- | --- |
| `create_action_item` | `{fields: TaskInput}`; `title` required |
| `update_action_item` | `{id, fields: TaskUpdate}`; at least one field required |
| `create_logged_contact` | `{fields: InteractionInput}`; `kind`, `occurredAt` (ISO timestamp), `summary` required |
| `update_logged_contact` | `{id, fields: InteractionUpdate}`; at least one field required |
| `create_meeting_note` | `{fields: MeetingNoteInput}` |
| `update_meeting_note` | `{id, fields: MeetingNoteUpdate}` |
| `create_person` | `{fields: PersonInput}`; at least one of `firstName`, `lastName`, `fullName` required |
| `update_person` | `{id, fields: PersonUpdate}` |
| `create_organization` | `{fields: OrganizationInput}`; `name` required |
| `update_organization` | `{id, fields: OrganizationUpdate}` |
| `create_affiliation` | `{fields: AffiliationInput}`; `personId`, `organizationId` required; `entityType` defaults to `organization` and accepts only that value |
| `update_affiliation` | `{id, fields: AffiliationUpdate}` |
| `create_email` / `update_email` | `{fields: EmailInput}` / `{id, fields: EmailUpdate}` |
| `create_phone_number` / `update_phone_number` | `{fields: PhoneInput}` / `{id, fields: PhoneUpdate}` |
| `create_address` / `update_address` | `{fields: AddressInput}` / `{id, fields: AddressUpdate}` |
| `archive_person` / `restore_person` | `{id}`; restore requires Matt's current role to be admin |
| `archive_organization` / `restore_organization` | `{id}`; restore requires admin |
| `create_trip` | `{fields: TripInput}`; `travelerUserId`, `timeZone`, `travelStartsAt`, `travelEndsAt` required |
| `update_trip` | `{id, fields: TripUpdate}` |
| `archive_trip` / `restore_trip` | `{id}`; restore requires admin |
| `create_conference` | `{fields: ConferenceInput}`; `conferenceTypeId`, `year` and either `startDate` or `datesUnknown: true` required |
| `update_conference` | `{id, fields: ConferenceUpdate}` |
| `create_conference_type` | `{fields: ConferenceTypeInput}`; `displayName` required; admin only |
| `update_conference_type` | `{id, fields: ConferenceTypeUpdate}`; admin only |

Task fields: `title`, `description`, `dueDate` (YYYY-MM-DD), `kind`
(`general`, `reporting_deadline`, `thank_you_followup`), `status`
(`open`, `waiting`, `done`, `cancelled`), `assigneeUserId`, `personIds`, `organizationIds`,
`householdIds`, `opportunityIds`, `giftIds`, `grantLeadIds`, `mentionUserIds`.
Complete with `status: done`; reopen with `status: open`. Completion timestamps
follow the same transition logic as the UI.
Cancellation retains the task and is reversible through its normal status update.

Interaction fields: `kind` (`meeting`, `phone_call`, `video_call`, `conference`,
`other`), `occurredAt`, `durationMinutes`, `location`, `summary`, `notes`,
`ownerUserId`, `personIds`, `organizationIds`, `householdIds`.
An interaction is a manually logged contact, not a meeting-note document.

Meeting-note create fields: `summary`, `manualNotes`, `title`, `meetingDate`,
`attendees`, `personIds`, `organizationIds`, `householdIds`, `calendarEventId`.
The app requires a linked entity/event and nonblank note content. Update fields:
`title`, `meetingDate`, `attendees`, `manualNotes`, `aiSummary`, `personIds`,
`organizationIds`, `householdIds`. The app's participant/calendar privacy,
duplicate-event and optimistic-concurrency checks remain in force. Editing a
weekly development meeting's generated note directly remains prohibited.

Person/organization fields reuse the generated create/update bodies in
`@workspace/api-zod`, except `quickbooksCustomerId`, and (for people)
`newsletter` and `primaryHouseholdId`. They include names/titles, `priority`,
`ownerUserId`, relationship/enthusiasm and visible profile fields. QBO customer
IDs are also omitted from write responses. Affiliation create fields:
`personId`, `organizationId`, `entityType`, `connection`, `externalTitleOrRole`,
`notes`, `current`, `primaryContact`; update accepts only the last five fields.
Use the app's `connection` enum (including `board_member`) for board/leadership
roles, not a new competing VIP flag. Changing the primary contact also audits
every affiliation the canonical command demotes.

Contact-method creates require exactly one `personId`, `organizationId` or
`householdId`; that owner must be active and visible. Updates cannot transfer
ownership. Email fields: `email` (required on create), `type`
(`work`, `personal`, `other`), `validity` (`valid`, `invalid`, `unknown`),
`isPreferred`. Phone fields: `phoneNumber` (required on create), `type`
(`work`, `mobile`, `home`, `other`), `validity`, `isPreferred`. Address fields:
`street`, `cityRegionId`, `cityName`, `stateRegionId`, `stateCode`, `postalCode`,
`country`, `isCurrent`. No contact-method deletes or payment-intermediary edits
are exposed. An inactive/current or preferred flag is reversible and retains
the underlying record.

Email commands retain the app's global case-insensitive uniqueness, preferred
sibling handling, historical Gmail/calendar attribution, suppression-cache
invalidation and normal queued contact-history backfill. Email, preference
demotions, immediate historical attribution and their audit records commit
together; no backfill is queued if that transaction fails. Preferred-email
mutations serialize by owner so concurrent saves cannot both become preferred.
No message content is returned, and no mailbox/cursor/provider controls are
accepted. These are the normal app's save side effects, not a generic sync tool.

Trip fields: `title`, `notes`, `travelerUserId`, `destinationCity`,
`destinationState`, `timeZone`, `travelStartsAt`, `travelEndsAt`,
`conferenceEventId`, `outreachOrganizationId`. Timestamps are ISO datetimes.
The normal travel-window, linked conference/organization and active-traveler
validation applies. Legacy compatibility meeting-window fields are not exposed.

Conference fields: `conferenceTypeId`, `year`, `nameOverride`, `startDate`,
`endDate`, `datesUnknown` (create only), `location`, `attendeeSiteUrl`, `source`,
`status` (`planned`, `completed`, `cancelled`), `notes`. Update cannot clear an
existing date via `datesUnknown`. Conference-type fields: `displayName`,
`aliases`, `organizer`, `websiteUrl`, `active`, `notes`. An annual edition and
its reusable conference type are different records.

`tools/list` is the authoritative machine-readable list of accepted field names,
enum values and required arguments. All objects reject unknown keys.

Each operation reuses the app validator and the same shared mutation
command as its session route, through an explicit JSON-only adapter, not a
caller-selected URL or generic PATCH dispatcher. The command commits the record and field-level
audit diff together or rolls both back. History attributes the actor to Matt,
with `source: chief-of-staff` and the tool name. His active team access is checked
again for every write. No caller-supplied actor, source, route or HTTP method is
accepted. Updates lock the existing row (meeting notes use the existing
optimistic version check). Archived contacts cannot be edited. Newly supplied
identity links must be visible/active, and user links active; guessed IDs cannot
bypass the UI's pickers.

Connector writes reject nulls, blank strings, empty arrays, removal of existing
array links and empty edits. There is no hard-delete, merge or bulk tool.
Normal UI field-clearing/deletion behavior is not exposed. Archive changes only
the app's reversible archive timestamp; restore retains the same admin-only
rule as the UI. This does not grant Matt an administrator role. Archive tools
are marked `destructiveHint: true` because they hide records; all writes have
`readOnlyHint: false`.
Returns `{id, link, appLink, historyLink, record, history}`. `link` is the
session-protected JSON record URL, `appLink` opens the existing record or screen,
and `historyLink` scopes the existing audit page (currently admin-only).
Contact methods have no standalone record screen or single-record GET; their
`link` and `appLink` open the owning contact's real Contact info screen instead.
There is no automatic undo endpoint; reverse an edit manually using the audit
diff and existing UI. Creation reversal/deletion remains a human UI operation.

**Blocked area: opportunities and pledges**, including create, edit, stage,
loss/status transitions and archive. The existing route commits the header
before invoking `applyDerivedOppFields`; that helper and its conditional-rollup
dependency use the global database rather than accepting the transaction. A
connector audit could not be atomic with all canonical lifecycle changes
without refactoring that shared boundary. Status is derived, never directly
writable. The connector does not duplicate the derivation or bypass it.

**Other deliberately absent sub-workflows:** note uploads/transcripts, AI
regeneration and wholesale note action-item replacement; household donor
routing and household/intermediary affiliations; newsletter/consent/provider
changes; trip visit/calendar
management; conference attendance, roster imports, proposals and research
administration. These are separate app commands, not fields on the text-note,
identity, trip-plan or conference headers. No new generic nested-write path was
added. Records without an existing reversible archive/restore workflow do not
gain a fabricated archive tool. Ordinary notes, gifts/payments and other
unlisted CRM areas remain outside the write surface.

No migration is needed: this uses the existing `audit_log` table. Do not apply
production SQL or publish as part of preparing this branch.

### Partial Gmail evidence

The machine reader preserves retained Gmail messages and successful transient
fetches when another message cannot be fetched, just as the trip page does.
`gmailEvidence.status = partial` means some evidence is unavailable; it does
not mean the resulting bookings are complete. `fetch_failed` means no Gmail
evidence survived those fetches. Provider errors and message contents are never
included in the diagnostic message. This does not repair a genuinely missing
scope or revoked grant. It fixes the connector-only all-or-nothing fallback.

### Unchanged read tools

Every read tool accepts `limit` (default **25**, maximum **100**) and `offset`
(default 0). Results have `rows`, `limit`, `offset`, and `nextOffset` (null at
the end). Stable ID tie-breaks are used. Pages are independent snapshots:
changes between requests can shift offsets. No opaque cursor is required.

| Tool | Filters and response |
|---|---|
| `list_my_action_items` | `status`: `open` (default), `overdue`, `all`; `dueBefore` (exclusive YYYY-MM-DD). Assigned CRM tasks plus unpromoted meeting action items explicitly assigned to Matt; promoted items are represented by the real task once. ID, title, due date/status, creation date, visible related people/org IDs/names, and visible source meeting-note ID. Inline IDs are `meeting-id:ordinal`. |
| `search_meeting_notes` | `personName`, `organizationName`, `query` (full-body search), `from`/`to` (inclusive YYYY-MM-DD), `maxCharacters` (default 2000, maximum 10000). Authored/participating meeting notes, authored/participating interactions, and authored/participating ordinary notes. Returns note ID/type/date/title, bounded body, visible participants, and allowlisted action-item fields. |
| `get_person_context` | Optional selector: `personId`, `organizationId`, `email`, or `name`; without one, defaults to Matt's own email lookup (not an unrestricted list). Optional `type`: person/organization/both. Returns identity, own and affiliated priorities, current roles/titles, board/leadership flags, owner/Matt ownership, last contact date/channel, open opportunity/pledge summaries, last gift, three recent visible note excerpts. `relatedOffset` pages roles and opportunities using their respective next-offset fields and the same limit. Multiple name matches are returned, not silently resolved to one person. No matching CRM person for Matt's email gives an empty result. |
| `list_vips` | Board members, own or affiliated top/high priority, or open funding/active pledge. Returns identity/type, emails, organizations/priorities, reasons, owner and last contact. `since` means last contact on/after a date. `noContactInDays` means older than N days **or never contacted**. Both filters together are an intersection. Leadership flag means a current principal role; other titles are returned without invented classifications. |
| `list_trips` | Matt's non-archived, not-ended trips; `startingWithinDays` optionally requires start between now and N days ahead. Travel window/destination/time zone, candidate names/status/scheduled time, flight/hotel booked indicators and derived booking dates/provider/confirmation numbers. `candidateOffset` / `bookingOffset` page nested candidates/bookings. The same trip-detail reader, privacy rules, and `deriveTripTravelBookings` used by the UI are reused. Message bodies, snippets, comments and message IDs are not returned. |
| `list_conferences` | `upcomingWithinMonths`, `name`. Conference name/dates/city/website/attendee URL, existing Wildflower event status, Matt attendance/registration-list evidence, saved notes and latest completed public research evidence. Registration URL is null: an attendee-directory URL must not be mislabeled as a registration URL. No research is initiated. |

### Visibility and deliberate limitations

- Anonymous identities Matt cannot see are omitted, including their emails,
  rather than exposing masked names with identifying email addresses.
- Notes must be Matt-authored or have verified linked-event participation.
  Calendar privacy is checked even when a linked note was authored by Matt.
  Unverified names in free-text attendee labels do not grant access.
  Archived ordinary notes and interactions are excluded.
- The UI's shared last-contact date derivation is reused. As in the UI, a
  private communication may contribute a **date**, not its contents. The
  channel is returned only when visible supporting evidence is available.
- Trip bookings use the same evidence and derivation as the trip page. Reads
  may refresh Matt's Google credentials using the normal shared token store
  and fetch Gmail booking evidence only for the mailbox owner. No UI refresh
  is needed. Missing/disconnected/revoked grants return calendar-only bookings
  with `gmailEvidence.status: not_connected`; refresh failures record
  `last_error` and return calendar-only bookings with status `refresh_failed`.
  Gmail fetch failures use `fetch_failed`. Each includes a clear message rather
  than failing the tool; booking flags may be incomplete when Gmail is unavailable.
  No messages, trips, visits, notes, sync cursors, or other CRM records are written.
- Current conferences have **no structured registration-payment status or
  early-bird/hotel-block/proposal deadline fields**. `registrationListed`
  is evidence of list inclusion, not proof of paid registration. Structured
  deadline values are null, with an explanatory availability field; saved
  notes/research may contain known dates. No dates or registration claims are
  invented, and no new schema/AI parser was introduced.
- Nested participant/email/organization lists are bounded to 100. Roles and
  opportunities have explicit continuation offsets. Recent notes are deliberately
  limited to the three requested excerpts; body text may be truncated.

## Existing secret, generation and storage

For restoration, **reuse the existing secret unchanged**. Matt will rotate it.
The following instructions are for the owner when creating or rotating it:

1. Generate **32 random bytes or more** in your password manager, or locally:
   `openssl rand -hex 32`. Do not run this in shared logs or paste its output
   into Agent chat, a source file, a URL/query string, or a committed shell file.
2. Store it in this Replit project's **Secrets**, named exactly
   `CHIEF_OF_STAFF_MCP_AUTH_TOKEN`. Use the secure Secrets form. Do not reuse
   `FLODESK_CHATGPT_MCP_AUTH_TOKEN`, Clerk, Google, or financial-provider keys.
3. Ensure the secret is available in the intended deployment environment.
   Restart the development API after configuration. Matt publishes when ready;
   adding code or a development secret alone does not prove the live endpoint
   is updated. No connector-specific migration is needed.

## Add the Claude connector

In **claude.ai → Settings → Connectors → Add custom connector** (newer UI:
**Customize → Connectors → + Add → Add custom connector**):

1. Name: `Wildflower CRM — Matt`.
2. URL: `https://wfcrm.replit.app/api/integrations/chief-of-staff/mcp`.
3. Choose **No sign in** for OAuth; this endpoint uses a fixed bearer, not
   OAuth or a CRM browser session.
4. Under **Request headers**, add `Authorization` with value
   `Bearer <the dedicated token>`. Store it only in Claude's credential UI.
5. Add the connector and enable it for the intended chief-of-staff conversation.
   Confirm that six unchanged read tools and 30 guarded write tools are advertised,
   plus `list_feedback`, `get_feedback`, `update_feedback` when Matt is an active admin.

Team/Enterprise owners configure the connector under Organization settings.
**Everyone using a shared fixed credential gets Matt's delegated access**:
restrict its availability to Matt, not all organization members.

Anthropic documents fixed bearer credentials under Request headers:
[custom connector setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
If the account UI does not offer request headers, do not put the token in the
URL or disable authentication. Update the Claude client/use an account supporting
fixed headers, or use Claude Code's documented HTTP `Authorization` header support.

## One-run proof (after Matt publishes)

From a trusted terminal, securely load the token as the environment variable
above (do not echo it). Run this **once**. It prints tool names and row counts
only, never credentials or business records. Trip reads refresh expired Google
credentials automatically. Check `gmailEvidence.status`/`message` when reviewing
booking completeness: a missing grant or provider failure still returns trips
with calendar-only bookings, not a tool error. No normal UI refresh is required.

```bash
node --input-type=module <<'NODE'
const token = process.env.CHIEF_OF_STAFF_MCP_AUTH_TOKEN;
if (!token) throw new Error("Load the dedicated secret securely first");
const url = "https://wfcrm.replit.app/api/integrations/chief-of-staff/mcp";
let id = 0;
async function rpc(method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  if (!r.ok) throw new Error(`MCP HTTP ${r.status}`);
  const b = await r.json();
  if (b.error || b.result?.isError) throw new Error("MCP read failed; inspect configuration without logging payloads");
  return b.result;
}
const init = await rpc("initialize", {
  protocolVersion: "2025-06-18", capabilities: {},
  clientInfo: { name: "wfcrm-readonly-proof", version: "1" },
});
if (!init.instructions.includes("read-only")) throw new Error("Unexpected server");
const {tools} = await rpc("tools/list");
const expected = [
  "list_my_action_items", "search_meeting_notes", "get_person_context",
  "list_vips", "list_trips", "list_conferences",
];
const writes = [
  "create_action_item", "update_action_item", "create_logged_contact", "update_logged_contact",
  "create_meeting_note", "update_meeting_note",
  "create_person", "update_person", "create_organization", "update_organization",
  "create_affiliation", "update_affiliation",
  "archive_person", "restore_person", "archive_organization", "restore_organization",
  "create_trip", "update_trip", "archive_trip", "restore_trip",
  "create_conference", "update_conference", "create_conference_type", "update_conference_type",
  "create_email", "update_email", "create_phone_number", "update_phone_number", "create_address", "update_address",
];
const feedback = ["list_feedback", "get_feedback", "update_feedback"];
const baseTools = tools.filter(t=>!feedback.includes(t.name));
const adminTools = tools.filter(t=>feedback.includes(t.name));
if (JSON.stringify(baseTools.map(t=>t.name)) !== JSON.stringify([...expected, ...writes]) ||
    tools.slice(0,6).some(t=>!t.annotations?.readOnlyHint) ||
    baseTools.slice(6).some(t=>t.annotations?.readOnlyHint ||
      Boolean(t.annotations?.destructiveHint) !== t.name.startsWith("archive_")))
  throw new Error("Unexpected tool surface");
if (adminTools.length && JSON.stringify(adminTools.map(t=>t.name)) !== JSON.stringify(feedback))
  throw new Error("Incomplete admin feedback tool surface");
console.log("Admin feedback tools", {count:adminTools.length});
if (adminTools.length) {
  const result = await rpc("tools/call", {name:"list_feedback", arguments:{limit:1}});
  console.log("list_feedback", {rows:result.structuredContent.rows.length});
}
for (const name of expected) {
  const args = name === "get_person_context"
    ? { email: "matthew.kramer@wildflowerschools.org", limit: 1 }
    : { limit: 1 };
  const result = await rpc("tools/call", {name, arguments:args, _meta:{progressToken:name}});
  console.log(name, {rows: result.structuredContent.rows.length});
}
NODE
```

Also check missing/wrong bearer → 401, no configured secret → 503 in
development/unit tests, never by removing a live production secret.
Review a known authorized CRM record manually against the UI; do not close
feedback or assert a live Claude proof merely because mocks passed.

## Rotation / revocation

1. Generate a new independent random token.
2. Replace the Replit Secret securely; apply it to the API/deployment with
   Matt's normal restart/publication process.
3. Replace Claude's Request headers credential and reconnect.
4. Verify the old token now returns 401 and the new token initializes/lists
   the six read and 30 guarded write tools, plus the three admin-only feedback tools
   when authorized. Never retain a second accepted token for convenience.
5. To disable urgently, remove the secret and restart/apply deployment
   configuration: the endpoint fails closed with 503. Removing the Claude
   connector alone is not revocation of a copied bearer token.

## Restoration and release preservation

The original implementation and its `_meta` and credential-refresh fixes were
recovered from preserved Replit Git history, not replaced with a new connector.
The November 12 merge checkpoint `07c17da1` (`Published your App`) removes the
route, reader, tests, runbook and OpenAPI entry relative to its first parent.
The implementation existed on the Replit release history but was not in the
GitHub main history used for later release checkouts.

Before any future release checkout replacement, compare application trees—not
just commit subjects—and incorporate this restoration into the canonical GitHub
release source. A preservation branch alone keeps files recoverable but does
not put them in the deployed tree. Include the MCP HTTP replay and reader tests
in release verification, and confirm its route precedes all session guards.
Do not assume a `Published your App` checkpoint is empty.

`chiefOfStaffMcp.registration.test.ts` exercises the real root API router
without a browser session. It fails when registration is missing or placed
behind session guards, and distinguishes the integration's 401/503 responses
from ordinary login rejection. It is included in the normal API test suite.
Run it directly with:

```bash
pnpm --filter @workspace/api-server exec vitest run src/routes/chiefOfStaffMcp.registration.test.ts
```

The automated tests use temporary synthetic bearer credentials, so GitHub CI
does not need the real integration secret. Never add that secret to test fixtures.

Restoration itself does not publish or prove the live Claude connector works.
