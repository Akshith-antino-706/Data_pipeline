-- 121: Drop unused / duplicate indexes (about 8.5 GB) and replace idx_esl_status with a small one.
--
-- Evidence (read-only checks on prod, 30 Nov 2026; usage counted since the server started 25 Jun,
-- no replica, no stats reset):
--   * duplicates — another index starts with the same columns, and EXPLAIN on the app's real
--     queries picks that one (idx_journey_entries_run, idx_journey_entries_status) or the
--     covering index is a primary/unique key (the four small ones, idx_stg_target);
--   * checked — EXPLAIN on the app's queries never picks them, and pg_stat_statements has no
--     query that needs them (day_number report retired; ses_events is joined on message_id).
-- None of them is the only index behind a foreign key.
--
-- HOW TO RUN — with psql, NOT through a /api/v*/migrate endpoint:
--   DROP/CREATE INDEX CONCURRENTLY cannot run inside a transaction, and the endpoints send the
--   whole file as one batch (one implicit transaction). psql runs each statement on its own:
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/migrations/121_drop_unused_indexes.sql
--   Run 06:30–11:30 Dubai (outside the send windows and the night jobs). CONCURRENTLY never
--   blocks sends; each statement waits for running queries on that table to finish first.
--   Everything is IF EXISTS / IF NOT EXISTS, so a re-run after a failure is safe.
--
-- UNDO — every index can be rebuilt without blocking (definitions at the bottom of this file).

-- 1. Replacement first, so the Home "failed in last 24 h" card and the queued-emails check
--    (overview.ts, JourneyService.ts) gain an index before the old one goes. Today the
--    failed-in-24h query reads all of email_send_log (EXPLAIN: Seq Scan).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_esl_failed_queued_created
  ON email_send_log (created_at) WHERE status IN ('failed', 'queued');

-- 2. Duplicates
DROP INDEX CONCURRENTLY IF EXISTS idx_journey_entries_run;           -- 3.7 GB; lookups use journey_entries_pkey / idx_journey_entries_journey
DROP INDEX CONCURRENTLY IF EXISTS idx_journey_entries_status;        -- 968 MB; active count uses idx_je_journey_status_node
DROP INDEX CONCURRENTLY IF EXISTS idx_stg_target;                    -- 47 MB; covered by idx_stg_target_bs_sid
DROP INDEX CONCURRENTLY IF EXISTS idx_gae_source;                    -- covered by idx_gae_source_type
DROP INDEX CONCURRENTLY IF EXISTS idx_dgm_group;                     -- covered by department_group_members_pkey
DROP INDEX CONCURRENTLY IF EXISTS idx_popularity_snapshots_lookup;   -- covered by the (journey_id, node_id, run_id, …) unique key
DROP INDEX CONCURRENTLY IF EXISTS idx_analytics_campaign;            -- covered by uq_analytics_bucket

-- 3. Checked unused
DROP INDEX CONCURRENTLY IF EXISTS idx_journey_events_type;           -- 1.3 GB
DROP INDEX CONCURRENTLY IF EXISTS idx_esl_day_number;                -- 1.0 GB
DROP INDEX CONCURRENTLY IF EXISTS idx_ses_events_email;              -- 303 MB
DROP INDEX CONCURRENTLY IF EXISTS idx_ses_events_type;               -- 263 MB

-- 4. Replaced (after its replacement exists)
DROP INDEX CONCURRENTLY IF EXISTS idx_esl_status;                    -- 1.2 GB → idx_esl_failed_queued_created

-- UNDO (only if a query turns out to need one; each builds without blocking):
--   CREATE INDEX CONCURRENTLY idx_journey_entries_run ON journey_entries (journey_id, last_run_id);
--   CREATE INDEX CONCURRENTLY idx_journey_entries_status ON journey_entries (status);
--   CREATE INDEX CONCURRENTLY idx_stg_target ON rayna_csv_staging (target_table);
--   CREATE INDEX CONCURRENTLY idx_gae_source ON giveaway_affiliate_events (source);
--   CREATE INDEX CONCURRENTLY idx_dgm_group ON department_group_members (group_id);
--   CREATE INDEX CONCURRENTLY idx_popularity_snapshots_lookup ON popularity_snapshots (journey_id, node_id, run_id);
--   CREATE INDEX CONCURRENTLY idx_analytics_campaign ON campaign_analytics (campaign_id);
--   CREATE INDEX CONCURRENTLY idx_journey_events_type ON journey_events (event_type);
--   CREATE INDEX CONCURRENTLY idx_esl_day_number ON email_send_log (day_number) WHERE day_number IS NOT NULL;
--   CREATE INDEX CONCURRENTLY idx_ses_events_email ON ses_events (email);
--   CREATE INDEX CONCURRENTLY idx_ses_events_type ON ses_events (event_type);
--   CREATE INDEX CONCURRENTLY idx_esl_status ON email_send_log (status);
