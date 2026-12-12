-- Run after all migrations in a disposable, empty database.
-- Verifies that archive/music/podcast history reads a single finalized archive
-- instead of pooling overlapping exports, and that continuation cursors stay
-- pinned to the source they were minted from.
begin;

do $$
begin
  if exists (select 1 from listening_analytics.source_files) then
    raise exception 'Observer archive fixture requires an empty database';
  end if;
end $$;

insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002');
insert into listening_analytics.history_readers(user_id)
  values ('00000000-0000-4000-8000-000000000001');

-- Three overlapping archives. A is the oldest finalized source, B is the current
-- latest finalized source, and C is ingested but not yet finalized (published
-- later to exercise pinning across publication).
do $$
declare src_a bigint; src_b bigint; src_c bigint;
begin
  insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
  values ('spotify_extended_history','fixture','archive-A',repeat('a',64)) returning source_id into src_a;
  insert into listening_analytics.archive_imports(source_id,expected_members,completed_at)
  values (src_a,'{"m":2}','2026-01-01T00:00:00Z');

  insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
  values ('spotify_extended_history','fixture','archive-B',repeat('b',64)) returning source_id into src_b;
  insert into listening_analytics.archive_imports(source_id,expected_members,completed_at)
  values (src_b,'{"m":4}','2026-02-01T00:00:00Z');

  insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
  values ('spotify_extended_history','fixture','archive-C',repeat('c',64)) returning source_id into src_c;
  insert into listening_analytics.archive_imports(source_id,expected_members)
  values (src_c,'{"m":2}');

  insert into listening_analytics.plays
    (source_id,source_format,source_member,source_record_number,ended_at,listened_ms,duration_basis,
     content_type,spotify_uri,item_name,collection_name)
  values
    (src_a,'spotify_extended_history','m',1,'2026-01-10T10:00:00Z',180000,'spotify_reported','music',
     'spotify:track:AAAAAAAAAAAAAAAAAAAAAA','Shared track','Old album'),
    (src_a,'spotify_extended_history','m',2,'2026-01-11T10:00:00Z',120000,'spotify_reported','music',
     'spotify:track:BBBBBBBBBBBBBBBBBBBBBB','Only in old','Old album');

  insert into listening_analytics.plays
    (source_id,source_format,source_member,source_record_number,ended_at,listened_ms,duration_basis,
     content_type,spotify_uri,item_name,collection_name)
  values
    (src_b,'spotify_extended_history','m',1,'2026-01-10T10:00:00Z',180000,'spotify_reported','music',
     'spotify:track:AAAAAAAAAAAAAAAAAAAAAA','Shared track','Old album'),
    (src_b,'spotify_extended_history','m',2,'2026-01-11T10:00:00Z',90000,'spotify_reported','music',
     'spotify:track:CCCCCCCCCCCCCCCCCCCCCC','Latest music','Latest album'),
    (src_b,'spotify_extended_history','m',3,'2026-01-12T10:00:00Z',150000,'spotify_reported','music',
     'spotify:track:DDDDDDDDDDDDDDDDDDDDDD','Latest music 2','Latest album'),
    (src_b,'spotify_extended_history','m',4,'2026-01-13T10:00:00Z',300000,'spotify_reported','podcast',
     'spotify:episode:EEEEEEEEEEEEEEEEEEEEEE','Latest episode','Latest show');

  insert into listening_analytics.plays
    (source_id,source_format,source_member,source_record_number,ended_at,listened_ms,duration_basis,
     content_type,spotify_uri,item_name,collection_name)
  values
    (src_c,'spotify_extended_history','m',1,'2026-01-11T05:00:00Z',60000,'spotify_reported','music',
     'spotify:track:FFFFFFFFFFFFFFFFFFFFFF','Newer track','Newer album'),
    (src_c,'spotify_extended_history','m',2,'2026-01-14T10:00:00Z',70000,'spotify_reported','music',
     'spotify:track:GGGGGGGGGGGGGGGGGGGGGG','Newer track 2','Newer album');
end $$;

