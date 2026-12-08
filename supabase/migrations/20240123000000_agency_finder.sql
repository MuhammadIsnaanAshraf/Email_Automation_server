-- ============================================================
-- Agency finder: decision makers and HR at web / app / AI / software
-- development agencies in a chosen location, each with an email.
--
-- Not to be confused with agency ACCOUNTS (public.agencies, agency_members):
-- those are our customers. These are prospects the user wants to sell to.
--
-- A search runs one provider pass per role group (founders & C-suite,
-- directors & heads, HR) because the provider ANDs seniority with function —
-- asking for "C-suite OR HR" in one pass is not possible. Passes run in order
-- on the shared provider key pool (lead_source_keys).
-- ============================================================

-- ── 1. Searches ──────────────────────────────────────────────
create table if not exists public.agency_lead_searches (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- web | app | ai | software
  services          text[] not null,
  -- Extra company keywords typed by the user (e.g. "shopify", "flutter").
  keywords          text[] not null default '{}',
  -- Provider location values ("pakistan", "punjab, pakistan", "united states").
  locations         text[] not null,
  cities            text[] not null default '{}',
  -- leadership | management | hr
  roles             text[] not null,
  -- Company headcount bands ("1-10", "11-20", …). Empty = any size.
  sizes             text[] not null default '{}',
  verified_only     boolean not null default true,
  requested_count   integer not null check (requested_count between 1 and 5000),
  status            text not null default 'running'
                      check (status in ('running', 'succeeded', 'failed')),
  -- Index into `roles` of the pass in flight.
  role_index        integer not null default 0,
  -- Run in flight for the current pass, so a backend restart resumes it.
  key_fingerprint   text,
  provider_run_id   text,
  result_count      integer not null default 0,
  new_count         integer not null default 0,
  company_count     integer not null default 0,
  -- User-facing message only. Provider details are logged server-side.
  error             text,
  created_at        timestamptz not null default now(),
  finished_at       timestamptz
);

create index if not exists agency_lead_searches_user_created_idx
  on public.agency_lead_searches (user_id, created_at desc);

-- One search in flight per account: each spends provider credit.
create unique index if not exists agency_lead_searches_one_running_per_user
  on public.agency_lead_searches (user_id) where status = 'running';

alter table public.agency_lead_searches enable row level security;

drop policy if exists "Users can view own agency lead searches" on public.agency_lead_searches;
create policy "Users can view own agency lead searches" on public.agency_lead_searches
  for select using (user_id = auth.uid());

-- ── 2. Contacts ──────────────────────────────────────────────
/* One person at one prospect company. Only contacts with an email are stored —
   the point of this table is outreach. A person found again by a later search
   is refreshed and re-pointed at that search rather than duplicated. */
create table if not exists public.agency_leads (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users(id) on delete cascade,
  search_id             uuid references public.agency_lead_searches(id) on delete set null,
  -- 'li:<linkedin url>' or 'm:<email>'. Dedupe key.
  source_id             text not null,
  -- Which pass found them: leadership | management | hr
  role_group            text,

  first_name            text,
  last_name             text,
  full_name             text,
  job_title             text,
  seniority             text,
  department            text,
  email                 text not null,
  -- 'work' (company mailbox) | 'personal'
  email_kind            text not null default 'work',
  phone                 text,
  linkedin_url          text,
  city                  text,
  state                 text,
  country               text,

  company_name          text,
  company_domain        text,
  company_website       text,
  company_linkedin_url  text,
  company_size          text,
  company_industry      text,
  company_description   text,
  company_phone         text,
  company_city          text,
  company_country       text,
  company_founded_year  integer,
  company_keywords      text[],

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  unique (user_id, source_id)
);

create index if not exists agency_leads_user_created_idx on public.agency_leads (user_id, created_at desc);
create index if not exists agency_leads_user_search_idx  on public.agency_leads (user_id, search_id);
create index if not exists agency_leads_search_role_idx  on public.agency_leads (search_id, role_group);

drop trigger if exists agency_leads_updated_at on public.agency_leads;
create trigger agency_leads_updated_at
  before update on public.agency_leads
  for each row execute function public.update_updated_at_column();

alter table public.agency_leads enable row level security;

drop policy if exists "Users can view own agency leads" on public.agency_leads;
create policy "Users can view own agency leads" on public.agency_leads
  for select using (user_id = auth.uid());

drop policy if exists "Users can delete own agency leads" on public.agency_leads;
create policy "Users can delete own agency leads" on public.agency_leads
  for delete using (user_id = auth.uid());
