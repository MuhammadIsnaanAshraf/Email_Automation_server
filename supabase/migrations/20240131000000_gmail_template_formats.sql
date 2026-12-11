-- ============================================================
-- Gmail templates: choose how the email is sent
--
--   rich  (default) the rich editor's HTML, sent as a single text/html part —
--         exactly what every existing template/campaign does today
--   text  plain text, sent as text/plain (what typing in Gmail's
--         "plain text mode" produces). No tracking pixel / link rewriting.
--   html  hand-written HTML, sent as multipart/alternative with an
--         automatically generated plain-text part
--
-- campaigns.format is the snapshot taken from the template at create time,
-- like subject/body. Default 'rich' keeps every existing row unchanged.
-- ============================================================

alter table public.templates
  add column if not exists format text not null default 'rich';
alter table public.campaigns
  add column if not exists format text not null default 'rich';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'templates_format_check') then
    alter table public.templates
      add constraint templates_format_check check (format in ('rich', 'text', 'html'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'campaigns_format_check') then
    alter table public.campaigns
      add constraint campaigns_format_check check (format in ('rich', 'text', 'html'));
  end if;
end $$;
