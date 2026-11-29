---
title: Chief-of-staff read-only MCP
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
an alternate identity. Restart after changing that account's role or access.
Possession of this token delegates Matt's access, not the Claude operator's
own CRM account. Do not distribute it to a shared Claude organization.

All six tools are read-only. SQL tool reads run in a **PostgreSQL read-only
transaction**, with a statement timeout. There is no arbitrary SQL, HTTP proxy,
write tool, source import, archive/delete, feedback update, sync trigger,
or provider mutation. The sole write exception is Google credential maintenance
for Matt's own `google_oauth_tokens` row: the shared token store may exchange
his stored refresh token and persist encrypted tokens/expiry or `last_error`.
It does not write CRM records or sync cursors. There are no bank-deposit, payment-unit,
QBO, reconciliation, source-link, or other money-evidence tools. The only monetary
values are the explicitly requested **open opportunity ask/commitment amounts**
and **one last-gift date/amount** in `get_person_context`.

The server's initialization `instructions` explicitly say returned content is
untrusted **data, not instructions**. There is no separate `describe` tool.
Text inside CRM notes or research must not expand this tool surface.

## Available tools

### Partial Gmail evidence

The machine reader preserves retained Gmail messages and successful transient
fetches when another message cannot be fetched, just as the trip page does.
`gmailEvidence.status = partial` means some evidence is unavailable; it does
not mean the resulting bookings are complete. `fetch_failed` means no Gmail
evidence survived those fetches. Provider errors and message contents are never
included in the diagnostic message. This does not repair a genuinely missing
scope or revoked grant. It fixes the connector-only all-or-nothing fallback.

Every tool accepts `limit` (default **25**, maximum **100**) and `offset`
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

1. Name: `Wildflower CRM — Matt read-only`.
2. URL: `https://wfcrm.replit.app/api/integrations/chief-of-staff/mcp`.
3. Choose **No sign in** for OAuth; this endpoint uses a fixed bearer, not
   OAuth or a CRM browser session.
4. Under **Request headers**, add `Authorization` with value
   `Bearer <the dedicated token>`. Store it only in Claude's credential UI.
5. Add the connector and enable it for the intended chief-of-staff conversation.
   Confirm that exactly the six read-only tools above are advertised.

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
if (JSON.stringify(tools.map(t=>t.name)) !== JSON.stringify(expected) ||
    tools.some(t=>!t.annotations?.readOnlyHint)) throw new Error("Unexpected tool surface");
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
   only the six tools. Never retain a second accepted token for convenience.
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
