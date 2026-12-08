-- ============================================================
-- Company → People search
--
--   1. companies — LinkedIn company search by keyword + location + size
--                  (+ industry). Real companies, not people.
--   2. select    — the user ticks the companies they want.
--   3. people    — live LinkedIn people search at exactly those companies
--                  (HR / recruiters / any titles), with an email search per
--                  profile. 20 companies per provider run, batch by batch.
--
-- Separate from the agency → HR pipeline (agency_pipelines), which finds
-- companies through their founders' rows. Steps 1 and 3 each run on their own
-- provider key pool, every key capped by budget (apify_key_spend below).
-- ============================================================

-- ── 0. Provider spend ledger ─────────────────────────────────
/* What each finished run cost, per key fingerprint (never the key). Keyed by
   run id so a run is never counted twice. Read before every run on a capped
   key, together with the provider's own usage figure. */
create table if not exists public.apify_key_spend (
  run_id        text primary key,
  fingerprint   text not null,
  actor_id      text,
  usd           numeric(10, 4) not null default 0,
  finished_at   timestamptz not null default now(),
  created_at    timestamptz not null default now()
);

create index if not exists apify_key_spend_fp_finished_idx
  on public.apify_key_spend (fingerprint, finished_at);

-- RLS on with no policies: only the service-role backend can read or write it.
alter table public.apify_key_spend enable row level security;

-- ── 1. Searches ──────────────────────────────────────────────
create table if not exists public.company_searches (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,

  -- Step 1 filters.
  keywords          text[] not null,
  -- LinkedIn location names ("Lahore", "United Kingdom").
  locations         text[] not null default '{}',
  -- LinkedIn company size ranges: 1-10, 11-50, 51-200, … 10001+.
  sizes             text[] not null default '{}',
  -- LinkedIn industry ids (backend/src/data/linkedinIndustries.json).
  industry_ids      text[] not null default '{}',
  company_count     integer not null check (company_count between 1 and 1000),

  -- Step 3 filters, from the most recent "find people" request.
  job_titles        text[] not null default '{}',
  hr_only           boolean not null default true,
  per_company       integer not null default 5 check (per_company between 1 and 50),

  -- companies → select → people → done (done can go back to people).
  stage             text not null default 'companies'
                      check (stage in ('companies', 'select', 'people', 'done')),
  status            text not null default 'running'
                      check (status in ('running', 'idle', 'failed')),

  key_fingerprint   text,
  provider_run_id   text,
  batch_total       integer not null default 0,
  batch_done        integer not null default 0,
  last_page         integer not null default 0,

  found_count       integer not null default 0,
  people_count      integer not null default 0,
  email_count       integer not null default 0,
  error             text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  finished_at       timestamptz
);

create index if not exists company_searches_user_created_idx
  on public.company_searches (user_id, created_at desc);

-- One provider run in flight per account for this flow.
create unique index if not exists company_searches_one_running_per_user
  on public.company_searches (user_id) where status = 'running';

drop trigger if exists company_searches_updated_at on public.company_searches;
create trigger company_searches_updated_at
  before update on public.company_searches
  for each row execute function public.update_updated_at_column();

alter table public.company_searches enable row level security;

drop policy if exists "Users can view own company searches" on public.company_searches;
create policy "Users can view own company searches" on public.company_searches
  for select using (user_id = auth.uid());

drop policy if exists "Users can delete own company searches" on public.company_searches;
create policy "Users can delete own company searches" on public.company_searches
  for delete using (user_id = auth.uid());

-- ── 2. Companies ─────────────────────────────────────────────
create table if not exists public.company_search_companies (
  id                uuid primary key default gen_random_uuid(),
  search_id         uuid not null references public.company_searches(id) on delete cascade,
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- LinkedIn company id, else slug. Dedupe key within a search.
  company_key       text not null,

  linkedin_id       text,
  linkedin_slug     text,
  linkedin_url      text,
  name              text,
  tagline           text,
  website           text,
  logo_url          text,
  employee_count    integer,
  size_range        text,
  industry          text,
  hq_city           text,
  hq_country        text,
  founded_year      integer,
  follower_count    integer,
  description       text,
  matched_keyword   text,

  -- idle (not chosen) | queued | searching | done
  people_status     text not null default 'idle'
                      check (people_status in ('idle', 'queued', 'searching', 'done')),
  batch_index       integer,
  people_count      integer not null default 0,
  email_count       integer not null default 0,

  created_at        timestamptz not null default now(),

  unique (search_id, company_key)
);

create index if not exists company_search_companies_search_idx
  on public.company_search_companies (search_id, created_at);
create index if not exists company_search_companies_batch_idx
  on public.company_search_companies (search_id, batch_index);

alter table public.company_search_companies enable row level security;

drop policy if exists "Users can view own searched companies" on public.company_search_companies;
create policy "Users can view own searched companies" on public.company_search_companies
  for select using (user_id = auth.uid());

-- ── 3. People ────────────────────────────────────────────────
create table if not exists public.company_search_people (
  id                    uuid primary key default gen_random_uuid(),
  search_id             uuid not null references public.company_searches(id) on delete cascade,
  user_id               uuid not null references auth.users(id) on delete cascade,
  -- Which chosen company they work at; null if it couldn't be matched back.
  company_id            uuid references public.company_search_companies(id) on delete set null,
  -- LinkedIn profile id (or 'u:<public identifier>'). Dedupe key in a search.
  source_id             text not null,

  first_name            text,
  last_name             text,
  full_name             text,
  headline              text,
  job_title             text,
  company_name          text,
  company_linkedin_url  text,
  linkedin_url          text,
  photo_url             text,
  location              text,
  city                  text,
  country               text,
  hiring                boolean not null default false,

  email                 text,
  -- 'valid' | 'catch_all' | 'unknown'
  email_status          text,

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  unique (search_id, source_id)
);

create index if not exists company_search_people_search_idx
  on public.company_search_people (search_id, created_at desc);
create index if not exists company_search_people_company_idx
  on public.company_search_people (company_id);

drop trigger if exists company_search_people_updated_at on public.company_search_people;
create trigger company_search_people_updated_at
  before update on public.company_search_people
  for each row execute function public.update_updated_at_column();

alter table public.company_search_people enable row level security;

drop policy if exists "Users can view own searched people" on public.company_search_people;
create policy "Users can view own searched people" on public.company_search_people
  for select using (user_id = auth.uid());
