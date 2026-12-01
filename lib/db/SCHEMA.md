# Database Schema Map

Conference directory import extensions (2026-10-10): `conference_import_batches`
retains source document hash and mapping; `conference_import_rows` retains original
cells/title, review classification/confidence/candidates, matched organization,
foundation evidence and retryable errors. `conference_attendance.registration_listed`
is registration directory evidence, independent of physical attendance status.
See [the current import guide](../../docs/conference-document-import.md).

**Status:** current-status (implementation map)
**Last verified:** 2026-07-23
**Verified against:** landed bank-spine implementation (PRs #34–#42)

## Authority

This document explains what each table is for and the cross-table invariants
that are easy to break. For exact implemented facts:

1. `lib/db/src/schema/*.ts` — tables, columns, indexes, constraints
2. `lib/db/src/schema/_enums.ts` — database enums
3. `lib/api-spec/openapi.yaml` — public API contract
4. Canonical business-rule documents (see `docs/README.md`) — intended behavior

When this document disagrees with the schema code, the schema code describes
what currently exists. This file documents **implemented state only** —
proposed or approved-but-unshipped changes belong in design/status documents
and must never be presented here as existing schema.

## Data provenance

- Historical CRM data came from a one-time import of manually cleaned exports
  from Copper. That source is **closed** — never resynchronize with Copper or
  the cleaned Airtable files.
- Schools are mirrored one-way from the Schools Airtable base.
- QuickBooks, Stripe, Donorbox, Gmail/Calendar, Flodesk, and GDELT are ongoing
  sources.

Sync ownership and operational resync commands:
[`docs/integrations/data-sources.md`](../../docs/integrations/data-sources.md).

## Domain index

| Domain                       | Primary tables                                                                                                                                                                    | Purpose                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Donors & contacts            | `organizations`, `people`, `households`, `people_entity_roles`, `payment_intermediaries`, `emails`/`phone_numbers`/`addresses`                                                    | External parties and contact info                         |
| Fundraising pipeline         | `opportunities_and_pledges`, `pledge_allocations`, `pledge_expected_payments`                                                                                                     | Planned asks, commitments, restrictions, collection plans |
| Received money               | `gifts_and_payments`, `gift_allocations`                                                                                                                                          | Actual donor credit and received-money scope              |
| Payment evidence             | `staged_payments`, `stripe_payouts`, `stripe_staged_charges`, `donorbox_donations`, `bank_transactions`                                                                           | Imported evidence that money moved                        |
| Reconciliation relationships | `payment_units.gift_id`, `stripe_payouts.bank_deposit_id`, `source_links`                                                                                                         | Authoritative links among evidence and CRM records        |
| Internal dimensions          | `entities`, `fiscal_years`, `fiscal_year_entity_goals`, `fundable_projects`, `schools`, `charters`, `regions`, `fundraising_campaigns`                                            | Allocation and reporting dimensions                       |
| Communications               | `email_messages`, `calendar_events`, `interactions`, `notes`, `meeting_notes`, `newsletter_contacts`, `newsletter_campaigns`, `newsletter_engagement`, tracking/sync-state tables | Synced and manual touches plus imported source evidence   |
| AI / workflow                | `email_proposals`, `email_intel_prompts`, `grant_leads`, `tasks`, `task_proposals`, `cleanup_queue`                                                                               | Proposals, tasks, review queues                           |
| App plumbing                 | `users`, `saved_views`, `bulk_operations`, `audit_log`, OAuth/sync-state tables                                                                                                   | Auth, UI persistence, operations                          |

## Cross-table invariants

### Header + allocations (planned vs actual)

```
opportunities_and_pledges  ── header (identity, lifecycle)
└── pledge_allocations     ── PLANNED/committed scope (intentions)

gifts_and_payments         ── header (identity, lifecycle)
└── gift_allocations       ── ACTUAL received-money scope (authoritative)
```

Headers never carry scope: fund entity, fiscal year (`grant_year`), regions,
restriction axes, intended usage / fundable project, and per-line sub-amounts
all live on allocation rows. Every header should have at least one allocation
row. Pledge allocations are intentions; once money lands, the gift allocations
are the canonical record. `gift_allocations.source_pledge_allocation_id`
records provenance when a gift allocation was seeded from a pledge plan line
(gift allocations stay independently editable; `variance_reason` captures a
deliberate deviation).

### Donor XOR

`opportunities_and_pledges` and `gifts_and_payments` each carry three nullable
donor FKs — `organization_id`, `individual_giver_person_id`, `household_id` —
with a DB CHECK (`num_nonnulls(...) = 1`) so **exactly one** is set. Also
enforced at the API (`validateOppInvariants` / `validateGiftInvariants` in
`@workspace/api-zod`) and re-validated on the merged PATCH state. Per-type
donor pickers must send all three fields, nulling the unused two.

**Exception — staged queues.** `staged_payments` and `stripe_staged_charges`
carry the same three donor FKs with **no** XOR CHECK (a pending row can be
unmatched). Exactly-one is enforced only when a row is approved/reconciled
into a gift.

### Derived opportunity lifecycle

`opportunities_and_pledges.status` (`open` / `pledge` / `cash_in` / `dormant` /
`lost`) is **fully calculated server-side** (`deriveOppFields` /
`applyDerivedOppFields`) — never written directly. Derivation: if `loss_type`
is set → status mirrors it; else if complete → `cash_in` — where "complete" is
payment-driven (paid ≥ awarded > 0) for `disbursement_model =
'fixed_commitment'` and closure-driven (`award_closed_at` set) for
`'cost_reimbursement'`; else `written_pledge` → `pledge`; else `open`. The
only user-set lifecycle inputs are `loss_type` (`dormant` / `lost`) and — on
cost-reimbursement pledges only — the finance-permitted Close-award action
(`award_closed_at` + `award_close_reason`). Paid ≥ ceiling never
auto-completes a cost-reimbursement award. `paid` is a persisted derived
rollup of linked non-archived gift amounts, recomputed on every relevant
mutation.

### Evidence relationships (one authority each)

- `payment_units.gift_id` plus the unit's tie-fact columns are the **sole**
  counted unit↔gift authority (evidence unit → CRM gift). Corroborating claims
  live in `source_links` as `unit_gift_corroboration`; the predecessor
  `payment_applications` ledger was physically retired by migration 0195. The true relationship grain is the
  component/payment unit: each unit has zero or one counted gift application.
  Header grain (`gift_id`, never an allocation; `gift_allocation_id` is a
  narrowing annotation only) remains the stored link, while apparent multiple
  gifts on one unit are repaired by merging meaning into allocation rows on one
  gift. There is no deposit→gift relationship.
- `stripe_payouts.bank_deposit_id` is the current payout↔bank-deposit
  relationship: a recomputed deterministic pairing with
  `ambiguous_bank_match` and `bank_matched_at`, with no confirmation workflow.
  The payout↔QBO-lump pairing fact is the `payout_qb_settlement` source_link
  (`staged_payments.settled_stripe_payout_id` and `settlement_links` are
  retired and dropped).
- `source_links` is the sole unit↔unit evidence↔evidence claim ledger
  (charge↔QB tie, charge fee row, Donorbox↔QB, Donorbox↔charge). It replaced
  the retired source-specific pointer columns — **never reintroduce pointer
  columns** on evidence or gift tables. These typed claims (including
  `qbo_line_deposit`, the QBO deposit member line ↔ bank deposit claim that
  replaced `deposit_qbo_components`) are the QBO documentation authorities.
  Gift/allocation↔QBO is derived transitively through those claims; do not add
  a direct gift↔QBO link or general M:N documentation table.
- Statuses (QB tie, payout settlement, match status) **derive from these
  relationships at read time**; do not add stored status columns for them.
  A `source_links` claim is not itself status evidence (claim ≠ status).

### Archive by default

Soft-delete via `archived_at` (non-null = archived, hidden from non-admins) is
the app-wide default; hard deletion only in explicitly documented, tested
exceptions (e.g. QuickBooks revert). Archived gifts are excluded from
analytics and pledge paid-amount derivation.

## Donors & contacts

- `organizations` — **all external entities** (grant-makers AND everything
  else); `issues_grants` distinguishes grant-makers; `type` is the unified
  `entity_type` enum. Carries grant-maker cultivation fields (capacity rating,
  enthusiasm, connection status, strategic alignment, interests arrays,
  `historical_names`), self-referencing parent, `owner_user_id`, and an
  `anonymous` flag (UI-only name masking). There is no separate `funders`
  table — that split was consolidated here.
- `people` — individuals (donors, advisors, staff contacts); `anonymous`
  flag; `newsletter` / `unsubscribed_to_newsletter` are read-only projections
  from `newsletter_preference_events`, maintained by migration 0247's trigger.
- `people.primary_household_id` — the individual's optional current primary
  household. It is the sole primary-household authority and is also the
  implicit target for automatic donor-of-record routing.
- `newsletter_preference_events` — append-only through the API; source-keyed
  consent, audience selection/removal, and opt-out evidence. Actual event dates
  may be unknown; recorded dates are separate. Only dated consent later than
  an opt-out lifts suppression. Person merges move evidence and trigger the
  same derivation; selection flags are never merged as independent inputs.
- `households` — joint-account donors (name + `active`).
- `people_entity_roles` — polymorphic join: a person plays a role in exactly
  one of organization / payment_intermediary / household, with `connection`,
  `people_role_current`, and a conventionally-singular `primary_contact`
  boolean (not DB-enforced).
- `payment_intermediaries` — DAFs, giving platforms, private wealth managers.
  `donor_payment_intermediaries` joins a donor (donor-XOR at the join level)
  to an intermediary it gives _through_. Join rows are soft-archived, retain a
  unique donor/intermediary identity across archive/restore, and allow at most
  one active `is_default` row per donor. Archived relationships and archived
  intermediaries are excluded from default resolution. On new gifts, an
  explicit source-record default wins; the resolved donor-of-record default is
  the fallback.
- `donor_routing_preferences` — optional explicit donor-of-record decisions.
  No row means automatic routing. This table does not own primary household or
  payment-intermediary settings.
- `emails`, `phone_numbers`, `addresses` — each row owned by exactly one of
  person / organization / payment_intermediary / household (CHECK
  `num_nonnulls(...) = 1`, CASCADE on owner delete). `emails` is globally
  unique on `lower(email)` (API returns 409 on collision). Organization email
  also lives here exclusively after 0246; `org_email` is dropped after its
  preservation checks. API `primaryEmail` is derived from usable contact rows,
  preferred first then oldest/id, and is never an editable second field.

## Internal dimensions

- `entities` — internal fund entities money is booked against (slug PK; new
  entities addable through the UI). `expects_payment = false` entities mark
  off-books money (see gifts below).
- `fiscal_years` — July 1 – June 30 fiscal years, slug PK (e.g. `fy2024`)
  plus a `future` sentinel. Allocation `grant_year` FKs point here; the
  table's own `goal_amount` is legacy/unused.
- `fiscal_year_entity_goals` — per-track fundraising goals; **PK is
  `(fiscal_year_id, entity_id, loan_or_grant)`** so the grant and loan tracks
  carry separate goals.
- `fundable_projects` — slug-PK projects referenced by allocations when
  `intended_usage = 'project'`; the FK is optional even for project usage.
- `schools` — mirrored one-way from the Schools Airtable base (Airtable
  record IDs are the PKs); `ages_planes text[]` is GIN-indexed. FKs to
  schools: `gift_allocations.school_recipient_id` **and**
  `pledge_allocations.school_recipient_id` (both RESTRICT).
- `charters` — charter legal recipients, referenced by
  `gift_allocations.charter_recipient_id`.
- `regions` — geographic regions with a self-referencing parent and a
  human-readable slug PK built from the ancestor chain; `display_path` is a
  denormalized full path for display.
- `fundraising_campaigns` — slug-PK campaign records;
  `gifts_and_payments.campaign_slug` FKs here (ON UPDATE CASCADE).
- `users` — Clerk-provisioned app users; `role` includes `admin` (gates
  show-archived, restore, admin screens).

## Fundraising pipeline

- `opportunities_and_pledges` — one header row spans the opportunity → pledge
  lifecycle. Lifecycle facts: derived `status` (see invariants above),
  user-set `loss_type`, sticky `written_pledge` (latched true on grant-letter
  upload or explicit user set; never auto-cleared), `stage` (pure cultivation
  funnel — a WON row reads `complete`; three legacy commitment values remain
  in the pg enum but are no longer written), `disbursement_model`
  (`fixed_commitment` default / `cost_reimbursement`), `award_closed_at` +
  `award_close_reason` (finance-permitted close of a cost-reimbursement
  award), `loan_or_grant`, `reporting_required` (nullable only for unreviewed
  historical records; live CRM authority for whether reporting-deadline tasks
  are mandatory), `conditional`/`conditions_met` header columns
  (write-deprecated — the live rollup derives from pledge allocations),
  write-off self-links (`is_write_off`, `write_off_of_pledge_id`), and
  `match_id` (matching-gift self-reference). The close-transition rule
  (newly-closed rows must carry `actual_completion_date`) is enforced at the
  API layer (`validateOppCloseTransition`), not by a DB CHECK — do not
  reinstate the blind CHECK; legacy closed rows without dates must stay
  editable.
- `pledge_allocations` — planned/committed line items: entity, `grant_year`,
  `region_ids text[]`, intended usage, optional school/fundable-project FKs,
  the three restriction axes, per-allocation grant conditions (`conditional`,
  `conditions_met` — the header exposes a derived read-only rollup that
  drives win-probability weighting), `reimbursement_type`
  (`direct`-tagged lines are excluded from goal analytics), and `status`
  (`working` / `committed` / `committed_with_conditions` / `abandoned`; the
  superseded values remain in the pg enum but are rejected by the API).
  `expected_payment_date` is **`@deprecated`** — do not add readers or
  writers; installment scheduling lives on `pledge_expected_payments`.
- `pledge_expected_payments` — installment schedule for fixed-commitment
  pledges: `expected_date` (NOT NULL), nullable `amount`, notes. The sole
  authority for overdue detection and cash forecasting on fixed commitments.
  Cash-timing only — no scope; scope stays on `pledge_allocations`.
  Cost-reimbursement pledges normally have no rows here (their allocation
  plan is the forecast).

## Received money

- `gifts_and_payments` — header-only gift/payment records. `opportunity_id`
  links a payment to the opportunity/pledge it pays (generic — its presence
  is what distinguishes a pledge payment from a one-off gift). **There is no
  stored `type` column**: gift type is fully derived at read time
  (`deriveGiftTypeExpr`: loan_fund_investment > matching_gift > directed_gift
  > reimbursement > pledge_payment > standard_gift). `loan_or_grant` is
  > stored directly and is the sole loan authority. The human-entered `amount`
  > is the authoritative donor credit; settled amounts, QB-tie status, and
  > off-books-ness are all **derived at read time** (`giftPaymentSummary.ts` /
  > `derivedStatus.ts`) from counted `payment_units.gift_id` ties and the
  > allocation entities — a gift is off-books when every allocation sits on a
  > no-payment entity. **Never reintroduce gift-pointer or stored-status
  > columns here.** Other facts: `date_received` (canonical "money arrived"
  > date), `payment_method`, donor XOR FKs, `payment_intermediary_id`,
  > matching-gift self-link (`gift_being_matched_id`), audit-close overpay
  > self-link (`overpay_of_gift_id`, at most one active per original),
  > `awaiting_settlement` (suppresses premature missing-QB flags), thank-you
  > and grant-letter/acknowledgement file fields.
- `gift_allocations` — actual received-money line items: entity,
  `sub_amount`, `grant_year`, regions, intended usage, school/charter recipient FKs, the
  three restriction axes, `counts_toward_goal` (the sole home of the
  goal-counting signal), `reimbursement_type`, `seed_fund`,
  `school_support_type`, per-axis designation-type columns (provenance of who
  chose each scope dimension; the legacy restriction axes stay authoritative
  for revenue coding until a planned consolidation), and plan-vs-actual
  provenance (`source_pledge_allocation_id`, `variance_reason`), plus
  `purpose_verbatim` for the exact governing donor language and
  `restriction_description` for an internal summary.
  `display_usage` is a **trigger-maintained, read-only** label — never write
  it directly.

### Restriction taxonomy (three axes)

Both allocation tables carry three independent axes —
`regional_restriction_type`, `other_restriction_type` (restrictions beyond
region/time/school/project), `time_restriction_type` — each a
`restriction_axis` enum (`donor_restricted` / `wf_restricted` /
`unrestricted`), NOT NULL default `unrestricted`. A line codes as _restricted_
(4100.x) when **any** axis is `donor_restricted`; `wf_restricted` and
`unrestricted` both code unrestricted (4000.x). Two free-text companions:
`restriction_description` (plain-language summary) and `purpose_verbatim`
(**exact source language only** — grant letter, Donorbox designation, check
memo).

### loan_or_grant

`loan_or_grant` (`loan` / `grant`, NOT NULL default `grant`) is the **single
source of truth** for loan-fund principal vs ordinary fundraising money; the
two tracks report in parallel and never mix in analytics. Stored directly on
`gifts_and_payments`, `opportunities_and_pledges`, and
`fiscal_year_entity_goals` (part of its PK). **`grant` means all non-loan
money** — individual donations, foundation grants, earned revenue — not
literally only grants. The legacy `fundraising_category` model is retired and
must not be revived.

### Revenue-accounting coding capture

Revenue coding is **derived on demand** from allocation scope
(`deriveRevenueCoding` in `@workspace/api-zod`, with per-fund-entity overrides
in `entity_coding_rules`), never persisted on allocation rows. The reviewer
captures the resolved snapshot onto the matching `staged_payments` row
(object code / revenue location / revenue class + overrides, `coding_flags`,
`deferred_revenue` + reason — describing the QuickBooks _payment_, not donor
intent). `revenue_accounts` holds the GL account list.

### Many-to-many via slug arrays

Multi-value links (regions on allocations, org interests, historical names)
are `text[]` columns of slug-PK references, not junction tables; each carries
a GIN index. Query with array operators (`@>`, `&&`, `<@`), **never**
`= ANY(...)` (seq scan) and never `ANY(${jsArray}::text[])` in a Drizzle
`sql` template (runtime cast error — use `inArray()` or Drizzle's
`arrayContains` / `arrayOverlaps` / `arrayContained`).

## Payment evidence & reconciliation

- `quickbooks_connections` — per-realm OAuth tokens (encrypted at rest) +
  sync watermark. Pull-only: the CRM never writes to QuickBooks.
- `staged_payments` — the QB review queue. Incoming-money units idempotent on
  `(realmId, qbEntityType, qbEntityId, qbLineId)` (deposits stage per line).
  `qb_entity_type = 'deposit_header'` is the whole-deposit exception: a bank
  Deposit whose every line re-records an already-ingested Payment/SalesReceipt
  stages ONE header row (`qbLineId = ''`, null payer fields, aggregated
  `qb_linked_txn` provenance) so the deposit is visible to settlement matching
  without double-counting money already on the Payment rows. A header derives
  status `excluded` by entity type alone (confirmed settlement evidence still
  wins → `match_confirmed`); it can never anchor a ledger row, mint a gift, or
  be split. The sync keeps the representation exclusive both ways: staging
  direct lines deletes a now-superfluous header, and staging a header deletes
  now-stale direct-line rows — in both directions only unreferenced (no
  settled payout pairing / source link / ledger row) and, for line rows, still-open
  (`pending`/`excluded`) rows are removed.
  Status / exclusion-reason / match-status enums; classification and entity
  attribution each carry an `auto` vs `manual` source (a manual pin survives
  re-sync). Candidate donor FKs are all nullable (XOR enforced only at
  approve/reconcile). Also carries the captured revenue-coding snapshot.
- `quickbooks_handling_rules` — admin-editable ingest rules
  (`exclude` / `auto_create_approve`); seed rules must mirror the code
  classifier.
- `stripe_payouts` / `stripe_staged_charges` / `stripe_sync_state` — payout
  lumps, per-charge gross records, and the sync watermark. The current
  payout↔bank-deposit fact is `stripe_payouts.bank_deposit_id` (UNIQUE), with
  `ambiguous_bank_match` and `bank_matched_at`; it is a recomputed deterministic
  pairing with no confirmation workflow and no reconciliation mirror columns.
  The QBO pairing is the `payout_qb_settlement` source_link.
- `donorbox_donations` / `donorbox_sync_state` — Donorbox donor/purpose
  evidence (not transaction evidence).
- `bank_transactions` — raw bank evidence, one row per physical bank line,
  tagged by `source`. Historical QBO account-register rows use
  `qbo_register_export`; the Wells Fargo/QuickBooks Banking-page feed uses
  `bank_csv_export` and is the current bank spine. Overlapping snapshots are
  merged on stable bank facts; `occurrence` disambiguates legitimate identical
  lines and unique source+key+occurrence makes YTD re-imports idempotent.
  QuickBooks payee/category fields are refreshable annotations and never enter
  the bank-line identity. The table never mints gifts or carries CRM FKs; all
  cross-evidence ties live in `source_links`.
- `bank_transaction_imports` — one receipt per manually uploaded or scheduled Gmail bank report
  attachment, including report coverage, row/insert counts, content hash, and
  success/rejection state. This is the freshness authority: a successful daily
  YTD report advances it even when every row already exists.
- `bank_deposits` — **the SPINE of the bank-anchored money model**
  (docs/adr-bank-spine-money-model.md). One row per Wells Fargo bank credit,
  projected from immutable `bank_transactions` evidence and recorded by
  `source_bank_transaction_id` (UNIQUE, so the projection is 1:1/idempotent).
  A Stripe payout settles as one bank deposit
  (`stripe_payouts.bank_deposit_id`); a check deposit is composed of check
  `payment_units` via `bank_deposit_components`. Composition state
  (unresolved/partial/complete/overallocated) is DERIVED, never stored.
- `payment_units` — the canonical **donor-level payment unit** (one row = one
  real payment event; `kind` = stripe*charge | check | direct_ach | wire |
  other). Carries NO donor identity/coding
  (those stay on the gift) and NO parent pointer (a charge's parent is its
  payout; a check's is a `bank_deposit_components` row). Pointers, each at most
  one authority: `stripe_charge_id` (1:1, UNIQUE, required iff kind=stripe_charge),
  `donorbox_donation_id` (UNIQUE — the single canonical Donorbox authority,
  Phase 6), `gift_id` (the sole counted gift this unit's money funds,
  docs/adr-unit-gift-pointer.md), `source_staged_payment_id`
  (provisional QBO provenance for check
  units, Phase 3; never an authority). Seeded 1:1 from non-excluded
  `stripe_staged_charges` (`pu*<charge id>`); check units come in Phase 3.
- `bank_deposit_components` — the **components (checks / direct payments) that
  compose a bank deposit** (docs/adr-bank-spine-money-model.md). One row ties a
  check `payment_units` row to a `bank_deposits` row for an `amount`. ONLY for
  payments that directly compose a deposit; Stripe charges are NOT components (a
  charge composes a payout, the payout composes the deposit — Phase 4).
  `UNIQUE(payment_unit_id)` — a check composes exactly one deposit. `source`
  (`qbo_inferred` | `check_register` | `bank_data` | `manual`) records the
  evidence and is upgraded in place when a better feed replaces QBO;
  `source_staged_payment_id` keeps QBO provenance (never an authority);
  `needs_review` flags uncertain inference. Composition state
  (unresolved/partial/complete/overallocated) is DERIVED from
  `SUM(amount)` vs the deposit `amount`, never stored. The QBO-inferred backfill
  is migration 0162: one unit per non-excluded deposit-composing QBO row (split
  children replace their parent; Stripe-tied, `funding_source='stripe'`
  (unmarked payout lumps), and card-Donorbox rows are skipped — that money is
  already unitized; an OFFLINE Donorbox row's unit carries the
  donorbox_donation_id pointer), paired to register deposits on exact
  TotalAmt+TxnDate; equal-amount/same-date classes pair deterministically by
  rank and set `ambiguous_deposit_match` (flag only, like
  `stripe_payouts.ambiguous_bank_match` — no review workflow).
- QBO decomposition evidence for a `bank_deposits` row lives in
  `source_links` (`qbo_line_deposit`). It explains how accounting records map
  into a bank deposit but is not the money spine and does not replace direct
  `bank_deposit_components`.
- `bank_deposit_exclusions` — the current PR #42 reviewed **deposit-level
  "not fundraising" implementation**, being migrated to component/payment-unit
  grain. The target exclusion authority is the component: a deposit's
  not-fundraising state is derived when all components are excluded, and the
  deposit-level mark/return controls are all-component convenience operations.
  Until that migration is shipped, this table remains one row
  (`UNIQUE(bank_deposit_id)`) per deposit. It is a DECISION authority, not
  evidence: it never counts money, composes a deposit, or changes payment
  relationships. `reason` reuses `staged_payment_exclusion_reason`.
- `qbo_accounting_checks` — the QBO **expected-vs-actual accounting sidecar**
  (Phase 7): one row per QBO record comparing the DERIVED expected posting
  (from the resolved real chain) against what QBO actually says. jsonb
  `expected`/`actual` snapshots + `disposition`
  (consistent / correction_needed / corrected / accepted_historical).
  Accounting REVIEW, never a money ledger; the CRM never writes to QBO —
  `correction_needed` is a worklist for fixing QBO in QBO. A write endpoint for
  accounting-check dispositions is not yet implemented.
- `payment_applications` — physically retired by migration 0195 after its
  counted authority moved to `payment_units.gift_id` and its corroborating
  claims moved to `source_links`. It is not part of the current schema.
- `source_links` — unit↔unit evidence claims (`charge_qb_tie`,
  `charge_fee_row`, `donorbox_qb`, `donorbox_charge`) with deterministic ids
  and lifecycle. Sole authority for evidence↔evidence ties; a claim blocks
  re-picking but is never itself status evidence. Also carries the QBO-grain
  claim types (`qbo_register_deposit`, `qbo_register_unit`, `qbo_line_deposit`,
  `payout_qb_settlement`; docs/adr-qbo-evidence-grain.md) with spine anchors
  (`bank_transaction_id`, `bank_deposit_id`, `payment_unit_id`,
  `stripe_payout_id`) and a structured `match_basis` — successor of
  `bank_deposit_qbo_register`, `deposit_qbo_components`, and
  `staged_payments.settled_stripe_payout_id` (retired in 0192 after read
  cutover). Also `unit_gift_corroboration` (unit + gift anchors;
  docs/adr-unit-gift-pointer.md) — successor of the ledger's
  `link_role='corroborating'` rows.
- `reconciliation_bundle_drafts`, `unit_groups` — workbench working state. (`unit_groups` is deprecated: new group creation is retired — multi-match writes N `payment_units.gift_id` ties instead — and the table is slated for retirement per `docs/adr-linear-money-model.md` §7 step 3; it persists only for legacy groups.)

## Communications & workflow

- `google_oauth_tokens`, `email_messages` (one row per mailbox per Gmail
  message, de-duplicated in the list endpoint), `email_attachments`,
  `tracked_emails` — Gmail sync + open tracking.
  `email_messages.is_draft` retains the Gmail DRAFT label independently of
  sent/received direction; drafts are not delivered-contact evidence.
  `gifts_and_payments.thank_you_not_needed` is an explicit acknowledgement
  dismissal, not a sent date. Both are defaulted additions in migration 0290.
- `email_tracking_resolutions` — idempotent per-mailbox resolution state for
  active outbound and inbound email follow-up queues, with acting-reviewer
  provenance.
- `email_sync_state` / `calendar_sync_state` — cursors; `no_progress_runs`
  flags a stuck mailbox. `email_sync_skip`, `correspondent_ignore`,
  `person_suppression_windows`, `calendar_meeting_filters` — suppression and
  matching controls. `internal_email_domains` — staff-domain singleton.
- `calendar_event_attendance` stores CRM-owned absence by physical event key
  and normalized invitee email. Calendar sync retains the original invitation
  list and never overwrites attendance. Visible meeting viewers can mark or
  undo absence; private meetings retain their existing visibility boundary.
- `calendar_event_inclusion_restores` records explicit staff restore exceptions
  keyed to physical meetings. Automatic inclusion archives are derived live,
  not another stored status; qualification changes restore them immediately.
  Manual archives remain independent and clear the exception when reapplied.
- `calendar_event_archives` records a team archive keyed by physical event
  identity. CRM meeting reads exclude matching copies. The synced rows remain
  the Google Calendar evidence used for travel availability.
- `calendar_events`, `interactions` (manual touches), `meeting_notes`,
  `meeting_note_dismissals`, `notes`. Structured meeting notes and free-form CRM
  notes can both point to a synced calendar event; the free-form note link is
  optional and many notes may document one meeting. A meeting-note dismissal is
  keyed to the physical Google event id, so it removes every synced copy from
  the notes queue without deleting calendar evidence. Independent
  `notes_not_needed` (legacy default true) and `next_steps_not_needed` (default
  false) decisions share this row and its audit transaction; actual note/task
  evidence is never fabricated by either dismissal. Calendar rows also retain
  Google `transparency` and visibility; active trip windows temporarily broaden
  capture to unmatched events, which default private.
  Meeting-note CRM associations are the `person_ids`, `organization_ids`, and
  `household_ids` arrays (no primary contact); calendar-anchored notes may have
  no CRM association yet. Legacy scalar contact columns remain only for the
  idempotent 0272 release backfill and are not used by the application.
  Meeting-sourced `tasks` retain `source_meeting_note_id`, require an active
  assignee through the shared task command, and mark fallback assignments with
  `assignment_needs_review`. The singleton `meeting_next_step_settings` stores
  the administrator-selected fallback owner. Pending processing proposals remain
  on `meeting_notes.action_items`; they are not another task/proposal table.
- `email_proposals` — one actionable AI signal per row (job change, bounce,
  signature update, grant opportunity, thank-you acknowledgment, …).
- `email_intel_prompts` — versioned, admin-editable review prompts per
  (`signal_type`, `review_phase`); partial uniques enforce at most one
  `active` and one `draft` per pair. The action-proposing core prompt is
  hard-coded in the API server and never stored or exposed here.
- `grant_leads` — team-shared, semantically grouped queue of open external
  grant opportunities extracted from email; `grant_lead_sightings` retains
  every contributing source email.
- `tasks`, `task_proposals`, `task_suggestion_state` — tasks and AI
  next-step suggestions.
- `trip_plans`, `trip_visit_candidates` — CRM-owned team travel intent and an
  editable priority list. Travel/meeting totals, outreach status, replies, and
  scheduled meetings are derived from these rows plus synced Gmail/Calendar
  evidence; they are not stored on the trip tables.
- `media_mentions`, `media_ingest_state` — GDELT press coverage, including
  tracking-free canonical URL identity plus deterministic relevance score and
  stored filter classification. Pinned rows remain visible regardless of the
  classification.
- `saved_views`, `bulk_operations`, `connection_enthusiasm_history`,
  `flodesk_sync_state`, `audit_log`, `cleanup_queue`, `duplicate_dismissals`,
  `coding_form_rows`, `wildflower_updates` — app plumbing and operational
  state.

`newsletter_campaigns.provider_campaign_id` is the stable Flodesk MCP email
identity; `last_engagement_synced_at` controls the daily-for-14-days, then weekly
recipient refresh whether evidence arrives through the temporary ChatGPT bridge
or the direct server connector. `newsletter_engagement` remains the sole per-campaign,
per-email evidence table for workbook and MCP inputs. The MCP merge is monotonic
for opens, clicks, counts, timestamps, and clicked-link sets. Exact normalized
email is the only automatic CRM identity link.

## Anonymous records

The `anonymous` flag on `organizations` and `people` masks the name to
"Anonymous" in the UI for everyone except the record owner and admins.
**UI-only** — names are still present in API responses. Keep `canSeeIdentity`
(display) separate from `canManageIdentity` (toggle).

## Deeper references

- Reconciliation business rules: [`docs/workbench-business-rules.md`](../../docs/workbench-business-rules.md)
- Reconciliation target design: [`docs/reconciliation-design.md`](../../docs/reconciliation-design.md)
- Reconciliation implementation status: [`docs/reconciliation-status.md`](../../docs/reconciliation-status.md)
- Evidence↔evidence ledger ADR: [`docs/adr-source-link-ledger.md`](../../docs/adr-source-link-ledger.md)
- Data provenance and sync procedures: [`docs/integrations/data-sources.md`](../../docs/integrations/data-sources.md)
- Routine schema changes: [`docs/change-recipes.md`](../../docs/change-recipes.md)

Standalone cleanup projects use existing `cleanup_queue` rows with
`target_type=work_item`, a stable target key, and `reason_code=cleanup_project`.
The first note line is their display title. They share the existing open,
resolved, and dismissed workflow; no separate task-status table is introduced.

## October 2026 feedback additions

- `notes.archived_at` and `interactions.archived_at`: logical deletion for manual
  activity; active reads and signals exclude archived rows (migration 0276).
- `calendar_sync_state.bootstrap_time_max`: provider query bound carried with
  the bootstrap page cursor so recurring-instance pagination is finite and
  stable across runs (migration 0277).
