-- Additive development schema preparation. Managed Publish carries the schema
-- to production; the separately reviewed 0288 file handles existing data.
CREATE TABLE IF NOT EXISTS meeting_next_step_settings (
  id text PRIMARY KEY,
  assignee_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_meeting_note_id text
  REFERENCES meeting_notes(id) ON DELETE RESTRICT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignment_needs_review boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS tasks_source_meeting_note_idx ON tasks(source_meeting_note_id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tasks'::regclass AND conname='tasks_meeting_owner_required') THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_meeting_owner_required
      CHECK (source_meeting_note_id IS NULL OR assignee_user_id IS NOT NULL);
  END IF;
END $$;
