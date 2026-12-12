-- ============================================================
-- Workbook tabs
--
-- An Excel file can hold several tabs ("All Creators", "With Email", …).
-- The uploader now asks which tab to import; each imported tab becomes its
-- own list. sheet_name records which tab it was, so a campaign's row range
-- ("rows 10–40") is always unambiguous: it belongs to that tab.
--
-- Nullable: CSV and single-tab uploads (and every existing list) leave it
-- null. The backend writes it only when set, and retries without it if this
-- migration hasn't run yet.
-- ============================================================

alter table public.recipient_lists
  add column if not exists sheet_name text;

alter table public.domain_lists
  add column if not exists sheet_name text;

-- Finding the other tabs uploaded from the same file (campaign tab switcher).
create index if not exists recipient_lists_user_file_idx
  on public.recipient_lists (user_id, source_filename);
create index if not exists domain_lists_user_file_idx
  on public.domain_lists (user_id, source_filename);
