-- HUMAN RUN ONLY, AFTER Publish creates email_messages.is_draft (0290).
-- Matt identified this one November 29 unsent draft in his Dec 1 review.
-- Confirm it is still unsent in Gmail before running. Do not run after sending it.
-- Metadata-only production inspection found exactly one matching stored copy.
-- Does not change dates, content, matches, people, tasks, agendas or sync cursors.
-- From the repository root:
-- psql "$PROD_DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0291_reviewed_nancy_draft_correction.sql
DO $$
DECLARE target_ids text[]; changed integer;
BEGIN
  SELECT array_agg(m.id) INTO target_ids FROM email_messages m
  WHERE m.sent_at = '2026-11-29 23:53:06+00'::timestamptz
    AND m.direction = 'sent'
    AND lower(trim(m.subject)) = 're: checking back in'
    AND EXISTS (
      SELECT 1 FROM people p WHERE p.id = ANY(m.matched_person_ids)
      AND (lower(trim(p.full_name)) = 'nancy peretsman'
        OR (lower(trim(p.first_name)) = 'nancy' AND lower(trim(p.last_name)) = 'peretsman'))
    );
  IF COALESCE(cardinality(target_ids), 0) <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one reviewed draft; stop and review metadata again.';
  END IF;
  UPDATE email_messages SET is_draft = true
    WHERE id = ANY(target_ids) AND is_draft = false;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RAISE NOTICE 'Reviewed draft copies corrected: %', changed;
END $$;
