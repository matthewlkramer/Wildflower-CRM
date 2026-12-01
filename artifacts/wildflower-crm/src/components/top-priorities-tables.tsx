import { useMemo, useState } from "react";
import { Link } from "wouter";
import type {
  TopPriorityGiftOrPledgeSummary,
  TopPriorityEmailThread,
  TopPriorityOpenAsk,
  TopPriorityOrganization,
  TopPriorityPerson,
} from "@workspace/api-client-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SkeletonRows } from "@/components/ui/skeleton";
import { PriorityStar } from "@/components/priority-star";
import { useUserNameMap } from "@/components/user-picker";
import { EmailDraftBadge } from "@/components/email-draft-badge";
import { ANONYMOUS_LABEL } from "@/lib/visibility";
import { personDisplayName } from "@/lib/person";
import { formatCurrency, formatDateShort, formatEnum } from "@/lib/format";
import { useTableState, sortRows, SortableTH } from "@/lib/table-helpers";
import { cn } from "@/lib/utils";

export type PriorityKindFilter = "all" | "funders" | "individuals";
export const PEOPLE_PREVIEW_LIMIT = 4;

type PersonLink = { key: string; href: string; label: string };

export type UnifiedPriorityRow = {
  key: string;
  kind: "funder" | "individual";
  id: string;
  name: string;
  href: string;
  ownerUserId: string | null;
  openAsks: TopPriorityOpenAsk[];
  openTaskCount: number;
  threads: TopPriorityEmailThread[];
  summary: TopPriorityGiftOrPledgeSummary | null | undefined;
  people: PersonLink[];
  largestAsk: number | null;
};

function largestAsk(asks: TopPriorityOpenAsk[]): number | null {
  const amounts = asks
    .map((ask) => (ask.askAmount != null ? Number(ask.askAmount) : NaN))
    .filter((n) => Number.isFinite(n));
  return amounts.length ? Math.max(...amounts) : null;
}

function personLabel(person: TopPriorityPerson) {
  return person.anonymous && !person.fullName && !person.firstName
    ? ANONYMOUS_LABEL
    : personDisplayName({
        fullName: person.fullName,
        firstName: person.firstName,
        lastName: person.lastName,
        nickname: null,
        id: person.id,
      });
}

export function buildPriorityRows(
  funders: TopPriorityOrganization[],
  individuals: TopPriorityPerson[],
): UnifiedPriorityRow[] {
  const funderRows: UnifiedPriorityRow[] = funders.map((funder) => ({
    key: `org-${funder.id}`,
    kind: "funder",
    id: funder.id,
    name: funder.name,
    href: `/organizations/${funder.id}`,
    ownerUserId: funder.ownerUserId,
    openAsks: funder.openAsks ?? [],
    openTaskCount: funder.openTaskCount,
    threads: funder.recentEmailThreads ?? [],
    summary: funder.giftOrPledgeSummary,
    people: (funder.affiliatedPeople ?? []).map((p) => ({
      key: `p-${p.personId}`,
      href: `/individuals/${p.personId}`,
      label: p.personName,
    })),
    largestAsk: largestAsk(funder.openAsks ?? []),
  }));
  const personRows: UnifiedPriorityRow[] = individuals.map((person) => {
    const people: PersonLink[] = [];
    if (person.householdId && person.householdName) {
      people.push({
        key: `h-${person.householdId}`,
        href: `/households/${person.householdId}`,
        label: person.householdName,
      });
    }
    for (const org of person.organizations ?? []) {
      people.push({
        key: `o-${org.organizationId}`,
        href: `/organizations/${org.organizationId}`,
        label: org.organizationName,
      });
    }
    return {
      key: `person-${person.id}`,
      kind: "individual",
      id: person.id,
      name: personLabel(person),
      href: `/individuals/${person.id}`,
      ownerUserId: person.ownerUserId,
      openAsks: person.openAsks ?? [],
      openTaskCount: person.openTaskCount,
      threads: person.recentEmailThreads ?? [],
      summary: person.giftOrPledgeSummary,
      people,
      largestAsk: largestAsk(person.openAsks ?? []),
    };
  });
  return [...funderRows, ...personRows];
}

