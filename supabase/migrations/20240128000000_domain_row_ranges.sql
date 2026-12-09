-- ============================================================
-- Domain sender — send a range of sheet rows
--
-- Upload a sheet once, then send it in slices: "rows 10 to 40" today,
-- "41 to 90" tomorrow. Row numbers are the SPREADSHEET row numbers the admin
-- sees in Excel / Google Sheets (header on row 1 → first contact is row 2).
--
--   domain_recipients.sheet_row     the row number in the original file
--   domain_campaigns.row_from/to    the slice a campaign was created from
--   domain_campaigns.skip_previously_sent
--                                   rows already emailed (or queued) by an
--                                   earlier campaign of the same sheet were
--                                   left out
--   domain_sends.row_number         now holds the spreadsheet row (sheet_row)
-- ============================================================

alter table public.domain_recipients
  add column if not exists sheet_row integer;

-- Sheets uploaded before this column existed: their data rows were stored as
-- 1, 2, 3 … in file order. Assume the usual layout (header on row 1, no blank
-- lines) so their numbering matches the spreadsheet. Re-upload a sheet with
-- blank lines or a header lower down if exact numbers matter for it.
update public.domain_recipients
   set sheet_row = row_number + 1
 where sheet_row is null;

create index if not exists domain_recipients_list_sheet_row_idx
  on public.domain_recipients (list_id, sheet_row);

alter table public.domain_campaigns
  add column if not exists row_from integer,
  add column if not exists row_to integer,
  add column if not exists skip_previously_sent boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'domain_campaigns_row_range_check') then
    alter table public.domain_campaigns
      add constraint domain_campaigns_row_range_check
      check (
        (row_from is null or row_from >= 1)
        and (row_to is null or row_to >= 1)
        and (row_from is null or row_to is null or row_to >= row_from)
      );
  end if;
end $$;

-- "Which rows of this sheet were already emailed?" — looked up per sheet when
-- planning a campaign and when browsing the sheet.
create index if not exists domain_sends_recipient_idx
  on public.domain_sends (recipient_id) where recipient_id is not null;
create index if not exists domain_campaigns_list_idx
  on public.domain_campaigns (list_id);
