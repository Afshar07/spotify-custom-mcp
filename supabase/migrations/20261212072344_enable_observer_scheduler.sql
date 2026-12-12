create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create or replace function listening_analytics.request_observer_sync()
returns bigint language plpgsql security invoker set search_path = '' as $$
declare endpoint text; token text;
begin
  select decrypted_secret into strict endpoint from vault.decrypted_secrets where name='observer_sync_url';
  select decrypted_secret into strict token from vault.decrypted_secrets where name='observer_sync_token';
  if endpoint !~ '^https://[a-z0-9]{20}[.]supabase[.]co/functions/v1/observer-sync$' or token !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Observer sync configuration';
  end if;
  return net.http_post(url := endpoint, headers := jsonb_build_object('Content-Type','application/json','x-observer-token',token), body := '{}'::jsonb, timeout_milliseconds := 90000);
end $$;
revoke all on function listening_analytics.request_observer_sync() from public,anon,authenticated,service_role;
