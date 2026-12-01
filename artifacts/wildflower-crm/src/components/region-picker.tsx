import { useEffect, useMemo, useState } from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import {
  useListRegions,
  getListRegionsQueryKey,
  type Region,
} from "@workspace/api-client-react";
import {
  EditTriggerRow,
  ActionButtons,
  useSaveRunner,
} from "@/components/inline-edit";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { regionDisplayName } from "@workspace/api-zod";
export { regionDisplayName };
import {
  RegionTypeBadge,
  groupRegionOptions,
  matchesRegionQuery,
  useRegionOptions,
  useRegionRecents,
  type RegionOption,
  type RegionPickerContext,
} from "@/components/region-picker-core";
import { RegionCreateDialog } from "@/components/region-create-dialog";
import { useIsAdmin } from "@/hooks/use-is-admin";

const PAGE_SIZE = 1000;
const QUERY_PARAMS = { limit: PAGE_SIZE } as const;

// Build an id→region lookup so display helpers can resolve ancestors.
export function buildRegionIndex(
  regions: ReadonlyArray<Region>,
): Map<string, Region> {
  const m = new Map<string, Region>();
  for (const r of regions) m.set(r.id, r);
  return m;
}

export function useRegionNameMap(): Map<string, string> {
  const { data } = useListRegions(QUERY_PARAMS, {
    query: {
      queryKey: getListRegionsQueryKey(QUERY_PARAMS),
      staleTime: 5 * 60_000,
    },
  });
  return useMemo(() => {
    const regions = data?.data ?? [];
    const byId = buildRegionIndex(regions);
    const m = new Map<string, string>();
    for (const r of regions) m.set(r.id, regionDisplayName(r, byId));
    return m;
  }, [data]);
}

/**
 * Inline-edit single-region picker. Search-first (name, path, state
 * abbreviation, alias), type-grouped for the picker context, recents on top,
 * type badges. One-click create is retired: admins get a "New region…" entry
 * that opens the structured create dialog; non-admins can only select.
 */
export function InlineEditRegionPicker({
  value,
  onSave,
  label = "Region",
  testIdBase,
  context = "home",
}: {
  value: string | null;
  onSave: (next: string | null) => unknown | Promise<unknown>;
  label?: string;
  testIdBase?: string;
  context?: RegionPickerContext;
}) {
  const { options, byId } = useRegionOptions();
  const { recents, recordRecent } = useRegionRecents(context);
  const isAdmin = useIsAdmin();

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(value);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const { busy, run } = useSaveRunner();

  useEffect(() => {
    if (editing) {
      setDraft(value);
      setQuery("");
      setPopoverOpen(false);
    }
  }, [editing, value]);

  useEffect(() => {
    if (!popoverOpen) setQuery("");
  }, [popoverOpen]);

  const labelFor = (id: string | null) =>
    id ? (byId.get(id)?.label ?? `${id} (unknown)`) : null;

  if (!editing) {
    return (
      <EditTriggerRow
        display={labelFor(value) ?? "—"}
        onEdit={() => setEditing(true)}
        testIdBase={testIdBase}
        ariaLabel={`Edit ${label}`}
      />
    );
  }

  const term = query.trim();
  const visible = term ? options.filter((o) => matchesRegionQuery(o, term)) : options;
  const groups = groupRegionOptions(visible, context);
  const recentOptions = term
    ? []
    : recents.map((id) => byId.get(id)).filter((o): o is RegionOption => !!o);

  const dirty = (draft ?? null) !== (value ?? null);
  const trySave = () => {
    if (!dirty || busy) return;
    run(() => onSave(draft ?? null), () => setEditing(false));
  };
  const select = (next: string | null) => {
    setDraft(next);
    setPopoverOpen(false);
    if (next) recordRecent(next);
  };

  const renderItem = (o: RegionOption) => (
    <CommandItem
      key={o.id}
      value={o.id}
      onSelect={() => select(o.id)}
      data-testid={testIdBase ? `select-${testIdBase}-option-${o.id}` : undefined}
    >
      <Check
        className={cn("mr-2 h-4 w-4", draft === o.id ? "opacity-100" : "opacity-0")}
      />
      <span className="truncate">{o.label}</span>
      <RegionTypeBadge type={o.type} />
    </CommandItem>
  );

  return (
    <div className="flex items-center gap-1 min-w-0">
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            size="sm"
            className="h-8 min-w-0 flex-1 justify-between font-normal"
            disabled={busy}
            data-testid={testIdBase ? `select-${testIdBase}` : undefined}
          >
            <span className="truncate">
              {labelFor(draft) ?? `Select ${label.toLowerCase()}…`}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="p-0 w-[--radix-popover-trigger-width] min-w-[280px]"
          align="start"
        >
          <Command shouldFilter={false}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder="Search name, state, or alias…"
              data-testid={testIdBase ? `select-${testIdBase}-search` : undefined}
            />
            <CommandList className="max-h-[300px]">
              {visible.length === 0 && !isAdmin ? (
                <CommandEmpty>
                  No matches.
                  <span className="mt-1 block text-xs text-muted-foreground">
                    Can't find this region? Ask an admin to add it.
                  </span>
                </CommandEmpty>
              ) : null}
              <CommandGroup>
                <CommandItem
                  value="__null__"
                  onSelect={() => select(null)}
                  data-testid={
                    testIdBase ? `select-${testIdBase}-option-none` : undefined
                  }
                >
                  <Check
                    className={cn(
                      "mr-2 h-4 w-4",
                      draft === null ? "opacity-100" : "opacity-0",
                    )}
                  />
                  <span className="text-muted-foreground">— None —</span>
                </CommandItem>
              </CommandGroup>
              {recentOptions.length > 0 && (
                <CommandGroup heading="Recent">
                  {recentOptions.map((o) => renderItem(o))}
                </CommandGroup>
              )}
              {groups.map((g) => (
                <CommandGroup key={g.key} heading={g.heading}>
                  {g.options.map((o) => renderItem(o))}
                </CommandGroup>
              ))}
              {isAdmin && (
                <CommandGroup heading="Admin">
                  <CommandItem
                    value="__create__"
                    onSelect={() => {
                      setPopoverOpen(false);
                      setCreateOpen(true);
                    }}
                    data-testid={
                      testIdBase ? `select-${testIdBase}-create` : undefined
                    }
                  >
                    <Plus className="mr-2 h-4 w-4" />
                    New region…
                  </CommandItem>
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      <ActionButtons
        busy={busy}
        canSave={dirty}
        onSave={trySave}
        onCancel={() => setEditing(false)}
        testIdBase={testIdBase}
        label={label}
      />
      {isAdmin && (
        <RegionCreateDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          initialName={term}
          onCreated={(id) => setDraft(id)}
        />
      )}
    </div>
  );
}
