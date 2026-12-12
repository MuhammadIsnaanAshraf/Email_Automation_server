-- ============================================================
-- One set of sheets and templates for BOTH senders
--
-- Before: the Domain Sender (Resend) had its own copies of everything —
-- domain_templates, domain_lists, domain_recipients — so a sheet uploaded for
-- Gmail couldn't be sent through the domain and vice-versa.
--
-- After: both senders read the shared tables
--   templates          (format rich | text | html)
--   recipient_lists    (uploaded sheets)
--   recipients         (one row per address, extra columns in extra_data)
-- The domain pipeline keeps only what is specific to SENDING through Resend:
--   domain_campaigns, domain_campaign_templates (ordered snapshot),
--   domain_sends (outbox, with its own per-row `fields` snapshot),
--   domain_suppressions, domain_send_events.
-- None of those changes shape here; only their foreign keys are re-pointed.
--
-- Existing domain data is carried over with the SAME ids, so every campaign,
-- outbox row and template snapshot still points at its sheet / row / template.
-- Every step is guarded, so this is safe on a database where the domain
-- tables never existed or were already removed. Re-running it is a no-op.
-- ============================================================

-- ── 1. Templates ─────────────────────────────────────────────
do $$
begin
  if to_regclass('public.domain_templates') is not null then
    insert into public.templates (id, user_id, name, subject, body, variables, format, created_at, updated_at)
    select t.id, t.user_id, t.name, t.subject, t.body, t.variables,
           case when t.format = 'html' then 'html' else 'text' end,
           t.created_at, t.updated_at
      from public.domain_templates t
    on conflict (id) do nothing;
  end if;
end $$;

-- ── 2. Sheets ────────────────────────────────────────────────
-- Variable name of a header, exactly as the old domain uploader derived it
-- (lower-case; spaces, dots and dashes → "_"; other symbols dropped).
create or replace function pg_temp.domain_token(h text)
returns text
language sql
immutable
as $$
  select regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(lower(btrim(coalesce(h, ''))), '[\s.-]+', '_', 'g'),
             '[^a-z0-9_]', '', 'g'),
           '_+', '_', 'g'),
         '^_|_$', '', 'g')
$$;

do $$
begin
  if to_regclass('public.domain_lists') is null then
    return;
  end if;

  -- The list itself. column_map keeps the shared keys (email / name); every
  -- other column is an ordinary extra column, as in a Gmail upload.
  insert into public.recipient_lists (
    id, user_id, name, status, source_filename, column_map, detected_headers,
    total_rows, valid_rows, invalid_rows, sheet_name, created_at, updated_at
  )
  select l.id, l.user_id, l.name, 'ready', l.source_filename,
         jsonb_build_object(
           'email', l.column_map ->> 'email',
           'name', l.column_map ->> 'name',
           'website', null, 'cc', null, 'bcc', null
         ),
         l.headers, l.total_rows, l.valid_rows, l.invalid_rows, l.sheet_name,
         l.created_at, l.updated_at
    from public.domain_lists l
  on conflict (id) do nothing;

  if to_regclass('public.domain_recipients') is null then
    return;
  end if;

  -- The rows. The old rows stored each value under its variable name
  -- (fields); shared rows store extra columns under the HEADER (extra_data),
  -- so map every header back to the variable it produced.
  with cols as (
    select l.id as list_id,
           c.idx,
           coalesce(nullif(btrim(c.header), ''), 'column_' || c.idx) as label,
           btrim(coalesce(c.header, '')) as header,
           l.column_map ->> 'email' as email_header,
           l.column_map ->> 'name' as name_header,
           case
             when coalesce(nullif(pg_temp.domain_token(c.header), ''), 'column_' || c.idx) ~ '^[0-9]'
               then 'col_' || coalesce(nullif(pg_temp.domain_token(c.header), ''), 'column_' || c.idx)
             else coalesce(nullif(pg_temp.domain_token(c.header), ''), 'column_' || c.idx)
           end as base
      from public.domain_lists l,
           unnest(l.headers) with ordinality as c(header, idx)
  ), tokens as (
    select list_id, idx, label, header, email_header, name_header,
           case when row_number() over (partition by list_id, base order by idx) = 1
                then base
                else base || '_' || row_number() over (partition by list_id, base order by idx)
           end as token
      from cols
  )
  insert into public.recipients (
    id, list_id, user_id, email, normalized_email, name, company,
    row_number, sheet_row, is_valid, errors, warnings, extra_data, created_at
  )
  select r.id, r.list_id, r.user_id,
         coalesce(r.email, ''),
         coalesce(r.normalized_email, lower(btrim(coalesce(r.email, '')))),
         r.name, null,
         r.row_number, r.sheet_row, r.is_valid, r.errors, r.warnings,
         coalesce((
           select jsonb_object_agg(t.label, r.fields ->> t.token)
             from tokens t
            where t.list_id = r.list_id
              and r.fields ? t.token
              and coalesce(r.fields ->> t.token, '') <> ''
              and t.header is distinct from t.email_header
              and t.header is distinct from t.name_header
         ), '{}'::jsonb),
         r.created_at
    from public.domain_recipients r
   where exists (select 1 from public.recipient_lists rl where rl.id = r.list_id)
  on conflict (id) do nothing;
