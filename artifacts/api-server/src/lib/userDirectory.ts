import { users } from "@workspace/db/schema";
import { and, isNull, isNotNull, like, not, or } from "drizzle-orm";

/** Rows available in the ordinary owner picker; excluded IDs display as IDs. */
export const userPickerVisibility = and(
  isNull(users.archivedAt),
  or(
    not(like(users.email, "%@unknown.com")),
    isNotNull(users.firstName),
    isNotNull(users.lastName),
    isNotNull(users.displayName),
  ),
);