-- Remember two cursor keys for later assertions (C's play is not yet finalized;
-- B's Jan-12 play is the continuation anchor after C is published).
do $$
begin
  perform set_config('test.c_first_key', play_id::text, true)
  from listening_analytics.plays
  where spotify_uri='spotify:track:FFFFFFFFFFFFFFFFFFFFFF' and source_format='spotify_extended_history';
  perform set_config('test.b_cursor_key', play_id::text, true)
  from listening_analytics.plays
  where spotify_uri='spotify:track:DDDDDDDDDDDDDDDDDDDDDD' and source_format='spotify_extended_history';
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $$
begin
  begin
    perform public.observer_history_page('archive',5);
    raise exception 'Unlisted account received archive history';
  exception when insufficient_privilege then null;
  end;
end $$;

select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
declare
  page jsonb;
  cursor_at timestamptz;
  cursor_key text;
  c_key text := current_setting('test.c_first_key', true);
begin
  -- Latest finalized archive is B: exactly its four rows, none pooled from A or C.
  page := public.observer_history_page('archive',10);
  if jsonb_array_length(page) is distinct from 4
     or (page->0)->>'uri' is distinct from 'spotify:episode:EEEEEEEEEEEEEEEEEEEEEE'
     or (page->3)->>'uri' is distinct from 'spotify:track:AAAAAAAAAAAAAAAAAAAAAA'
     or exists (select 1 from jsonb_array_elements(page) e
                where e->>'uri' in ('spotify:track:BBBBBBBBBBBBBBBBBBBBBB',
                                    'spotify:track:FFFFFFFFFFFFFFFFFFFFFF',
                                    'spotify:track:GGGGGGGGGGGGGGGGGGGGGG')) then
    raise exception 'Archive page should read only the latest finalized archive: %', page;
  end if;

  -- music reads B's three music plays; podcast reads B's single podcast play.
  if jsonb_array_length(public.observer_history_page('music',10)) is distinct from 3
     or jsonb_array_length(public.observer_history_page('podcast',10)) is distinct from 1
     or (public.observer_history_page('podcast',10)->0)->>'subtitle' is distinct from 'Latest show' then
    raise exception 'Music/podcast scoping changed';
  end if;

  -- Pagination stays within B and never revisits A's overlapping row.
  page := public.observer_history_page('archive',2);
  if jsonb_array_length(page) is distinct from 2 then
    raise exception 'First page size wrong: %', page;
  end if;
  cursor_at := (page->1->>'at')::timestamptz;
  cursor_key := page->1->>'key';
  page := public.observer_history_page('archive',2,cursor_at,cursor_key);
  if jsonb_array_length(page) is distinct from 2
     or (page->0)->>'uri' is distinct from 'spotify:track:CCCCCCCCCCCCCCCCCCCCCC'
     or (page->1)->>'uri' is distinct from 'spotify:track:AAAAAAAAAAAAAAAAAAAAAA' then
    raise exception 'Continuation mixed or mis-ordered sources: %', page;
  end if;

  -- Missing / invalid cursors must be rejected, not silently crossed.
  begin
    perform public.observer_history_page('archive',1,'2026-01-01T00:00:00Z',null);
    raise exception 'Timestamp-only cursor should fail';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.observer_history_page('archive',1,null,'123');
    raise exception 'Key-only cursor should fail';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.observer_history_page('archive',1,'2026-01-01T00:00:00Z','999999999');
    raise exception 'Unknown play cursor should fail';
  exception when sqlstate '22023' then null;
  end;
  begin
    -- A valid key paired with a non-matching timestamp must not cross.
    perform public.observer_history_page('archive',1,'2000-01-01T00:00:00Z',cursor_key);
    raise exception 'Mismatched timestamp cursor should fail';
  exception when sqlstate '22023' then null;
  end;
  begin
    -- A play from a not-yet-finalized archive is not a valid cursor.
    perform public.observer_history_page('archive',1,'2026-01-11T05:00:00Z',c_key);
    raise exception 'Unfinalized archive cursor should fail';
  exception when sqlstate '22023' then null;
  end;
end $$;
reset role;

-- Publish archive C, making it the latest finalized source.
update listening_analytics.archive_imports
set completed_at = '2026-03-01T00:00:00Z'
where source_id = (select source_id from listening_analytics.source_files where object_path='archive-C');

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
declare
  page jsonb;
  cursor_key text := current_setting('test.b_cursor_key', true);
begin
  -- A fresh page now reads only the newly latest archive C.
  page := public.observer_history_page('archive',10);
  if jsonb_array_length(page) is distinct from 2
     or exists (select 1 from jsonb_array_elements(page) e
                where e->>'uri' in ('spotify:track:AAAAAAAAAAAAAAAAAAAAAA',
                                    'spotify:track:CCCCCCCCCCCCCCCCCCCCCC',
                                    'spotify:track:DDDDDDDDDDDDDDDDDDDDDD',
                                    'spotify:episode:EEEEEEEEEEEEEEEEEEEEEE')) then
    raise exception 'Fresh page should read only the newly latest archive: %', page;
  end if;

  -- A continuation cursor minted from B stays pinned to B and must not cross
  -- into C even though C now overlaps that window.
  page := public.observer_history_page('archive',2,'2026-01-12T10:00:00Z',cursor_key);
  if jsonb_array_length(page) is distinct from 2
     or (page->0)->>'uri' is distinct from 'spotify:track:CCCCCCCCCCCCCCCCCCCCCC'
     or (page->1)->>'uri' is distinct from 'spotify:track:AAAAAAAAAAAAAAAAAAAAAA' then
    raise exception 'Continuation crossed into the newly published archive: %', page;
  end if;
end $$;
reset role;

rollback;
