import { sql, type SQL } from "drizzle-orm";
import { nonDraftEmailSql } from "./emailDeliveryState";

/** UI date authority: private evidence contributes a DATE, never its contents. */
export function personLastContactedExpr(
  id: SQL = sql.raw('"people"."id"'),
  baseline: SQL = sql.raw('"people"."last_contacted"'),
): SQL {
  return sql`(SELECT MAX(contact_date) FROM (
    SELECT ${baseline} AS contact_date
    UNION ALL SELECT MAX(i.occurred_at::date) FROM interactions i
      WHERE i.archived_at IS NULL AND i.person_ids @> ARRAY[${id}]::text[] AND i.occurred_at <= NOW()
    UNION ALL SELECT MAX(m.sent_at::date) FROM email_messages m
      WHERE m.matched_person_ids @> ARRAY[${id}]::text[] AND m.sent_at <= NOW()
        AND ${nonDraftEmailSql(sql.raw("m"))}
    UNION ALL SELECT MAX(c.start_at::date) FROM calendar_events c
      WHERE c.matched_person_ids @> ARRAY[${id}]::text[] AND c.start_at <= NOW()
        AND c.status IS DISTINCT FROM 'cancelled'
  ) contact_dates)`;
}
