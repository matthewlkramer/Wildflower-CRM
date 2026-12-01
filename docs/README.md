# Documentation Map

This directory holds canonical business rules, architecture, current
implementation status, and runbooks. The agent operating contract is
[`../replit.md`](../replit.md); this file tells you what to read for each
subsystem and which document wins when two disagree.

## Status vocabulary

Major design documents declare frontmatter:

```yaml
status: ratified | current-status | design-target | proposal | runbook | historical
last_verified: YYYY-MM-DD
```

- `ratified` — product/business semantics approved by the owner. Normative even
  where current code disagrees; code differences are drift to repair, not
  precedent.
- `current-status` — describes what is actually implemented today, including
  known drift. Descriptive, not normative.
- `design-target` — the agreed future architecture; implement toward it, but the
  ratified rules and current-status docs govern behavior today.
- `proposal` — not yet approved; do not implement from it without confirmation.
- `runbook` — operational procedure for humans/agents.
- `historical` — superseded; context only. Must live under `legacy/` or be
  clearly marked.

A document without frontmatter has not yet been classified — treat it as
unverified and confirm against code before relying on it.

## Reconciliation subsystem (read in this order)

1. [`reconciliation-status.md`](reconciliation-status.md) — current
   implementation status and known drift. Read this FIRST before any
   reconciliation change.
2. [`workbench-business-rules.md`](workbench-business-rules.md) — **ratified**
   product semantics for the reconciliation workbench (rows, columns, states,
   actions). Normative; the realized UI is the four-column deposit-first
   workbench (Bank | Composition | Gifts | Accounting).
3. [`proposal-ui2-workbench-actions.md`](proposal-ui2-workbench-actions.md) —
   **ratified** UI #2 action target: component-grain row alignment, LIVE/WIRE/GAP
   action status, and the typed QBO-derived accounting column.
4. [`adr-bank-spine-money-model.md`](adr-bank-spine-money-model.md) —
   **primary current physical-model authority**: the landed bank-spine model
   with bank deposits as the spine and QBO downstream.
5. [`adr-source-link-ledger.md`](adr-source-link-ledger.md) — evidence↔evidence
   ledger (**implemented**; `source_links` is the sole authority — the
   source-specific pointer columns it replaced were dropped in migration 0149).
6. [`adr-linear-money-model.md`](adr-linear-money-model.md) — **ratified**
   coding rules (gift = one payment event; meaning splits on allocations;
   expectations on the pledge) and the bank-anchored linear target model,
   including unit-group retirement and the production recoding inventory.
   (§3's Layer-2 physical target is **superseded** by the implemented bank-spine
   ADR above.)
7. [`reconciliation-design.md`](reconciliation-design.md) — historical
   two-plane conceptual framing and ratified relationship context; its physical
   money target is partly superseded by the implemented bank-spine ADR.

## Zoom

- [`zoom-integration.md`](zoom-integration.md) — **current-status**: the Zoom event
  subscription endpoint (validation and signature check only; nothing stored or
  acted on yet) and the secrets it reads.

## Donor fields and cleanup work

- [`field-definitions.md`](field-definitions.md) — approved field definitions,
  canonical contact information, newsletter preference history, and shared
  cleanup projects.
- [`donor-routing-and-payment-intermediaries.md`](donor-routing-and-payment-intermediaries.md) —
  **ratified** separation of primary household, donor-of-record routing, and
  payment-intermediary defaults, including new-gift precedence.
- [`../lib/db/migrations/0246_0247_field_simplification_RUNBOOK.md`](../lib/db/migrations/0246_0247_field_simplification_RUNBOOK.md) — deployment sequence,
  preservation checks, evidence backfill, and cleanup-project seeds (0246–0248).

## Other canonical documents

- [`individuals-list-performance.md`](individuals-list-performance.md) — current
  Individuals server paging/sorting, bounded projection, saved-view cache scope,
  isolated benchmarks, verification limits and release notes.

- [`integrations/chief-of-staff-mcp.md`](integrations/chief-of-staff-mcp.md) —
  six bearer-only reads, guarded CRM writes, and admin-only feedback review delegated to Matt; restoration and release checks.

- [`conference-document-import.md`](conference-document-import.md) - current directory
  upload, identity review, registration evidence, input limits and verification.

- [`dashboard.md`](dashboard.md) — personal card visibility and meeting/thank-you follow-up cards.

- [`user-management.md`](user-management.md) — admin user directory, Google
  first-sign-in adoption, roles, and deactivation/restoration boundaries.

- [`change-recipes.md`](change-recipes.md) — step-by-step recipes for routine
  change types (contract change, schema change, new derived fact, etc.).
- [`../lib/db/SCHEMA.md`](../lib/db/SCHEMA.md) — per-table map of the physical
  schema.
- [`integrations/data-sources.md`](integrations/data-sources.md) — data
  provenance, sync ownership, and operational resync procedures (Copper import
  is closed; schools mirror; QuickBooks/Stripe/Donorbox/Gmail/Flodesk syncs).
- [`integrations/conference-research-n8n.md`](integrations/conference-research-n8n.md) —
  production scheduling and credential boundary for public conference research.
- [`grant-leads.md`](grant-leads.md) — **ratified** inclusion, grouping, and
  source-email provenance rules for the external grant-opportunity discovery
  queue.
- [`trip-planner.md`](trip-planner.md) — **ratified** travel planning,
  visit-list drafting, and Gmail/Calendar-derived outreach and availability
  rules.
- [`meeting-notes.md`](meeting-notes.md) — **ratified** multi-record meeting-note links, calendar anchoring, and the legacy-contact migration boundary.
- The current in-app feedback queue keeps reports, captured context, optional
  private screenshots, status, and admin notes. The retired AI proposal and
  handoff design is recorded in [`feedback-proposals.md`](feedback-proposals.md)
  as historical context.
- [`enrichment-field-audit.md`](enrichment-field-audit.md) — reviewed
  Individual/Organization enrichment candidates, evidence priorities, and the
  external-provider safety boundary.
- [`media-mentions.md`](media-mentions.md) — canonical URL deduplication,
  deterministic relevance scoring, read filtering, and manual backfill rules.
- [`crm-to-accounting-workflow.md`](crm-to-accounting-workflow.md) — ratified
  CRM-native donation-coding workflow, team roles, accounting-export controls,
  and the retirement gate for historical coding-form staging.
- [`funding-arrivals-current-status.md`](funding-arrivals-current-status.md) —
  current status and definitions for monthly funding-arrival timing, payment
  coverage, recipient scope, and reimbursement plans.

## Rules

- When a design changes, update or supersede the affected document in the same
  change. Never leave two documents making contradictory "current" claims.
- Historical material belongs under `legacy/` or `archive/` and must not be
  linked as current guidance.
- Implementation lessons and one-off incident notes belong in
  [`../.agents/memory/`](../.agents/memory/MEMORY.md), not here.
