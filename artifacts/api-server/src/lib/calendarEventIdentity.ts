import { sql, type SQL } from "drizzle-orm";

/**
 * Nonempty Google ids unite mailbox copies; blank ids remain independent.
 * Literal qualifiers survive Drizzle's SELECT-projection rewriting, including
 * subqueries against disposition tables that have their own id column.
 */
export function calendarEventPhysicalKeySql(): SQL<string> {
  return sql<string>`CASE
    WHEN NULLIF(BTRIM("calendar_events"."gcal_event_id"), '') IS NOT NULL
      THEN BTRIM("calendar_events"."gcal_event_id")
    ELSE 'crm:' || "calendar_events"."id"
  END`;
}
