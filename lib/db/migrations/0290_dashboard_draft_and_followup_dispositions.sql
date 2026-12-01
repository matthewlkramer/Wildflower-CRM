-- Additive schema only. Existing no-notes decisions retain their meaning.
-- Human Publish applies schema; no existing report, note, gift or agenda is changed.
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS is_draft boolean NOT NULL DEFAULT false;
ALTER TABLE gifts_and_payments ADD COLUMN IF NOT EXISTS thank_you_not_needed boolean NOT NULL DEFAULT false;
ALTER TABLE meeting_note_dismissals ADD COLUMN IF NOT EXISTS notes_not_needed boolean NOT NULL DEFAULT true;
ALTER TABLE meeting_note_dismissals ADD COLUMN IF NOT EXISTS next_steps_not_needed boolean NOT NULL DEFAULT false;
