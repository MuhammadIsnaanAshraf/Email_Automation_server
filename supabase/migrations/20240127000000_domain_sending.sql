-- ============================================================
-- Domain sending (Resend) — a second, fully separate send pipeline
--
-- Sends TRANSACTIONAL email from the platform's own verified domain through
-- the Resend API. Nothing here touches the Gmail pipeline: it has its own
-- templates, contact sheets, campaigns, outbox, suppression list, claim
-- function and Edge Function (domain-send-tick). The Gmail tables
-- (templates, recipient_lists, campaigns, campaign_sends, …) are unchanged.
--
--   domain_templates           reusable templates (plain text or HTML)
--   domain_lists               an uploaded sheet
--   domain_recipients          one row per sheet row (validated)
--   domain_campaigns           a scheduled send of one sheet
--   domain_campaign_templates  the campaign's ORDERED template snapshot —
--                              recipient #k gets template (k mod N)
--   domain_sends               per-recipient outbox (the queue)
--   domain_suppressions        addresses never emailed again (hard bounce,
--                              complaint, or added by hand)
--   domain_send_events         Resend webhook audit trail (deduped)
--
-- Admin-only feature. RLS is ON with NO policies on every table: only the
-- service-role backend and Edge Functions can read or write any of it.
-- ============================================================

-- ── 1. Templates ─────────────────────────────────────────────
create table if not exists public.domain_templates (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 200),
  subject     text not null check (char_length(subject) between 1 and 500),
  -- 'text' (the default) is sent as a plain-text email; 'html' is sent as HTML
  -- with an auto-generated plain-text alternative.
  format      text not null default 'text' check (format in ('text', 'html')),
  body        text not null check (char_length(body) between 1 and 200000),
  variables   text[] not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists domain_templates_user_updated_idx
  on public.domain_templates (user_id, updated_at desc);

drop trigger if exists domain_templates_updated_at on public.domain_templates;
create trigger domain_templates_updated_at
  before update on public.domain_templates
  for each row execute function public.update_updated_at_column();

alter table public.domain_templates enable row level security;

