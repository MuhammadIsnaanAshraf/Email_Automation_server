-- ─────────────────────────────────────────────────────────────
-- Migration: 20240127000001_domain_send_cron.sql
-- Zenviqo — Cron wiring for the domain (Resend) sender
--
-- BEFORE running: deploy the function and set its secrets.
--   supabase functions deploy domain-send-tick --no-verify-jwt
--   supabase secrets set RESEND_API_KEY=re_xxx RESEND_FROM_DOMAIN=yourdomain.com
--   supabase secrets set DOMAIN_SEND_TICK_SECRET=xxx   (optional — falls back
--                                                      to SEND_TICK_SECRET)
-- Then replace the two placeholders below:
--   <PROJECT_REF>              your Supabase project ref
--   <DOMAIN_SEND_TICK_SECRET>  the secret the function checks
--                              (DOMAIN_SEND_TICK_SECRET, or SEND_TICK_SECRET)
--
-- Ticks every minute, like the Gmail sender. Separate job, separate function:
-- the two pipelines never share a queue.
-- ─────────────────────────────────────────────────────────────

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('zenviqo-domain-send-tick')
where exists (select 1 from cron.job where jobname = 'zenviqo-domain-send-tick');

select cron.schedule(
  'zenviqo-domain-send-tick',
  '* * * * *',
  $$
    select net.http_post(
      url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/domain-send-tick',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'x-tick-secret', '<DOMAIN_SEND_TICK_SECRET>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 58000
    );
  $$
);

-- Handy checks:
--   select * from cron.job where jobname = 'zenviqo-domain-send-tick';
--   select status, count(*) from public.domain_sends group by 1;
--   select id, name, status, sent_count, failed_count, last_error from public.domain_campaigns order by created_at desc;
