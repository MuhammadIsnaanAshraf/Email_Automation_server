-- ============================================================
-- Recruiter finder: live LinkedIn people search by job title
-- ("Technical Recruiter", "Talent Acquisition", "HR Manager"…) + location /
-- industry / company size, with an email search per profile. For job seekers
-- emailing their resume to the people who hire.
--
-- Runs on the shared provider key pool (lead_source_keys), like the other
-- finders. Each search is one provider run; `last_page` lets a run that a
-- key handover interrupted carry on from the next search page instead of
-- paying for the same people twice.
-- ============================================================

-- ── 1. Searches ──────────────────────────────────────────────
create table if not exists public.recruiter_searches (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  job_titles        text[] not null,
  -- Free-text keyword query on top of the titles (e.g. "software", "fintech").
  query             text,
  -- LinkedIn location names ("Lahore", "United Kingdom", "Berlin").
  locations         text[] not null default '{}',
  -- LinkedIn industry ids (see backend/src/data/linkedinIndustries.json).
  industry_ids      text[] not null default '{}',
  -- LinkedIn company headcount codes A–I. Empty = any size.
  headcounts        text[] not null default '{}',
  -- LinkedIn company page URLs to limit the search to.
  companies         text[] not null default '{}',
  hr_only           boolean not null default false,
  requested_count   integer not null check (requested_count between 1 and 2500),
  status            text not null default 'running'
                      check (status in ('running', 'succeeded', 'failed')),
  -- Run in flight, so a backend restart resumes it.
  key_fingerprint   text,
  provider_run_id   text,
  -- Last LinkedIn search page stored; a retry starts after it.
  last_page         integer not null default 0,
  result_count      integer not null default 0,
  email_count       integer not null default 0,
  new_count         integer not null default 0,
  -- User-facing message only. Provider details are logged server-side.
  error             text,
  created_at        timestamptz not null default now(),
  finished_at       timestamptz
);

create index if not exists recruiter_searches_user_created_idx
  on public.recruiter_searches (user_id, created_at desc);

-- One search in flight per account: each spends provider credit.
create unique index if not exists recruiter_searches_one_running_per_user
  on public.recruiter_searches (user_id) where status = 'running';

alter table public.recruiter_searches enable row level security;

drop policy if exists "Users can view own recruiter searches" on public.recruiter_searches;
create policy "Users can view own recruiter searches" on public.recruiter_searches
  for select using (user_id = auth.uid());

-- ── 2. People ────────────────────────────────────────────────
/* Profiles are kept even when no email was found — the LinkedIn link is still
   worth having — but the UI defaults to people with an email. */
create table if not exists public.recruiters (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users(id) on delete cascade,
  search_id             uuid references public.recruiter_searches(id) on delete set null,
  -- LinkedIn profile id (or 'u:<public identifier>'). Dedupe key.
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
  -- Their profile says they are hiring.
  hiring                boolean not null default false,

  email                 text,
  -- 'valid' (SMTP-confirmed) | 'catch_all' (domain accepts anything; may
  -- bounce) | 'unknown'
  email_status          text,

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  unique (user_id, source_id)
);

create index if not exists recruiters_user_created_idx on public.recruiters (user_id, created_at desc);
create index if not exists recruiters_user_search_idx  on public.recruiters (user_id, search_id);

drop trigger if exists recruiters_updated_at on public.recruiters;
create trigger recruiters_updated_at
  before update on public.recruiters
  for each row execute function public.update_updated_at_column();

alter table public.recruiters enable row level security;

drop policy if exists "Users can view own recruiters" on public.recruiters;
create policy "Users can view own recruiters" on public.recruiters
  for select using (user_id = auth.uid());

drop policy if exists "Users can delete own recruiters" on public.recruiters;
create policy "Users can delete own recruiters" on public.recruiters
  for delete using (user_id = auth.uid());
