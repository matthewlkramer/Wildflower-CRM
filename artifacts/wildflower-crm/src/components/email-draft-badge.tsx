import { Badge } from "@/components/ui/badge";
import { isDraftEmail } from "@/lib/dashboard-review-api";

/** Shown wherever an email thread/message is rendered; drafts were never sent. */
export function EmailDraftBadge({ row }: { row: { isDraft?: boolean } | null | undefined }) {
  if (!isDraftEmail(row)) return null;
  return (
    <Badge
      variant="outline"
      className="h-4 border-dashed px-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
      data-testid="badge-email-draft"
    >
      Draft
    </Badge>
  );
}
