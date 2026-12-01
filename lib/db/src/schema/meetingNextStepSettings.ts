import { pgTable, text } from "drizzle-orm/pg-core";
import { users } from "./users";

export const meetingNextStepSettings = pgTable("meeting_next_step_settings", {
  id: text("id").primaryKey(),
  assigneeUserId: text("assignee_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
});
