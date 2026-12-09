-- ============================================================
-- Gmail campaigns — send a range of sheet rows
--
-- Same idea as the domain sender (20240128000000_domain_row_ranges.sql):
-- upload a sheet once, then send "rows 10 to 40", later "41 to 90" …
--
--   recipients.sheet_row            row number in the original spreadsheet
--                                   (header usually row 1). A sheet row with
--                                   several addresses gives several recipients
--                                   that share one sheet_row. Lists built by
--                                   the finders (no file) use their position.
--   campaigns.row_from / row_to     the slice a campaign sends (null = all)
--   campaigns.skip_previously_sent  leave out rows already emailed / queued
--                                   by another campaign of the same list
--
-- Additive only: a campaign with no range behaves exactly as before.
-- ============================================================

alter table public.recipients
  add column if not exists sheet_row integer;

-- Lists uploaded before this column existed did not keep their spreadsheet
-- row numbers. Use the "#" the app has always shown for them, so a range
-- matches what the user sees on the list page. Re-upload a sheet to get its
-- exact spreadsheet row numbers.
update public.recipients
   set sheet_row = row_number
 where sheet_row is null;

-- Any writer that doesn't supply one (lists built from finder results) gets
-- its position, never NULL — so a range filter can never silently drop rows.
create or replace function public.recipients_default_sheet_row()
returns trigger
language plpgsql
as $$
begin
  if new.sheet_row is null then
    new.sheet_row := new.row_number;
  end if;
  return new;
end;
$$;

drop trigger if exists recipients_default_sheet_row on public.recipients;
create trigger recipients_default_sheet_row
  before insert on public.recipients
  for each row execute function public.recipients_default_sheet_row();

create index if not exists recipients_list_sheet_row_idx
  on public.recipients (list_id, sheet_row);

alter table public.campaigns
  add column if not exists row_from integer,
  add column if not exists row_to integer,
  add column if not exists skip_previously_sent boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'campaigns_row_range_check') then
    alter table public.campaigns
      add constraint campaigns_row_range_check
      check (
        (row_from is null or row_from >= 1)
        and (row_to is null or row_to >= 1)
        and (row_from is null or row_to is null or row_to >= row_from)
      );
  end if;
end $$;

-- "Which rows of this list were already emailed?"
create index if not exists campaign_sends_recipient_idx
  on public.campaign_sends (recipient_id) where recipient_id is not null;
create index if not exists campaigns_list_idx
  on public.campaigns (list_id);