function KindTag({ kind }: { kind: UnifiedPriorityRow["kind"] }) {
  return (
    <span
      className={cn(
        "rounded px-1 py-px text-[10px] font-semibold uppercase tracking-wide",
        kind === "funder"
          ? "bg-secondary text-secondary-foreground"
          : "bg-accent/10 text-accent",
      )}
      data-testid={`tag-kind-${kind}`}
    >
      {kind === "funder" ? "Funder" : "Individual"}
    </span>
  );
}

export function PeopleCell({ people }: { people: PersonLink[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!people.length) return <span className="text-muted-foreground">—</span>;
  const shown = expanded ? people : people.slice(0, PEOPLE_PREVIEW_LIMIT);
  const hidden = people.length - shown.length;
  return (
    <div className="flex flex-wrap items-baseline gap-x-1 text-sm">
      {shown.map((person, index) => (
        <span key={person.key}>
          <Link href={person.href} className="text-primary hover:underline">
            {person.label}
          </Link>
          {index < shown.length - 1 ? (
            <span className="text-muted-foreground">,</span>
          ) : null}
        </span>
      ))}
      {hidden > 0 ? (
        <button
          type="button"
          className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => setExpanded(true)}
          data-testid="button-people-more"
        >
          +{hidden} more
        </button>
      ) : expanded && people.length > PEOPLE_PREVIEW_LIMIT ? (
        <button
          type="button"
          className="text-xs font-medium text-muted-foreground hover:text-foreground hover:underline"
          onClick={() => setExpanded(false)}
        >
          Show less
        </button>
      ) : null}
    </div>
  );
}

function OpenAsksCell({ asks }: { asks: TopPriorityOpenAsk[] }) {
  if (!asks.length) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="space-y-1">
      {asks.map((ask) => (
        <div key={ask.opportunityId} className="leading-tight">
          <Link
            href={`/opportunities/${ask.opportunityId}`}
            className="font-medium text-primary hover:underline"
          >
            {ask.opportunityName}
          </Link>
          <div className="text-xs text-muted-foreground">
            {ask.askAmount ? formatCurrency(ask.askAmount) : "Amount not set"}
            {" · "}
            {ask.stage ? formatEnum(ask.stage) : "Stage not set"}
            {" · "}
            {ask.projectedCloseDate
              ? `Closes ${formatDateShort(ask.projectedCloseDate)}`
              : "No projected close"}
          </div>
        </div>
      ))}
    </div>
  );
}

function GiftOrPledgeCell({
  summary,
}: {
  summary: TopPriorityGiftOrPledgeSummary | null | undefined;
}) {
  if (!summary) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="text-sm leading-tight tabular-nums">
      <div className="font-medium">
        {summary.kind === "gift" ? "Gift" : "Pledge"}{" "}
        {formatCurrency(summary.amount)}
      </div>
      <div className="text-xs text-muted-foreground">
        {summary.date ? formatDateShort(summary.date) : "Date not set"}
        {summary.kind === "pledge" && summary.paymentStatus
          ? ` · ${formatEnum(summary.paymentStatus)}`
          : ""}
      </div>
    </div>
  );
}

export function EmailThreadsCell({
  threads,
}: {
  threads: TopPriorityEmailThread[];
}) {
  if (!threads.length) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="space-y-1 text-xs">
      {threads.map((thread, index) => (
        <div
          key={`${thread.sentAt}-${index}`}
          className={
            thread.awaitingReply
              ? "rounded border-l-2 border-amber-500 bg-amber-50 px-1.5 py-0.5 text-foreground dark:bg-amber-950/20"
              : "text-muted-foreground"
          }
        >
          <div
            className={cn(
              "flex items-center gap-1",
              thread.awaitingReply ? "font-semibold" : "font-medium",
            )}
          >
            <EmailDraftBadge row={thread} />
            <span className="truncate">{thread.subject}</span>
          </div>
          <div>
            {formatDateShort(thread.sentAt)}
            {thread.awaitingReply
              ? " · Donor replied — awaiting our response"
              : ""}
          </div>
        </div>
      ))}
    </div>
  );
}

const FILTERS: { value: PriorityKindFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "funders", label: "Funders" },
  { value: "individuals", label: "Individuals" },
];

