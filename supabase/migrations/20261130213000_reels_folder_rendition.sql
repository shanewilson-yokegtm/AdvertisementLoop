-- Preserve existing approved sets. All working and future sets require Reels.
alter table public.creative_packages add column requires_reels boolean not null default true;
update public.creative_packages set requires_reels=false where state='approved' and approved_at is not null;
alter table public.creative_package_renditions drop constraint creative_package_renditions_format_check,
  add check (format in ('square','feed45','vertical','reels'));

create or replace function app_private.creative_package_blockers(p_id uuid) returns text[]
language sql stable security definer set search_path='' as $$
  select coalesce(array_agg(distinct reason order by reason) filter(where reason is not null),'{}'::text[]) from (
    select case
      when p.archived_at is not null then 'folder: archived'
      when r.version_id is null then f.format || ': missing asset'
      when a.archived or (p.kind='static' and a.kind<>'static') or (p.kind='motion' and a.kind not in ('motion','video')) then f.format || ': wrong media kind or archived asset'
      when nullif(v.file_path,'') is null or coalesce(v.render->>'state','')<>'ready' then f.format || ': media is not ready'
      when v.width is null or v.height is null or v.width<f.w or v.height<f.h
        or abs(v.width::numeric/nullif(v.height,0) - f.w::numeric/f.h)/(f.w::numeric/f.h) > 0.001 then f.format || ': incorrect dimensions'
      when (p.kind='static' and coalesce(v.content_type,'') not in ('image/png','image/jpeg'))
        or (p.kind='motion' and coalesce(v.content_type,'') not in ('video/mp4')) then f.format || ': unsupported file type'
      when exists(select 1 from jsonb_array_elements(v.qa) q where q->>'status'='fail') then f.format || ': failed quality check'
      when coalesce(rv.status,'')<>'approved' then f.format || ': review approval required'
      when inspection.version_id is null or inspection.sha256 is distinct from v.sha256
        or inspection.width<>v.width or inspection.height<>v.height or inspection.content_type is distinct from v.content_type then f.format || ': server media inspection required'
    end reason
    from public.creative_packages p
    cross join (values ('square',1080,1080),('feed45',1080,1350),('vertical',1080,1920),('reels',1080,1920)) f(format,w,h)
    left join public.creative_package_renditions r on r.package_id=p.id and r.format=f.format
    left join public.versions v on v.id=r.version_id
    left join public.assets a on a.id=v.asset_id
    left join public.reviews rv on rv.version_id=v.id
    left join app_private.creative_media_inspections inspection on inspection.version_id=v.id
    where p.id=p_id and (f.format<>'reels' or p.requires_reels) and (app_private.is_server() or app_private.role_at_least('viewer'))
  ) checks
$$;

create or replace function app_private.set_creative_rendition(p_id uuid,p_format text,p_version text,p_actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; asset text;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required' using errcode='42501'; end if;
  if p.state<>'production' or p.approved_at is not null then raise exception 'Approve the concept first; approved package membership is immutable'; end if;
  select v.asset_id into strict asset from public.versions v where v.id=p_version;
  perform app_private.link_creative_package_asset(p_id,asset,actor);
  insert into public.creative_package_renditions(package_id,format,version_id) values(p_id,case when p_format='stories' then 'vertical' else p_format end,p_version)
    on conflict(package_id,format) do update set version_id=excluded.version_id;
  update public.creative_packages set updated_at=now() where id=p_id;
end $$;

create or replace function app_private.approve_creative_concept(p_id uuid,p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages;
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('approver') then raise exception 'Approver permission required' using errcode='42501'; end if;
  select * into strict p from public.creative_packages where id=p_id for update;
  if p.state='concept' then
    if p.concept_version_id is null or not exists (
      select 1 from public.versions v join public.assets a on a.id=v.asset_id
      where v.id=p.concept_version_id and not a.archived and nullif(v.file_path,'') is not null and v.render->>'state'='ready'
        and not exists(select 1 from jsonb_array_elements(v.qa) q where q->>'status'='fail')
        and ((p.kind='static' and a.kind='static' and v.content_type in ('image/png','image/jpeg'))
          or (p.kind='motion' and a.kind in ('motion','video') and v.content_type like 'video/%'))
    ) then raise exception 'Choose a saved concept preview before approving production'; end if;
    update public.creative_packages set state='production',concept_approved_by=actor,concept_approved_at=now(),updated_at=now() where id=p_id;
  end if;
  return jsonb_build_object('packageId',p_id,'conceptVersionId',p.concept_version_id,'state',case when p.state='concept' then 'production' else p.state end,
    'requirements',jsonb_build_array(jsonb_build_object('format','square','width',1080,'height',1080),jsonb_build_object('format','feed45','width',1080,'height',1350),jsonb_build_object('format','stories','width',1080,'height',1920),jsonb_build_object('format','reels','width',1080,'height',1920)),
    'nextAction','Reuse the approved preview where suitable; generate only missing native formats, attach exact versions, and review the complete folder. Concept approval does not generate files or approve finished media.');
end $$;

create or replace function app_private.approve_asset_for_production(p_asset text,p_version text,p_actor uuid) returns jsonb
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
    if p.archived_at is not null then raise exception 'Restore this folder from Removed folders before continuing production.' using errcode='40001'; end if;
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
    if seed_format is not null and not coalesce(exact_rendition,false) then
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
      elsif f <> 'vertical' then
        -- Portrait dimensions alone cannot identify Stories versus Reels.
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
  select coalesce(jsonb_agg(case when f.format='vertical' then 'stories' else f.format end order by f.n),'[]'::jsonb) into missing
    from (values('square',1),('feed45',2),('vertical',3),('reels',4)) f(format,n)
    where (f.format <> 'reels' or p.requires_reels) and not exists(select 1 from public.creative_package_renditions r join public.versions rv on rv.id=r.version_id
      join public.assets ra on ra.id=rv.asset_id where r.package_id=p.id and r.format=f.format and not ra.archived
        and nullif(rv.file_path,'') is not null and rv.render->>'state'='ready'
        and (case when ra.kind='static' then 'static' else 'motion' end)=p.kind
        and jsonb_typeof(rv.qa)='array' and not exists(select 1 from jsonb_array_elements(rv.qa) q where q->>'status'='fail')
        and app_private.creative_native_format(rv.width,rv.height,rv.content_type,p.kind)=case when f.format='reels' then 'vertical' else f.format end);
  return jsonb_build_object(
    'folder',(select to_jsonb(r) from public.creative_package_readiness r where r.id=p.id),
    'source',jsonb_build_object('assetId',(select cv.asset_id from public.versions cv where cv.id=p.concept_version_id),'versionId',p.concept_version_id),
    'renditions',(select coalesce(jsonb_agg(to_jsonb(r) order by r.format),'[]'::jsonb) from public.creative_package_renditions r where r.package_id=p.id),
    'missingFormats',missing);
end $$;
