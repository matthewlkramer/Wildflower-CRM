import { sql, type SQL } from "drizzle-orm";
import { FREE_MAIL_DOMAINS } from "./freeMailDomains";

/** Gmail delivery state, not an inference from the From header. */
export function gmailIsDraft(labelIds?: readonly string[]): boolean {
  return labelIds?.includes("DRAFT") ?? false;
}

/** Both incoming contact and outgoing outreach must exclude unsent drafts. */
export function nonDraftEmailSql(alias: SQL = sql.raw('"email_messages"')): SQL<boolean> {
  return sql<boolean>`${alias}.is_draft = false`;
}

/** Shared priority-thread projection. Private contents retain mailbox-owner visibility. */
export function recentEmailThreadsExpr(
  matchColumn: "matched_organization_ids" | "matched_person_ids",
  entityId: SQL,
  viewerId: string,
): SQL {
  const col = (alias: string) => sql.raw(`${alias}.${matchColumn}`);
  // Matching a person anywhere in To/Cc is not evidence that they replied.
  // Use canonical email ownership (and current contacts/domain for a funder).
  const senderMatches = sql`(
    NOT EXISTS (SELECT 1 FROM users team_sender WHERE lower(team_sender.email) = lower(actual.from_email))
    AND (
      EXISTS (
        SELECT 1 FROM emails sender
        WHERE lower(sender.email) = lower(actual.from_email)
          AND ${matchColumn === "matched_person_ids"
            ? sql`sender.person_id = ${entityId}`
            : sql`(sender.organization_id = ${entityId} OR EXISTS (
                SELECT 1 FROM people_entity_roles role
                JOIN people contact ON contact.id = role.person_id AND contact.archived_at IS NULL
                WHERE role.person_id = sender.person_id AND role.organization_id = ${entityId}
                  AND role.current = 'current'
              ))`}
      )
      ${matchColumn === "matched_organization_ids" ? sql`OR EXISTS (
        SELECT 1 FROM organizations domain_owner WHERE domain_owner.id = ${entityId}
          AND lower(domain_owner.email_domain) = split_part(lower(actual.from_email), '@', 2)
          AND lower(domain_owner.email_domain) NOT IN (${sql.join([...FREE_MAIL_DOMAINS].map(domain => sql`${domain}`), sql`, `)})
      )` : sql``}
    )
  )`;
  return sql`(
    SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT(
      'subject', latest.subject, 'sentAt', latest.sent_at,
      'isDraft', latest.is_draft,
      'awaitingReply', COALESCE(actual.direction = 'received' AND ${senderMatches} AND NOT EXISTS (
        SELECT 1 FROM email_messages outreach
        WHERE ${col("outreach")} @> ARRAY[${entityId}]::text[]
          AND ${nonDraftEmailSql(sql.raw("outreach"))}
          AND outreach.direction = 'sent' AND outreach.sent_at >= actual.sent_at
          AND EXISTS (
            SELECT 1 FROM unnest(
              COALESCE(outreach.to_emails, '{}'::text[]) ||
              COALESCE(outreach.cc_emails, '{}'::text[]) ||
              COALESCE(outreach.bcc_emails, '{}'::text[])
            ) recipient(address)
            WHERE lower(recipient.address) = lower(actual.from_email)
          )
      ), false)
    ) ORDER BY latest.sent_at DESC), '[]'::json)
    FROM (SELECT * FROM (
      SELECT DISTINCT ON (COALESCE(m.gmail_thread_id, m.gmail_message_id))
        COALESCE(m.gmail_thread_id, m.gmail_message_id) AS thread_key,
        CASE WHEN NOT m.is_private OR m.mailbox_user_id = ${viewerId}
          THEN COALESCE(NULLIF(BTRIM(m.subject), ''), '(no subject)')
          ELSE 'Private email thread' END AS subject,
        m.sent_at, m.is_draft
      FROM email_messages m
      WHERE ${col("m")} @> ARRAY[${entityId}]::text[]
      ORDER BY COALESCE(m.gmail_thread_id, m.gmail_message_id), m.sent_at DESC,
        m.is_draft ASC, (m.direction = 'sent') DESC, m.id DESC
    ) thread_states ORDER BY sent_at DESC, thread_key LIMIT 3) latest
    LEFT JOIN LATERAL (
        SELECT e.direction, e.sent_at, e.from_email
        FROM email_messages e
        WHERE COALESCE(e.gmail_thread_id, e.gmail_message_id)
                = latest.thread_key
          AND ${col("e")} @> ARRAY[${entityId}]::text[]
          AND ${nonDraftEmailSql(sql.raw("e"))}
        ORDER BY e.sent_at DESC, (e.direction = 'sent') DESC, e.id DESC LIMIT 1
    ) actual ON true
  )`;
}
