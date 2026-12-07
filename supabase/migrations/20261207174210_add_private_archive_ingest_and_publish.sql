begin;
create table listening_analytics.archive_import_chunks (
 source_id bigint not null references listening_analytics.archive_imports,
 member text not null,
 first_ordinal integer not null check(first_ordinal>0),
 row_count integer not null check(row_count>0),
 payload_sha256 text not null check(payload_sha256 ~ '^[0-9a-f]{64}$'),
 primary key(source_id,member,first_ordinal)
);
alter table listening_analytics.archive_import_chunks enable row level security;
revoke all on listening_analytics.archive_import_chunks from public,anon,authenticated,service_role;
create function listening_analytics.start_archive(obj text, digest text, members jsonb) returns bigint
language plpgsql set search_path='' as $$
declare src bigint;
begin
 if exists(select 1 from jsonb_each_text(members) m where m.value::integer <= 0) or members='{}'::jsonb then
  raise exception 'Missing or invalid archive manifest'; end if;
 if not exists(select 1 from storage.objects where bucket_id='streaming-history' and name=obj)
 then raise exception 'Private archive provenance not present'; end if;
 insert into listening_analytics.source_files(source_format,bucket,object_path,sha256)
 values ('spotify_extended_history','streaming-history',obj,digest) on conflict(source_format,sha256) do nothing;
 select source_id into strict src from listening_analytics.source_files where source_format='spotify_extended_history' and sha256=digest and object_path=obj;
 insert into listening_analytics.archive_imports(source_id,expected_members) values(src,members) on conflict(source_id) do nothing;
 if not exists(select 1 from listening_analytics.archive_imports where source_id=src and expected_members=members)
 then raise exception 'Conflicting archive manifest'; end if;
 return src;
end $$;

create function listening_analytics.ingest_archive_chunk(src bigint, member_name text, first_ord integer, digest text, chunk jsonb) returns integer
language plpgsql set search_path='' as $$
declare n integer:=jsonb_array_length(chunk->'r'); expected integer; completed timestamptz; inserted integer;
begin
 select (expected_members->>member_name)::integer, completed_at into expected,completed from listening_analytics.archive_imports where source_id=src;
 if expected is null or n is null or n=0 or first_ord<1 or first_ord+n-1>expected then raise exception 'Chunk out of archive bounds'; end if;
 insert into listening_analytics.archive_import_chunks(source_id,member,first_ordinal,row_count,payload_sha256)
 values(src,member_name,first_ord,n,digest) on conflict do nothing;
 if not found then
  if not exists(select 1 from listening_analytics.archive_import_chunks
    where source_id=src and member=member_name and first_ordinal=first_ord and row_count=n and payload_sha256=digest)
  then raise exception 'Conflicting archive chunk'; end if;
  return 0;
 end if;
 if completed is not null then raise exception 'Published archive is immutable'; end if;
 insert into listening_analytics.plays
 (source_id,source_format,source_member,source_record_number,ended_at,reported_timestamp_source,
  listened_ms,duration_basis,content_type,spotify_uri,item_name,creator_name,collection_name,
  platform,country_code,reason_start,reason_end,shuffle,skipped,offline,private_session,offline_timestamp_raw)
 select src,'spotify_extended_history',member_name,first_ord+(r.ord-1)::integer,
  to_timestamp((r.v->>0)::double precision),
  to_char(to_timestamp((r.v->>0)::double precision) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  (r.v->>1)::bigint,'spotify_reported',
  m.v->>0,m.v->>1,m.v->>2,m.v->>3,m.v->>4,
  (chunk->'s')->>((r.v->>3)::integer),(chunk->'s')->>((r.v->>4)::integer),
  (chunk->'s')->>((r.v->>5)::integer),(chunk->'s')->>((r.v->>6)::integer),
  case f.bits & 3 when 2 then true when 1 then false end,
  case (f.bits >> 2) & 3 when 2 then true when 1 then false end,
  case (f.bits >> 4) & 3 when 2 then true when 1 then false end,
  case (f.bits >> 6) & 3 when 2 then true when 1 then false end,
  (r.v->>8)::bigint
 from jsonb_array_elements(chunk->'r') with ordinality r(v,ord)
 cross join lateral (select (chunk->'m')->((r.v->>2)::integer) as v) m
 cross join lateral (select (r.v->>7)::integer as bits) f
 on conflict(source_id,source_member,source_record_number,analysis_version) do nothing;
 get diagnostics inserted=row_count;
 if inserted<>n then raise exception 'Overlapping archive chunk'; end if;
 return inserted;
end $$;

create function listening_analytics.finish_archive(src bigint) returns bigint
language plpgsql set search_path='' as $$
declare manifest jsonb; total bigint;
begin
 select expected_members into strict manifest from listening_analytics.archive_imports where source_id=src for update;
 if exists(
   select 1 from jsonb_each_text(manifest) m
   full join (select source_member,count(*) as n,min(source_record_number) as first,max(source_record_number) as last
     from listening_analytics.plays where source_id=src and source_format='spotify_extended_history' group by source_member) p
     on p.source_member=m.key
   where m.key is null or p.source_member is null or p.n<>m.value::integer or p.first<>1 or p.last<>m.value::integer
 ) then raise exception 'Archive is not complete'; end if;
 select sum(value::bigint) into total from jsonb_each_text(manifest);
 update listening_analytics.archive_imports set completed_at=coalesce(completed_at,now()) where source_id=src;
 return total;
end $$;

revoke all on function listening_analytics.start_archive(text,text,jsonb) from public,anon,authenticated,service_role;
revoke all on function listening_analytics.ingest_archive_chunk(bigint,text,integer,text,jsonb) from public,anon,authenticated,service_role;
revoke all on function listening_analytics.finish_archive(bigint) from public,anon,authenticated,service_role;
commit;
