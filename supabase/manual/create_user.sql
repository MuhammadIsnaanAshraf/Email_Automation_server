-- ============================================================
-- Create an email + password login by hand (Supabase SQL Editor).
--
-- NOT a migration: run it manually, once per user. Edit the three values in
-- the DECLARE block, then run the whole thing.
--
-- Sign-up is disabled in the app, so this (or Dashboard → Authentication →
-- Users → "Add user", with "Auto Confirm User" ticked) is how accounts are made.
--
-- The existing auth.users triggers still fire: role 'user', status 'active',
-- profile + user_settings rows are created exactly as for any other signup.
-- ============================================================

do $$
declare
  v_email      text := lower(trim('someone@example.com'));  -- ← login email
  v_password   text := 'ChangeMe123!';                       -- ← password (8–72 chars)
  v_full_name  text := 'Someone';                            -- ← display name
  v_user_id    uuid := gen_random_uuid();
begin
  if exists (select 1 from auth.users where email = v_email) then
    raise exception 'A user with email % already exists', v_email;
  end if;

  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at,
    -- GoTrue fails to sign in if these are NULL, so set them to ''.
    confirmation_token, recovery_token, email_change, email_change_token_new
  ) values (
    '00000000-0000-0000-0000-000000000000', v_user_id, 'authenticated', 'authenticated',
    v_email, extensions.crypt(v_password, extensions.gen_salt('bf')),
    now(),                                                   -- already confirmed
    jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
    jsonb_build_object('full_name', v_full_name),
    now(), now(),
    '', '', '', ''
  );

  insert into auth.identities (
    id, user_id, provider_id, provider, identity_data,
    last_sign_in_at, created_at, updated_at
  ) values (
    gen_random_uuid(), v_user_id, v_user_id::text, 'email',
    jsonb_build_object('sub', v_user_id::text, 'email', v_email, 'email_verified', true),
    now(), now(), now()
  );

  -- ── Optional: make this login an AGENCY (manages several Gmail accounts) ──
  -- Uncomment both statements. 'active' skips the admin approval step.
  --
  -- update auth.users
  --    set raw_app_meta_data = raw_app_meta_data || '{"account_type":"agency"}'::jsonb
  --  where id = v_user_id;
  --
  -- insert into public.agencies (user_id, name, status, max_sub_accounts, reviewed_at)
  -- values (v_user_id, v_full_name, 'active', 5, now());

  raise notice 'Created user % (%)', v_email, v_user_id;
end $$;


-- ── Change an existing user's password ──────────────────────
-- update auth.users
--    set encrypted_password = extensions.crypt('NewPassword123!', extensions.gen_salt('bf')),
--        updated_at = now()
--  where email = 'someone@example.com';

-- ── Delete a user (cascades to their app data) ──────────────
-- delete from auth.users where email = 'someone@example.com';
