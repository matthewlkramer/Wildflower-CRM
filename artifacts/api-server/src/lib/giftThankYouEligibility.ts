import { giftsAndPayments } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";

/** A dismissal is not a sent acknowledgement; government is an organization type. */
export function giftNeedsThankYouSql(): SQL<boolean> {
  return sql<boolean>`(
    ${giftsAndPayments.thankYouSentAt} IS NULL
    AND NOT ${giftsAndPayments.thankYouNotNeeded}
    AND NOT EXISTS (
      SELECT 1 FROM organizations government
      WHERE government.id = ${giftsAndPayments.organizationId}
        AND government.entity_type = 'government'
    )
  )`;
}
