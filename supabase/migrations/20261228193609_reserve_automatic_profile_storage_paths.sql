-- Reserve automatic profile publication paths for the server-side publisher.
-- Existing owner SELECT and other authenticated uploads remain unchanged.
create policy recommendation_auto_server_only on storage.objects
  as restrictive for insert to authenticated
  with check (
    bucket_id <> 'streaming-history'
    or name !~ '^[^/]+/engine-profile-v3-(current[.]json|auto-[a-f0-9]{64}[.]json)$'
  );
