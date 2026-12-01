import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users";

/** Explicit staff decision, not a second stored eligibility/archival status. */
export const calendarEventInclusionRestores = pgTable("calendar_event_inclusion_restores", {
  physicalEventKey: text("physical_event_key").primaryKey(),
  restoredByUserId: text("restored_by_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  restoredAt: timestamp("restored_at", { withTimezone: true }).notNull().defaultNow(),
});
