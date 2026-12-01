-- Additive schema only; idempotent. No calendar, note, attendee, link or task
-- rows are updated. Publish activates the shared rule-derived soft archive.
-- BEFORE Publish, review the count from preview-meeting-rule-archives.ts.
CREATE TABLE IF NOT EXISTS calendar_event_inclusion_restores (
  physical_event_key text PRIMARY KEY,
  restored_by_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  restored_at timestamptz NOT NULL DEFAULT now()
);
