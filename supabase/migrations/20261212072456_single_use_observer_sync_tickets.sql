create table listening_analytics.observer_sync_tickets (
  digest text primary key,
  expires_at timestamptz not null
);
alter table listening_analytics.observer_sync_tickets enable row level security;
revoke all on listening_analytics.observer_sync_tickets from public,anon,authenticated,service_role;

create or replace function listening_analytics.request_observer_sync()
returns bigint language plpgsql security invoker set search_path = '' as $$
declare endpoint text; token text := encode(extensions.gen_random_bytes(32),'hex');
begin
  select decrypted_secret into strict endpoint from vault.decrypted_secrets where name='observer_sync_url';
  if endpoint !~ '^https://[a-z0-9]{20}[.]supabase[.]co/functions/v1/observer-sync$' then
    raise exception 'Invalid Observer sync configuration';
  end if;
  delete from listening_analytics.observer_sync_tickets where expires_at <= clock_timestamp();
  insert into listening_analytics.observer_sync_tickets values
    (encode(extensions.digest(token,'sha256'),'hex'),clock_timestamp()+interval '60 seconds');
  return net.http_post(url := endpoint, headers := jsonb_build_object('Content-Type','application/json','x-observer-token',token), body := '{}'::jsonb, timeout_milliseconds := 90000);
end $$;
revoke all on function listening_analytics.request_observer_sync() from public,anon,authenticated,service_role;
