-- ─────────────────────────────────────────────────────────────
-- Migration: 20240205000000_alert_hub.sql
-- Zenviqo — Alert hub: background alerts from other projects (Zenfyp coach,
-- TikTok data API) emailed through the owner's connected Gmail by the
-- `send-alert` Edge Function.
--
-- 1. alert_events: every alert that came in, sent or held back. The function
--    reads it to keep the inboxes quiet: one email per alert key per cooldown,
--    and a cap on alert emails per hour and per day.
-- 2. google_connections.refresh_token_at: when Google last issued this
--    connection's refresh token. While the Google OAuth app is in "Testing"
--    mode, Google expires refresh tokens 7 days after they are issued, so the
--    function reminds the owner to reconnect Gmail on day 6.
--
-- Service role only (RLS on, no policies): no browser reads these rows.
-- ─────────────────────────────────────────────────────────────

alter table public.google_connections
  add column if not exists refresh_token_at timestamptz;

-- Existing rows: best guess is the first connection time. Reconnect Gmail once
-- after this migration so the 7-day clock starts from a known time.
update public.google_connections
   set refresh_token_at = connected_at
 where refresh_token_at is null
   and refresh_token is not null;

create table if not exists public.alert_events (
  id          bigserial primary key,
  source      text not null,                 -- 'coach', 'data-api', 'system', ...
  alert_key   text not null,                 -- what counts as "the same alert"
  severity    text not null default 'error'
                check (severity in ('error', 'warning', 'info', 'resolved')),
  title       text not null,
  message     text,
  status      text not null default 'pending'
                check (status in ('pending', 'sent', 'suppressed', 'failed')),
  reason      text,                          -- why held back / why it failed
  channel     text,                          -- 'gmail' or 'resend' when sent
  created_at  timestamptz not null default now()
);

create index if not exists alert_events_key_time_idx on public.alert_events (alert_key, created_at desc);
create index if not exists alert_events_time_idx     on public.alert_events (created_at desc);

alter table public.alert_events enable row level security;

-- Handy checks:
--   select created_at, source, alert_key, status, reason, channel, title
--     from public.alert_events order by id desc limit 50;
