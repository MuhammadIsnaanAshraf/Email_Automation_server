-- ─────────────────────────────────────────────────────────────
-- Migration: 20240205000001_alert_hub_cron.sql
-- Zenviqo — hourly Gmail sign-in check for the alert hub
--
-- BEFORE running: run 20240205000000_alert_hub.sql, deploy the function and
-- set its secrets (see backend/.env.example, "Alert hub"):
--   supabase functions deploy send-alert --no-verify-jwt
-- Then replace the two placeholders below:
--   <PROJECT_REF>      your Supabase project ref
--   <ALERT_API_KEY>    the same value as the function's ALERT_API_KEY secret
--
-- Each run checks how old the alert sender's Google refresh token is. From day
-- 6 (ALERT_RECONNECT_AFTER_DAYS) it emails a "reconnect Gmail" reminder, at
-- most once every 12 hours, until Gmail is reconnected. Every other hour the
-- run sends nothing.
-- ─────────────────────────────────────────────────────────────

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('zenviqo-alert-reconnect-check')
where exists (select 1 from cron.job where jobname = 'zenviqo-alert-reconnect-check');

select cron.schedule(
  'zenviqo-alert-reconnect-check',
  '17 * * * *',
  $$
    select net.http_post(
      url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/send-alert?task=reconnect-check',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-alert-key',  '<ALERT_API_KEY>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
  $$
);

-- Handy checks:
--   select * from cron.job where jobname = 'zenviqo-alert-reconnect-check';
--   select * from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'zenviqo-alert-reconnect-check') order by start_time desc limit 5;
