-- ============================================================
-- Domain sender — hardening (from the send-system audit)
--
-- 1. claim_domain_sends():
--    a. Rows of a CANCELED campaign that drifted back to 'scheduled' (an
--       in-flight send released after the cancel, or a stale lock recovered)
--       are now canceled here, instead of sitting in the queue forever and
--       keeping the campaign's counters wrong.
--    b. Every campaign whose rows were changed by a sweep (suppressed /
--       canceled) is rolled up immediately. Before, a campaign whose last
--       remaining rows were all suppressed was never refreshed — the tick
--       only refreshes campaigns it actually sent for — so it stayed
--       "sending" forever.
-- 2. defer_domain_sends(): used by domain-send-tick to enforce the campaign's
--    daily limit at send time. Moves every unsent row of a campaign so the
--    earliest is due at p_until, keeping the spacing between them.
-- ============================================================

create or replace function public.claim_domain_sends(p_limit integer default 10)
returns setof public.domain_sends
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cid uuid;
begin
  -- Stale locks (a tick died mid-send) go back to the queue. Retrying is safe:
  -- each request carries the send id as Resend's Idempotency-Key.
  update public.domain_sends
     set status = 'scheduled', locked_at = null, updated_at = now()
   where status = 'sending'
     and locked_at < now() - interval '10 minutes';

  for v_cid in
    with swept as (
      -- Canceled campaigns never send again.
      update public.domain_sends s
         set status = 'canceled', locked_at = null, updated_at = now()
        from public.domain_campaigns c
       where c.id = s.campaign_id
         and c.status = 'canceled'
         and s.status = 'scheduled'
      returning s.campaign_id
    ), suppressed as (
      -- Suppressed addresses are removed BEFORE anything is handed over: this
      -- is the guarantee; filtering at create time is only an optimisation.
      update public.domain_sends s
         set status = 'skipped', error = 'suppressed_' || x.reason, locked_at = null, updated_at = now()
        from public.domain_suppressions x
       where s.status = 'scheduled'
         and s.scheduled_at <= now()
         and x.user_id = s.user_id
         and x.normalized_email = s.normalized_email
      returning s.campaign_id
    )
    select campaign_id from swept
    union
    select campaign_id from suppressed
  loop
    perform public.refresh_domain_campaign(v_cid);
  end loop;

  return query
  with due as (
    select s.id
      from public.domain_sends s
      join public.domain_campaigns c on c.id = s.campaign_id
     where s.status = 'scheduled'
       and s.scheduled_at <= now()
       and c.status in ('scheduled', 'sending')
     order by s.scheduled_at, s.seq
     limit greatest(1, least(coalesce(p_limit, 10), 500))
     for update of s skip locked
  )
  update public.domain_sends s
     set status = 'sending', locked_at = now(), attempts = s.attempts + 1, updated_at = now()
    from due
   where s.id = due.id
  returning s.*;
end;
$$;

revoke all on function public.claim_domain_sends(integer) from public, anon, authenticated;

create or replace function public.defer_domain_sends(p_campaign_id uuid, p_until timestamptz)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_first   timestamptz;
  v_shifted integer := 0;
begin
  select min(scheduled_at) into v_first
    from public.domain_sends
   where campaign_id = p_campaign_id and status = 'scheduled';

  if v_first is null or v_first >= p_until then
    return 0;
  end if;

  update public.domain_sends
     set scheduled_at = scheduled_at + (p_until - v_first), updated_at = now()
   where campaign_id = p_campaign_id and status = 'scheduled';
  get diagnostics v_shifted = row_count;
  return v_shifted;
end;
$$;

revoke all on function public.defer_domain_sends(uuid, timestamptz) from public, anon, authenticated;