end $$;

-- ── 3. Re-point the domain pipeline's foreign keys ───────────
-- Drop whatever FK points at the old tables (names found, not assumed).
do $$
declare
  c record;
begin
  for c in
    select con.conname, con.conrelid::regclass::text as tbl
      from pg_constraint con
     where con.contype = 'f'
       and con.confrelid in (
             coalesce(to_regclass('public.domain_lists'), 0::regclass),
             coalesce(to_regclass('public.domain_recipients'), 0::regclass),
             coalesce(to_regclass('public.domain_templates'), 0::regclass)
           )
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;

-- A reference whose target didn't come across can't be kept (the old FKs
-- were all "on delete set null", so null is the existing meaning of "gone").
do $$
begin
  if to_regclass('public.domain_campaigns') is not null then
    update public.domain_campaigns dc
       set list_id = null
     where dc.list_id is not null
       and not exists (select 1 from public.recipient_lists l where l.id = dc.list_id);

    if not exists (select 1 from pg_constraint where conname = 'domain_campaigns_list_id_fkey') then
      alter table public.domain_campaigns
        add constraint domain_campaigns_list_id_fkey
        foreign key (list_id) references public.recipient_lists(id) on delete set null;
    end if;
  end if;

  if to_regclass('public.domain_sends') is not null then
    update public.domain_sends s
       set recipient_id = null
     where s.recipient_id is not null
       and not exists (select 1 from public.recipients r where r.id = s.recipient_id);

    if not exists (select 1 from pg_constraint where conname = 'domain_sends_recipient_id_fkey') then
      alter table public.domain_sends
        add constraint domain_sends_recipient_id_fkey
        foreign key (recipient_id) references public.recipients(id) on delete set null;
    end if;
  end if;

  if to_regclass('public.domain_campaign_templates') is not null then
    update public.domain_campaign_templates ct
       set template_id = null
     where ct.template_id is not null
       and not exists (select 1 from public.templates t where t.id = ct.template_id);

    if not exists (select 1 from pg_constraint where conname = 'domain_campaign_templates_template_id_fkey') then
      alter table public.domain_campaign_templates
        add constraint domain_campaign_templates_template_id_fkey
        foreign key (template_id) references public.templates(id) on delete set null;
    end if;
  end if;
end $$;

-- "Was this row already emailed by the domain sender?" — looked up per sheet
-- row when viewing a sheet and when planning a campaign.
do $$
begin
  if to_regclass('public.domain_sends') is not null then
    create index if not exists domain_sends_recipient_idx
      on public.domain_sends (recipient_id) where recipient_id is not null;
  end if;
  if to_regclass('public.domain_campaigns') is not null then
    create index if not exists domain_campaigns_user_list_idx
      on public.domain_campaigns (user_id, list_id);
  end if;
end $$;

-- ── 4. Remove the duplicates ─────────────────────────────────
-- Nothing references them any more (step 3). No CASCADE on purpose: if
-- something unexpected still depends on them, this fails loudly instead of
-- silently dropping it.
drop table if exists public.domain_recipients;
drop table if exists public.domain_lists;
drop table if exists public.domain_templates;
