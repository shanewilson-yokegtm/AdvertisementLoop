-- Server-observed facts may fill absent technical metadata, never replace a saved fact.
create table app_private.version_media_metadata_recoveries (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id),
  file_path text not null,
  previous_facts jsonb not null,
  measured_facts jsonb not null,
  recovered_at timestamptz not null default now()
);
alter table app_private.version_media_metadata_recoveries enable row level security;
revoke all on app_private.version_media_metadata_recoveries from public,anon,authenticated,service_role;
create trigger version_media_metadata_recoveries_immutable before update or delete on app_private.version_media_metadata_recoveries
  for each row execute function app_private.forbid_mutation();

create or replace function app_private.versions_guard() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' and app_private.is_server()
     and old.file_path is null and old.render->>'state' in ('pending','rendering')
     and (new.file_path is not null or new.render->>'state'='failed')
     and (to_jsonb(new)-'file_path'-'poster_path'-'content_type'-'width'-'height'-'duration_sec'-'size_bytes'-'sha256'-'render'-'source')
       =(to_jsonb(old)-'file_path'-'poster_path'-'content_type'-'width'-'height'-'duration_sec'-'size_bytes'-'sha256'-'render'-'source') then return new;
  end if;
  if tg_op='UPDATE' and app_private.is_server() and current_setting('app_private.media_metadata_recovery',true)=old.id
    and (to_jsonb(new)-'sha256'-'width'-'height'-'content_type'-'size_bytes')=(to_jsonb(old)-'sha256'-'width'-'height'-'content_type'-'size_bytes')
    and (old.sha256 is null or new.sha256 is not distinct from old.sha256)
    and (old.width is null or new.width is not distinct from old.width)
    and (old.height is null or new.height is not distinct from old.height)
    and (old.content_type is null or new.content_type is not distinct from old.content_type)
    and (old.size_bytes is null or new.size_bytes is not distinct from old.size_bytes)
    and new.sha256 ~ '^[a-f0-9]{64}$' and new.width>0 and new.height>0 and new.size_bytes>0
    and new.content_type in ('image/png','image/jpeg','video/mp4') then return new;
  end if;
  raise exception '% is append-only',tg_table_name using errcode='P0001';
end $$;

create function app_private.recover_version_media_metadata(p_version text,p_file_path text,p_sha256 text,p_width int,p_height int,p_content_type text,p_size_bytes bigint)
returns public.versions language plpgsql security definer set search_path='' as $$
declare v public.versions; prior jsonb; flag text:=current_setting('app_private.media_metadata_recovery',true);
begin
  if not app_private.is_server() then raise exception 'Server media verification required' using errcode='42501'; end if;
  if p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' or p_width is null or p_height is null or p_size_bytes is null
    or p_width<=0 or p_height<=0 or p_size_bytes<=0 or p_content_type is null or p_content_type not in ('image/png','image/jpeg','video/mp4') then
    raise exception 'Complete server-verified native media facts are required';
  end if;
  select * into strict v from public.versions where id=p_version for update;
  if v.file_path is distinct from p_file_path or nullif(v.file_path,'') is null or v.render->>'state' is distinct from 'ready' then
    raise exception 'The exact saved media path or readiness changed' using errcode='40001';
  end if;
  if (v.sha256 is not null and v.sha256<>p_sha256) or (v.width is not null and v.width<>p_width)
    or (v.height is not null and v.height<>p_height) or (v.content_type is not null and v.content_type<>p_content_type)
    or (v.size_bytes is not null and v.size_bytes<>p_size_bytes) then
    raise exception 'Actual media differs from an existing saved fingerprint, size or dimension' using errcode='40001';
  end if;
  if v.sha256 is not null and v.width is not null and v.height is not null and v.content_type is not null and v.size_bytes is not null then return v; end if;
  prior:=jsonb_build_object('sha256',v.sha256,'width',v.width,'height',v.height,'content_type',v.content_type,'size_bytes',v.size_bytes);
  perform set_config('app_private.media_metadata_recovery',v.id,true);
  update public.versions set sha256=coalesce(sha256,p_sha256),width=coalesce(width,p_width),height=coalesce(height,p_height),
    content_type=coalesce(content_type,p_content_type),size_bytes=coalesce(size_bytes,p_size_bytes)
    where id=p_version returning * into v;
  perform set_config('app_private.media_metadata_recovery',coalesce(flag,''),true);
  insert into app_private.version_media_metadata_recoveries(version_id,file_path,previous_facts,measured_facts)
    values(v.id,v.file_path,prior,jsonb_build_object('sha256',p_sha256,'width',p_width,'height',p_height,'content_type',p_content_type,'size_bytes',p_size_bytes));
  return v;
exception when others then
  perform set_config('app_private.media_metadata_recovery',coalesce(flag,''),true); raise;
end $$;
create function public.recover_version_media_metadata(p_version text,p_file_path text,p_sha256 text,p_width int,p_height int,p_content_type text,p_size_bytes bigint)
returns public.versions language sql set search_path='' as $$select app_private.recover_version_media_metadata(p_version,p_file_path,p_sha256,p_width,p_height,p_content_type,p_size_bytes)$$;
revoke all on function app_private.recover_version_media_metadata(text,text,text,int,int,text,bigint),public.recover_version_media_metadata(text,text,text,int,int,text,bigint) from public,anon,authenticated;
grant execute on function app_private.recover_version_media_metadata(text,text,text,int,int,text,bigint),public.recover_version_media_metadata(text,text,text,int,int,text,bigint) to service_role;
