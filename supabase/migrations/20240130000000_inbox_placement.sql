-- ============================================================
-- Inbox placement tests (Gmail tabs: Primary / Promotions / Social /
-- Updates / Forums / Spam)
--
-- A sender can never see which tab a real recipient's copy landed in: no
-- header, API or webhook (Gmail's or Resend's) exposes it. The only reliable
-- way to measure it is seed testing — send the exact template to Gmail
-- inboxes you own and read the labels Gmail put on each copy
-- (CATEGORY_PERSONAL = Primary, CATEGORY_PROMOTIONS = Promotions, SPAM, …).
--
--   placement_seeds    Gmail inboxes the user connected read-only to act as
--                      test recipients (refresh token encrypted, AES-256-GCM)
--   placement_tests    one test run: a channel (gmail | domain), a template
--                      snapshot, a sender
--   placement_results  one row per (template × seed): sent → found in <tab>
--
-- Completely separate from campaigns: nothing here touches campaign_sends,
-- domain_sends, suppressions or engagement counters.
--
-- RLS is ON with NO policies: only the service-role backend reads or writes.
-- ============================================================

-- ── 1. Seed inboxes ──────────────────────────────────────────
create table if not exists public.placement_seeds (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  email          text not null,
  name           text,
  refresh_token  text not null,              -- encrypted (lib/crypto.js)
  access_token   text,                       -- encrypted, short-lived
  token_expiry   timestamptz,
  status         text not null default 'active'
                 check (status in ('active', 'revoked', 'error')),
  last_error     text,
  last_checked_at timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, email)
);

-- ── 2. Test runs ─────────────────────────────────────────────
create table if not exists public.placement_tests (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  channel        text not null check (channel in ('gmail', 'domain')),
  name           text not null check (char_length(name) between 1 and 200),
  status         text not null default 'sending'
                 check (status in ('sending', 'checking', 'completed', 'failed')),
  from_email     text,
  from_name      text,
  reply_to       text,
  -- Ordered snapshot: [{position, template_id, name, subject, body, format}]
  templates      jsonb not null default '[]'::jsonb,
  template_count integer not null default 0,
  seed_count     integer not null default 0,
  total          integer not null default 0,
  last_error     text,
  sent_at        timestamptz,
  last_checked_at timestamptz,
  completed_at   timestamptz,
  created_at     timestamptz not null default now()
);

create index if not exists placement_tests_user_idx
  on public.placement_tests (user_id, created_at desc);
create index if not exists placement_tests_open_idx
  on public.placement_tests (status) where status in ('sending', 'checking');

-- ── 3. Per (template × seed) result ──────────────────────────
create table if not exists public.placement_results (
  id                uuid primary key default gen_random_uuid(),
  test_id           uuid not null references public.placement_tests(id) on delete cascade,
  user_id           uuid not null references auth.users(id) on delete cascade,
  seed_id           uuid references public.placement_seeds(id) on delete set null,
  seed_email        text not null,
  template_position integer not null,
  template_id       uuid,
  template_name     text,
  subject           text,
  status            text not null default 'queued'
                    check (status in ('queued', 'sending', 'sent', 'found', 'not_found', 'failed')),
  -- primary | promotions | social | updates | forums | spam | other
  placement         text,
  labels            text[],
  provider_id       text,          -- Gmail message id / Resend email id
  message_id        text,          -- RFC 822 Message-ID, when known
  error             text,
  sent_at           timestamptz,
  found_at          timestamptz,
  created_at        timestamptz not null default now()
);

create index if not exists placement_results_test_idx
  on public.placement_results (test_id, template_position);
create index if not exists placement_results_template_idx
  on public.placement_results (user_id, template_id) where status = 'found';

-- ── 4. RLS: service role only ────────────────────────────────
alter table public.placement_seeds   enable row level security;
alter table public.placement_tests   enable row level security;
alter table public.placement_results enable row level security;
