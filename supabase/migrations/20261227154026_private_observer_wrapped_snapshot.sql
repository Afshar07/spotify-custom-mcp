-- Private, precomputed Wrapped snapshots. The app sees only its own report,
-- and the same explicit insights reader grant remains required.
create table listening_analytics.wrapped_snapshot (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  generated_at timestamptz not null default now(),
  payload jsonb not null check (
    jsonb_typeof(payload) = 'object'
    and octet_length(payload::text) <= 512 * 1024
    and payload #>> '{integrity,datasetMode}' in ('real_local_disk', 'real_uploaded')
  )
);
alter table listening_analytics.wrapped_snapshot enable row level security;
revoke all on listening_analytics.wrapped_snapshot from public, anon, authenticated, service_role;
create function public.observer_wrapped()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare report jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from listening_analytics.insights_readers where user_id = auth.uid()
  ) then
    raise exception 'Wrapped access denied' using errcode = '42501';
  end if;
  select payload into report from listening_analytics.wrapped_snapshot where owner_id = auth.uid();
  return report;
end;
$$;
revoke all on function public.observer_wrapped() from public, anon, authenticated, service_role;
grant execute on function public.observer_wrapped() to authenticated;
comment on function public.observer_wrapped() is 'Read-only private Wrapped report; requires insights_readers membership and matching snapshot owner.';
