-- One explicit approval creates/reuses the exact seed's production folder.
-- This does not dispatch a renderer or approve a complete asset folder.
create function app_private.creative_native_format(p_width int,p_height int,p_mime text,p_kind text) returns text
language sql immutable set search_path='' as $$
  select f.format from (values('square',1080,1080),('feed45',1080,1350),('vertical',1080,1920)) f(format,w,h)
  where p_width>=f.w and p_height>=f.h
    and abs(p_width::numeric/nullif(p_height,0)/(f.w::numeric/f.h)-1)<=0.001
    and ((p_kind='static' and p_mime in ('image/png','image/jpeg')) or (p_kind='motion' and p_mime='video/mp4'))
  limit 1
$$;
revoke all on function app_private.creative_native_format(int,int,text,text) from public,anon,authenticated,service_role;

create function app_private.approve_asset_for_production(p_asset text,p_version text,p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); a public.assets; v public.versions; p public.creative_packages;
  ids uuid[]; media_kind text; seed_format text; f text; candidates text[]; chosen text; missing jsonb; exact_rendition boolean; current_review text;
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('approver') then
    raise exception 'Approver permission required' using errcode='42501';
  end if;
  -- Serialize repeated requests from this asset, without changing the selected exact version.
  select * into strict a from public.assets where id=p_asset for update;
  select * into strict v from public.versions where id=p_version;
  if v.asset_id<>a.id then raise exception 'The selected version does not belong to this asset' using errcode='40001'; end if;
  if a.archived or a.owner_id is null or nullif(trim(v.file_path),'') is null or coalesce(v.render->>'state','')<>'ready'
    or jsonb_typeof(v.qa) is distinct from 'array' or exists(select 1 from jsonb_array_elements(v.qa) q where q->>'status'='fail') then
    raise exception 'The selected asset must be active and its exact media ready for approval';
  end if;
  media_kind:=case when a.kind='static' then 'static' else 'motion' end;
  if (media_kind='static' and coalesce(v.content_type,'') not in ('image/png','image/jpeg'))
    or (media_kind='motion' and coalesce(v.content_type,'') not like 'video/%') then
    raise exception 'The selected media type cannot seed this concept folder';
  end if;

  -- Exact identity only: no title/owner heuristics. Ambiguity must be resolved explicitly.
  select array_agg(distinct cp.id) into ids from public.creative_packages cp
    where cp.concept_version_id=p_version
      or exists(select 1 from public.creative_package_assets m where m.package_id=cp.id and m.asset_id=p_asset)
      or exists(select 1 from public.creative_package_renditions r where r.package_id=cp.id and r.version_id=p_version);
  if coalesce(cardinality(ids),0)>1 then raise exception 'This asset belongs to multiple folders; choose its intended folder before approving production' using errcode='40001'; end if;
  if coalesce(cardinality(ids),0)=1 then
    select * into strict p from public.creative_packages where id=ids[1] for update;
    exact_rendition:=exists(select 1 from public.creative_package_renditions r where r.package_id=p.id and r.version_id=p_version);
    if p.owner_id<>a.owner_id or p.kind<>media_kind or (p.concept_version_id is not null and p.concept_version_id<>p_version
        and not(exact_rendition and p.state in ('production','approved') and p.concept_approved_at is not null))
      or (p.approved_at is not null and p.state<>'approved') or (p.state='approved' and p.approved_at is null) then
      raise exception 'The existing folder does not match this exact concept version, owner or state' using errcode='40001';
    end if;
    if p.state='approved' and p.concept_version_id is null then
      raise exception 'The approved folder has no matching concept preview; review its existing exact members instead' using errcode='40001';
    end if;
  else
    insert into public.creative_packages(name,kind,owner_id,concept_version_id)
      values(left(trim(a.concept_name),160),media_kind,a.owner_id,p_version) returning * into p;
  end if;

  -- Keep a prior approval's attribution on retries. Only this exact seed gains approval.
  select r.status into current_review from public.reviews r where r.version_id=p_version for update;
  if current_review is distinct from 'approved' then
    insert into public.reviews(version_id,status,note,reviewer) values(p_version,'approved',null,actor)
      on conflict(version_id) do update set status='approved',note=null,reviewer=actor;
  end if;
  if p.state<>'approved' then
    if p.concept_version_id is null or p.state='concept' then
      update public.creative_packages set concept_version_id=p_version,state='production',concept_approved_by=actor,
        concept_approved_at=now(),updated_at=now() where id=p.id returning * into p;
    elsif p.concept_approved_at is null then
      raise exception 'The production folder has no valid concept approval' using errcode='40001';
    end if;
    insert into public.creative_package_assets(package_id,asset_id) values(p.id,p_asset) on conflict do nothing;
    seed_format:=app_private.creative_native_format(v.width,v.height,v.content_type,p.kind);
    if seed_format is not null then
      insert into public.creative_package_renditions(package_id,format,version_id) values(p.id,seed_format,p_version)
        on conflict(package_id,format) do nothing;
    end if;

    -- Reuse only ready native files explicitly placed in this folder. Never search by name.
    foreach f in array array['square','feed45','vertical'] loop
      select r.version_id into chosen from public.creative_package_renditions r where r.package_id=p.id and r.format=f;
      if chosen is not null then
        if not exists(select 1 from public.versions rv join public.assets ra on ra.id=rv.asset_id
          where rv.id=chosen and not ra.archived and (case when ra.kind='static' then 'static' else 'motion' end)=p.kind
            and nullif(rv.file_path,'') is not null and rv.render->>'state'='ready' and jsonb_typeof(rv.qa)='array'
            and not exists(select 1 from jsonb_array_elements(rv.qa) q where q->>'status'='fail')
            and app_private.creative_native_format(rv.width,rv.height,rv.content_type,p.kind)=f) then
          raise exception 'An existing exact folder rendition is not a compatible ready native file' using errcode='40001';
        end if;
      else
        select array_agg(rv.id) into candidates from public.creative_package_assets m
          join public.assets ra on ra.id=m.asset_id join public.versions rv on rv.asset_id=ra.id and rv.version=ra.latest_version
          where m.package_id=p.id and not ra.archived and (case when ra.kind='static' then 'static' else 'motion' end)=p.kind
            and nullif(rv.file_path,'') is not null and rv.render->>'state'='ready' and jsonb_typeof(rv.qa)='array'
            and not exists(select 1 from jsonb_array_elements(rv.qa) q where q->>'status'='fail')
            and app_private.creative_native_format(rv.width,rv.height,rv.content_type,p.kind)=f;
        if coalesce(cardinality(candidates),0)>1 then raise exception 'Multiple existing assets match one native format; choose its exact rendition first' using errcode='40001'; end if;
        if coalesce(cardinality(candidates),0)=1 then
          insert into public.creative_package_renditions(package_id,format,version_id) values(p.id,f,candidates[1]);
        end if;
      end if;
    end loop;
  end if;
  select coalesce(jsonb_agg(f.format order by f.n),'[]'::jsonb) into missing
    from (values('square',1),('feed45',2),('vertical',3)) f(format,n)
    where not exists(select 1 from public.creative_package_renditions r join public.versions rv on rv.id=r.version_id
      join public.assets ra on ra.id=rv.asset_id where r.package_id=p.id and r.format=f.format and not ra.archived
        and nullif(rv.file_path,'') is not null and rv.render->>'state'='ready'
        and (case when ra.kind='static' then 'static' else 'motion' end)=p.kind
        and jsonb_typeof(rv.qa)='array' and not exists(select 1 from jsonb_array_elements(rv.qa) q where q->>'status'='fail')
        and app_private.creative_native_format(rv.width,rv.height,rv.content_type,p.kind)=f.format);
  return jsonb_build_object(
    'folder',(select to_jsonb(r) from public.creative_package_readiness r where r.id=p.id),
    'source',jsonb_build_object('assetId',(select cv.asset_id from public.versions cv where cv.id=p.concept_version_id),'versionId',p.concept_version_id),
    'renditions',(select coalesce(jsonb_agg(to_jsonb(r) order by r.format),'[]'::jsonb) from public.creative_package_renditions r where r.package_id=p.id),
    'missingFormats',missing);
end $$;
create function public.approve_asset_for_production(p_asset text,p_version text,p_actor uuid default null) returns jsonb
language sql set search_path='' as $$select app_private.approve_asset_for_production(p_asset,p_version,p_actor)$$;
revoke all on function app_private.approve_asset_for_production(text,text,uuid) from public;
revoke all on function public.approve_asset_for_production(text,text,uuid) from public,anon;
grant execute on function app_private.approve_asset_for_production(text,text,uuid),public.approve_asset_for_production(text,text,uuid) to authenticated,service_role;