/**
 * One table for top-priority funders and individuals. Props are unchanged
 * from the earlier two-table version so every consumer (dashboard card,
 * /top-priorities page) keeps working.
 */
export function TopPrioritiesTables({
  funders,
  individuals,
  loading,
  tableIdPrefix = "top-priority",
}: {
  funders: TopPriorityOrganization[];
  individuals: TopPriorityPerson[];
  loading: boolean;
  tableIdPrefix?: string;
}) {
  const [filter, setFilter] = useState<PriorityKindFilter>("all");
  const tableState = useTableState(`${tableIdPrefix}-unified`, {
    key: "largestAsk",
    dir: "desc",
  });
  const userNames = useUserNameMap();
  const rows = useMemo(
    () => buildPriorityRows(funders, individuals),
    [funders, individuals],
  );
  const counts = {
    all: rows.length,
    funders: funders.length,
    individuals: individuals.length,
  };
  const sorted = useMemo(() => {
    const visible = rows.filter(
      (row) =>
        filter === "all" ||
        (filter === "funders" ? row.kind === "funder" : row.kind === "individual"),
    );
    return sortRows(
      visible,
      {
        name: (row) => row.name,
        owner: (row) =>
          row.ownerUserId
            ? (userNames.get(row.ownerUserId) ?? row.ownerUserId)
            : null,
        largestAsk: (row) => row.largestAsk,
        openTaskCount: (row) => row.openTaskCount,
      },
      tableState.sort,
    );
  }, [rows, filter, tableState.sort, userNames]);

  return (
    <div data-testid="top-priorities-tables">
      <div
        className="flex flex-wrap items-center gap-1.5 px-4 pb-2"
        role="group"
        aria-label="Filter top priorities"
      >
        {FILTERS.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={filter === option.value}
            onClick={() => setFilter(option.value)}
            data-testid={`chip-priority-${option.value}`}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors",
              filter === option.value
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {option.label}
            {!loading ? (
              <span className="ml-1 tabular-nums opacity-75">
                {counts[option.value]}
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <Table className="[&_td]:py-1.5 [&_th]:h-8">
        <TableHeader>
          <TableRow>
            <SortableTH colKey="name" {...tableState} className="pl-4">
              Name
            </SortableTH>
            <SortableTH colKey="owner" {...tableState} className="w-32">
              Owner
            </SortableTH>
            <SortableTH colKey="largestAsk" {...tableState}>
              Open opportunities
            </SortableTH>
            <SortableTH
              colKey="openTaskCount"
              {...tableState}
              align="right"
              className="w-24"
            >
              Open tasks
            </SortableTH>
            <TableHead className="min-w-44">Recent email threads</TableHead>
            <TableHead className="w-36">Gift or pledge</TableHead>
            <TableHead className="w-48 pr-4">People</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <SkeletonRows cols={7} />
          ) : sorted.length === 0 ? (
            <TableRow>
              <TableCell
                colSpan={7}
                className="py-6 text-center text-muted-foreground"
              >
                {filter === "funders"
                  ? "No top-priority funders in this view"
                  : filter === "individuals"
                    ? "No top-priority individuals in this view"
                    : "No top priorities in this view"}
              </TableCell>
            </TableRow>
          ) : (
            sorted.map((row) => (
              <TableRow key={row.key} data-testid={`row-priority-${row.key}`}>
                <TableCell className="pl-4">
                  <div className="flex items-center gap-1.5">
                    <PriorityStar priority="top" size="sm" />
                    <Link
                      href={row.href}
                      className="font-medium text-primary hover:underline"
                    >
                      {row.name}
                    </Link>
                    <KindTag kind={row.kind} />
                  </div>
                </TableCell>
                <TableCell className="text-sm">
                  {row.ownerUserId ? (
                    (userNames.get(row.ownerUserId) ?? row.ownerUserId)
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <OpenAsksCell asks={row.openAsks} />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {row.openTaskCount > 0 ? (
                    <span className="font-medium">{row.openTaskCount}</span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <EmailThreadsCell threads={row.threads} />
                </TableCell>
                <TableCell>
                  <GiftOrPledgeCell summary={row.summary} />
                </TableCell>
                <TableCell className="pr-4">
                  <PeopleCell people={row.people} />
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
