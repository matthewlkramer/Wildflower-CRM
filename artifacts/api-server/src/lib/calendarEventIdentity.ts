import { calendarEvents } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";

/** Nonempty Google ids unite mailbox copies; blank ids remain independent. */
export function calendarEventPhysicalKeySql(): SQL<string> {
  return sql<string>`CASE
    WHEN NULLIF(BTRIM(${calendarEvents.gcalEventId}), '') IS NOT NULL
      THEN BTRIM(${calendarEvents.gcalEventId})
    ELSE 'crm:' || ${calendarEvents.id}
  END`;
}
