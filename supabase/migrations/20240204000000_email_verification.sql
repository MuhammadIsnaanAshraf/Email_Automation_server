-- Mailbox verification (Apify email verifier) before a campaign is booked.
--
-- The admin picks a sheet + row range in a campaign form (Gmail or domain)
-- and asks for the addresses in that range to be checked. Results are cached
-- per user and per address, so an address is paid for once and the same
-- result serves every sheet and both senders.
--
-- A campaign leaves out rows whose address the verifier marked `invalid`,
-- unless the admin ticked them back in.
--
-- Nothing here changes an existing flow: a campaign that never verified
-- anything has no cache rows to consult, and the Gmail columns are written
-- only when a campaign actually uses the filter.

-- ── Cache: one row per (user, address) ─────────────────────────────────────
create table if not exists public.email_verifications (
  user_id          uuid not null references auth.users(id) on delete cascade,
  email            text not null,               -- lower-cased, trimmed
  status           text not null,               -- verifier status: invalid | valid | risky | unknown | …
  score            integer,
  reason           text,
  is_disposable    boolean,
  is_role_based    boolean,
  is_catch_all     boolean,
  is_free_provider boolean,
  risk_type        text,
  verified_at      timestamptz,                 -- the verifier's own timestamp
  checked_at       timestamptz not null default now(),
  primary key (user_id, email)
);

create index if not exists email_verifications_user_status_idx
  on public.email_verifications (user_id, status);

alter table public.email_verifications enable row level security;

drop policy if exists "email_verifications_select_own" on public.email_verifications;
create policy "email_verifications_select_own"
  on public.email_verifications for select
  using (auth.uid() = user_id);

-- ── Jobs: one verification run over a sheet's row range ────────────────────
create table if not exists public.email_verify_jobs (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  list_id       uuid references public.recipient_lists(id) on delete set null,
  row_from      integer,
  row_to        integer,
  status        text not null default 'running'
                check (status in ('running', 'completed', 'failed')),
  emails        jsonb not null default '[]'::jsonb,  -- addresses to check, in order
  total         integer not null default 0,
  checked       integer not null default 0,
  invalid_count integer not null default 0,
  cursor        integer not null default 0,           -- index of the batch in flight
  run_fingerprint text,                               -- key fingerprint, never the token
  run_id        text,
  error         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  finished_at   timestamptz
);

create index if not exists email_verify_jobs_user_idx
  on public.email_verify_jobs (user_id, created_at desc);

-- One running job per user: the backend runs them one at a time.
create unique index if not exists email_verify_jobs_one_running
  on public.email_verify_jobs (user_id) where status = 'running';

alter table public.email_verify_jobs enable row level security;

drop policy if exists "email_verify_jobs_select_own" on public.email_verify_jobs;
create policy "email_verify_jobs_select_own"
  on public.email_verify_jobs for select
  using (auth.uid() = user_id);

-- ── The sheet's own flag (shown on the sheet, kept in step by the job) ─────
alter table public.recipients
  add column if not exists apify_invalid boolean,
  add column if not exists apify_status  text,
  add column if not exists apify_reason  text;

-- ── Gmail campaigns: the filter is stored so a reschedule keeps it ─────────
alter table public.campaigns
  add column if not exists verify_filter boolean not null default false,
  add column if not exists include_flagged_ids uuid[];
