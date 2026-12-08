-- ============================================================
-- Agency → HR pipeline: the agency finder and the recruiter finder joined
-- into one flow.
--
--   1. companies — find web / app / AI / software agencies (B2B database,
--                  cheap). Each distinct company with a LinkedIn page
--                  becomes a row in agency_pipeline_companies.
--   2. select    — the user ticks the agencies they want.
--   3. people    — live LinkedIn people search restricted to those companies
--                  (HR / recruiters by default), with an email search per
--                  profile. Companies go 20 per provider run (the provider's
--                  company-filter limit), one batch after another.
--
-- Steps 2–3 can be repeated on the same pipeline for more agencies.
-- Both steps use the shared provider key pool (lead_source_keys).
-- ============================================================

-- ── 1. Pipelines ─────────────────────────────────────────────
create table if not exists public.agency_pipelines (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,

  -- Step 1 filters (same vocabulary as agency_lead_searches).
  services          text[] not null,
  keywords          text[] not null default '{}',
  locations         text[] not null,
  cities            text[] not null default '{}',
  sizes             text[] not null default '{}',
  agency_count      integer not null check (agency_count between 1 and 2000),

  -- Step 3 filters, from the most recent "find people" request.
  job_titles        text[] not null default '{}',
  hr_only           boolean not null default true,
  per_company       integer not null default 5 check (per_company between 1 and 50),

  -- companies → select → people → done (done can go back to people).
  stage             text not null default 'companies'
                      check (stage in ('companies', 'select', 'people', 'done')),
  -- running while a provider run is in flight; idle while waiting on the user.
  status            text not null default 'running'
                      check (status in ('running', 'idle', 'failed')),

  -- Run in flight, so a backend restart resumes it.
  key_fingerprint   text,
  provider_run_id   text,
  -- People batches: batch_done of batch_total finished. last_page is the last
  -- LinkedIn search page stored for the current batch (key-handover resume).
  batch_total       integer not null default 0,
  batch_done        integer not null default 0,
  last_page         integer not null default 0,

  company_count     integer not null default 0,
  people_count      integer not null default 0,
  email_count       integer not null default 0,
  -- User-facing message only. Provider details are logged server-side.
  error             text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  finished_at       timestamptz
);

create index if not exists agency_pipelines_user_created_idx
  on public.agency_pipelines (user_id, created_at desc);

-- One provider run in flight per account.
create unique index if not exists agency_pipelines_one_running_per_user
  on public.agency_pipelines (user_id) where status = 'running';

drop trigger if exists agency_pipelines_updated_at on public.agency_pipelines;
create trigger agency_pipelines_updated_at
  before update on public.agency_pipelines
  for each row execute function public.update_updated_at_column();

alter table public.agency_pipelines enable row level security;

drop policy if exists "Users can view own agency pipelines" on public.agency_pipelines;
create policy "Users can view own agency pipelines" on public.agency_pipelines
  for select using (user_id = auth.uid());

drop policy if exists "Users can delete own agency pipelines" on public.agency_pipelines;
create policy "Users can delete own agency pipelines" on public.agency_pipelines
  for delete using (user_id = auth.uid());

-- ── 2. Companies found in step 1 ─────────────────────────────
create table if not exists public.agency_pipeline_companies (
  id                uuid primary key default gen_random_uuid(),
  pipeline_id       uuid not null references public.agency_pipelines(id) on delete cascade,
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- LinkedIn slug, else domain, else lower(name). Dedupe key in a pipeline.
  company_key       text not null,

  name              text,
  domain            text,
  website           text,
  -- Normalised to https://www.linkedin.com/company/<slug>/ ; null = cannot be
  -- searched for people.
  linkedin_url      text,
  linkedin_slug     text,
  size              text,
  industry          text,
  city              text,
  country           text,
  description       text,

  -- idle (not chosen) | queued | searching | done
  people_status     text not null default 'idle'
                      check (people_status in ('idle', 'queued', 'searching', 'done')),
  batch_index       integer,
  people_count      integer not null default 0,
  email_count       integer not null default 0,

  created_at        timestamptz not null default now(),

  unique (pipeline_id, company_key)
);

create index if not exists agency_pipeline_companies_pipeline_idx
  on public.agency_pipeline_companies (pipeline_id, created_at);
create index if not exists agency_pipeline_companies_batch_idx
  on public.agency_pipeline_companies (pipeline_id, batch_index);

alter table public.agency_pipeline_companies enable row level security;

drop policy if exists "Users can view own pipeline companies" on public.agency_pipeline_companies;
create policy "Users can view own pipeline companies" on public.agency_pipeline_companies
  for select using (user_id = auth.uid());

-- ── 3. People found in step 3 ────────────────────────────────
create table if not exists public.agency_pipeline_people (
  id                    uuid primary key default gen_random_uuid(),
  pipeline_id           uuid not null references public.agency_pipelines(id) on delete cascade,
  user_id               uuid not null references auth.users(id) on delete cascade,
  -- Which selected agency they work at; null when the profile's current
  -- company could not be matched back to one.
  company_id            uuid references public.agency_pipeline_companies(id) on delete set null,
  -- LinkedIn profile id (or 'u:<public identifier>'). Dedupe key in a pipeline.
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
  -- 'valid' | 'catch_all' | 'unknown' (see public.recruiters)
  email_status          text,

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  unique (pipeline_id, source_id)
);

create index if not exists agency_pipeline_people_pipeline_idx
  on public.agency_pipeline_people (pipeline_id, created_at desc);
create index if not exists agency_pipeline_people_company_idx
  on public.agency_pipeline_people (company_id);

drop trigger if exists agency_pipeline_people_updated_at on public.agency_pipeline_people;
create trigger agency_pipeline_people_updated_at
  before update on public.agency_pipeline_people
  for each row execute function public.update_updated_at_column();

alter table public.agency_pipeline_people enable row level security;

drop policy if exists "Users can view own pipeline people" on public.agency_pipeline_people;
create policy "Users can view own pipeline people" on public.agency_pipeline_people
  for select using (user_id = auth.uid());
