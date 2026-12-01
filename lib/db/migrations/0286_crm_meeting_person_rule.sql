-- Apply with psql -1 -v ON_ERROR_STOP=1. No calendar or note rows are removed.
-- The initial column default preserves ALL existing rows for review, including
-- when managed Publish adds it. New trip-only rows explicitly insert NULL.
-- Replay never updates existing NULLs, so it cannot admit newer travel rows.
ALTER TABLE calendar_events
  ADD COLUMN IF NOT EXISTS crm_admitted_at timestamptz DEFAULT now();
ALTER TABLE calendar_events ALTER COLUMN crm_admitted_at SET DEFAULT now();