-- ── 2. Contact sheets ────────────────────────────────────────
create table if not exists public.domain_lists (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  name             text not null check (char_length(name) between 1 and 200),
  source_filename  text,
  headers          text[] not null default '{}',
  -- { email: "Email", name: "Full Name", username: "Handle", … } — the header
  -- each canonical field was read from (null when not mapped).
  column_map       jsonb not null default '{}'::jsonb,
  -- Every {{variable}} a row of this sheet can fill.
  tokens           text[] not null default '{}',
  total_rows       integer not null default 0,
  valid_rows       integer not null default 0,
  invalid_rows     integer not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists domain_lists_user_created_idx
  on public.domain_lists (user_id, created_at desc);

drop trigger if exists domain_lists_updated_at on public.domain_lists;
create trigger domain_lists_updated_at
  before update on public.domain_lists
  for each row execute function public.update_updated_at_column();

alter table public.domain_lists enable row level security;

create table if not exists public.domain_recipients (
  id                uuid primary key default gen_random_uuid(),
  list_id           uuid not null references public.domain_lists(id) on delete cascade,
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- 1-based position in the sheet (data rows only). Defines send order and
  -- therefore which template each recipient gets.
  row_number        integer not null,
  email             text,
  normalized_email  text,
  name              text,
  username          text,
  category          text,
  profile_link      text,
  -- Every value a template can use, keyed by normalized token name. This is
  -- exactly the context the renderer sees, so preview == send.
  fields            jsonb not null default '{}'::jsonb,
  is_valid          boolean not null default false,
  errors            text[] not null default '{}',
  warnings          text[] not null default '{}',
  created_at        timestamptz not null default now(),
  unique (list_id, row_number)
);

create index if not exists domain_recipients_list_valid_idx
  on public.domain_recipients (list_id, is_valid, row_number);

alter table public.domain_recipients enable row level security;

-- ── 3. Campaigns ─────────────────────────────────────────────
create table if not exists public.domain_campaigns (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- Campaigns keep their own snapshot of every recipient (domain_sends.fields),
  -- so deleting the sheet afterwards never changes what goes out.
  list_id           uuid references public.domain_lists(id) on delete set null,
  name              text not null check (char_length(name) between 1 and 200),

  from_name         text not null,
  from_email        text not null,
  reply_to          text,

  status            text not null default 'scheduled'
                      check (status in ('scheduled', 'sending', 'paused', 'completed', 'failed', 'canceled')),
  scheduled_at      timestamptz not null,
  gap_seconds       integer not null check (gap_seconds between 1 and 86400),
  daily_limit       integer not null check (daily_limit between 1 and 1000000),
  -- 'block' = refused at create time if any recipient would miss a variable,
  -- 'skip'  = those recipients are left out,
  -- 'blank' = the variable renders empty.
  missing_policy    text not null default 'block' check (missing_policy in ('block', 'skip', 'blank')),

  template_count    integer not null check (template_count >= 1),
  total_recipients  integer not null default 0,
  sent_count        integer not null default 0,
  failed_count      integer not null default 0,
  skipped_count     integer not null default 0,
  canceled_count    integer not null default 0,

  -- Last account-level problem the sender hit (bad key, unverified domain…).
  last_error        text,
  started_at        timestamptz,
  completed_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists domain_campaigns_user_created_idx
  on public.domain_campaigns (user_id, created_at desc);
create index if not exists domain_campaigns_active_idx
  on public.domain_campaigns (status) where status in ('scheduled', 'sending');

drop trigger if exists domain_campaigns_updated_at on public.domain_campaigns;
create trigger domain_campaigns_updated_at
  before update on public.domain_campaigns
  for each row execute function public.update_updated_at_column();

alter table public.domain_campaigns enable row level security;

/* The campaign's templates, in rotation order, SNAPSHOTTED: editing or deleting
   a template later never changes a campaign that already exists. */
create table if not exists public.domain_campaign_templates (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references public.domain_campaigns(id) on delete cascade,
  position     integer not null check (position >= 0),
  template_id  uuid references public.domain_templates(id) on delete set null,
  name         text not null,
  subject      text not null,
  format       text not null check (format in ('text', 'html')),
  body         text not null,
  unique (campaign_id, position)
);

alter table public.domain_campaign_templates enable row level security;

-- ── 4. Outbox ────────────────────────────────────────────────
create table if not exists public.domain_sends (
  id                 uuid primary key default gen_random_uuid(),
  campaign_id        uuid not null references public.domain_campaigns(id) on delete cascade,
  user_id            uuid not null references auth.users(id) on delete cascade,
  recipient_id       uuid references public.domain_recipients(id) on delete set null,
  -- 0-based send order inside the campaign (tiebreak for equal times).
  seq                integer not null,
  row_number         integer,
  email              text not null,
  normalized_email   text not null,
  fields             jsonb not null default '{}'::jsonb,
  -- Index into domain_campaign_templates.position.
  template_position  integer not null check (template_position >= 0),

  scheduled_at       timestamptz not null,
  status             text not null default 'scheduled'
                       check (status in ('scheduled', 'sending', 'sent', 'failed', 'canceled', 'skipped')),
  attempts           integer not null default 0,
  locked_at          timestamptz,
  sent_at            timestamptz,
  resend_id          text,
  error              text,

  -- Filled in by the Resend webhook: what the receiving server did.
  delivery_status    text check (delivery_status in ('delivered', 'delayed', 'bounced', 'complained', 'failed')),
  delivery_detail    text,
  delivery_at        timestamptz,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (campaign_id, seq)
);

create index if not exists domain_sends_due_idx
  on public.domain_sends (scheduled_at, seq) where status = 'scheduled';
create index if not exists domain_sends_stale_idx
  on public.domain_sends (locked_at) where status = 'sending';
create index if not exists domain_sends_campaign_idx
  on public.domain_sends (campaign_id, seq);
create index if not exists domain_sends_campaign_status_idx
  on public.domain_sends (campaign_id, status);
create unique index if not exists domain_sends_resend_id_idx
  on public.domain_sends (resend_id) where resend_id is not null;

alter table public.domain_sends enable row level security;

-- ── 5. Suppressions + webhook events ─────────────────────────
create table if not exists public.domain_suppressions (
  user_id           uuid not null references auth.users(id) on delete cascade,
  normalized_email  text not null,
  reason            text not null check (reason in ('bounced', 'complained', 'manual')),
  detail            text,
  created_at        timestamptz not null default now(),
  primary key (user_id, normalized_email)
);

alter table public.domain_suppressions enable row level security;

create table if not exists public.domain_send_events (
  -- svix-id of the webhook delivery: a redelivered webhook is a no-op.
  id          text primary key,
  send_id     uuid references public.domain_sends(id) on delete set null,
  resend_id   text,
  type        text not null,
  payload     jsonb not null,
  created_at  timestamptz not null default now()
);

create index if not exists domain_send_events_send_idx
  on public.domain_send_events (send_id, created_at);

alter table public.domain_send_events enable row level security;

-- ── 6. Claim due sends (atomic, safe under concurrent ticks) ─
/* Hands the sender up to p_limit due rows and marks them 'sending'.

   - Stale locks (a tick died mid-send) go back to the queue. A retry of a send
     that did reach Resend is harmless: every request carries the send id as
     its Idempotency-Key, so Resend returns the original email instead of
     sending a second one.
   - Suppressed addresses are taken out of the queue here, BEFORE anything is
     handed over — this is the guarantee; filtering at schedule time is only an
     optimisation.
   - FOR UPDATE SKIP LOCKED: two overlapping ticks never get the same row. */
create or replace function public.claim_domain_sends(p_limit integer default 10)
returns setof public.domain_sends
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.domain_sends
     set status = 'scheduled', locked_at = null, updated_at = now()
   where status = 'sending'
     and locked_at < now() - interval '10 minutes';

  update public.domain_sends s
     set status = 'skipped', error = 'suppressed_' || x.reason, locked_at = null, updated_at = now()
    from public.domain_suppressions x
   where s.status = 'scheduled'
     and s.scheduled_at <= now()
     and x.user_id = s.user_id
     and x.normalized_email = s.normalized_email;

  return query
  with due as (
    select s.id
      from public.domain_sends s
      join public.domain_campaigns c on c.id = s.campaign_id
     where s.status = 'scheduled'
       and s.scheduled_at <= now()
       and c.status in ('scheduled', 'sending')
     order by s.scheduled_at, s.seq
     limit greatest(1, least(coalesce(p_limit, 10), 500))
     for update of s skip locked
  )
  update public.domain_sends s
     set status = 'sending', locked_at = now(), attempts = s.attempts + 1, updated_at = now()
    from due
   where s.id = due.id
  returning s.*;
end;
$$;

revoke all on function public.claim_domain_sends(integer) from public, anon, authenticated;

-- ── 7. Campaign roll-up ──────────────────────────────────────
/* Recomputes a campaign's counters from its outbox and moves its status:
   scheduled → sending on the first send, → completed when nothing is left. */
create or replace function public.refresh_domain_campaign(p_campaign_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sent      integer;
  v_failed    integer;
  v_skipped   integer;
  v_canceled  integer;
  v_pending   integer;
begin
  select count(*) filter (where status = 'sent'),
         count(*) filter (where status = 'failed'),
         count(*) filter (where status = 'skipped'),
         count(*) filter (where status = 'canceled'),
         count(*) filter (where status in ('scheduled', 'sending'))
    into v_sent, v_failed, v_skipped, v_canceled, v_pending
    from public.domain_sends
   where campaign_id = p_campaign_id;

  update public.domain_campaigns c
     set sent_count     = v_sent,
         failed_count   = v_failed,
         skipped_count  = v_skipped,
         canceled_count = v_canceled,
         status = case
                    when c.status in ('scheduled', 'sending') and v_pending = 0 then
                      case when v_sent = 0 and v_failed > 0 then 'failed' else 'completed' end
                    when c.status = 'scheduled' and (v_sent + v_failed) > 0 then 'sending'
                    else c.status
                  end,
         started_at   = coalesce(c.started_at, case when (v_sent + v_failed) > 0 then now() end),
         completed_at = case
                          when c.status in ('scheduled', 'sending') and v_pending = 0 then now()
                          else c.completed_at
                        end,
         updated_at = now()
   where c.id = p_campaign_id;
end;
$$;

revoke all on function public.refresh_domain_campaign(uuid) from public, anon, authenticated;

-- ── 8. Resume without a burst ────────────────────────────────
/* A campaign paused for a day would otherwise come back with a day's worth of
   sends already overdue, and they'd all go out at once. Resuming shifts every
   unsent row forward by the same amount so the earliest is due now: spacing
   between sends (and so the daily pacing) is preserved exactly. */
create or replace function public.shift_domain_sends(p_campaign_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_first   timestamptz;
  v_shifted integer := 0;
begin
  select min(scheduled_at) into v_first
    from public.domain_sends
   where campaign_id = p_campaign_id and status = 'scheduled';

  if v_first is null or v_first >= now() then
    return 0;
  end if;

  update public.domain_sends
     set scheduled_at = scheduled_at + (now() - v_first), updated_at = now()
   where campaign_id = p_campaign_id and status = 'scheduled';
  get diagnostics v_shifted = row_count;
  return v_shifted;
end;
$$;

revoke all on function public.shift_domain_sends(uuid) from public, anon, authenticated;
