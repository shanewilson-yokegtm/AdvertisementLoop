-- Bind the polished concept preview and its working exports by exact identity.
-- There is no automatic grouping by title and no migration of human approvals.
alter table public.creative_packages add column concept_version_id text references public.versions(id);
create table public.creative_package_assets (
  package_id uuid not null references public.creative_packages(id),
  asset_id text not null references public.assets(id),
  primary key(package_id,asset_id)
);
create index creative_package_asset_lookup on public.creative_package_assets(asset_id);
alter table public.creative_package_assets enable row level security;
revoke all on public.creative_package_assets from public,anon,authenticated,service_role;
grant select on public.creative_package_assets to authenticated,service_role;
create policy creative_package_assets_read on public.creative_package_assets for select to authenticated
  using (app_private.role_at_least('viewer'));
create policy no_oauth_connector on public.creative_package_assets as restrictive for all to anon,authenticated
  using (app_private.oauth_client_id() is null) with check (app_private.oauth_client_id() is null);

-- Existing exact rendition assignments are authoritative membership evidence.
insert into public.creative_package_assets(package_id,asset_id)
  select distinct r.package_id,v.asset_id from public.creative_package_renditions r join public.versions v on v.id=r.version_id;

-- Append the preview column without changing the names/order of existing view columns.
create or replace view public.creative_package_readiness with (security_invoker=true) as
  select p.id,p.name,p.kind,p.owner_id,p.state,p.concept_approved_by,p.concept_approved_at,
    p.approved_by,p.approved_at,p.created_at,p.updated_at,
    app_private.creative_package_blockers(p.id) as blockers,
    (p.state='approved' and cardinality(app_private.creative_package_blockers(p.id))=0) as ready,
    p.concept_version_id
  from public.creative_packages p;

create function app_private.link_creative_package_asset(p_id uuid,p_asset text,p_actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; a public.assets;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required' using errcode='42501'; end if;
  if p.approved_at is not null or p.state='approved' then raise exception 'Approved package membership is immutable'; end if;
  select * into strict a from public.assets where id=p_asset;
  if not app_private.can_manage_as(actor,p_asset) then raise exception 'Only an asset owner or admin can attach its asset' using errcode='42501'; end if;
  if a.archived or (p.kind='static' and a.kind<>'static') or (p.kind='motion' and a.kind not in ('motion','video')) then raise exception 'Asset must be active and match the folder media kind'; end if;
  insert into public.creative_package_assets(package_id,asset_id) values(p_id,p_asset) on conflict do nothing;
  update public.creative_packages set updated_at=now() where id=p_id;
end $$;

create function app_private.set_creative_concept(p_id uuid,p_version text,p_actor uuid) returns public.creative_packages
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; v public.versions;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required' using errcode='42501'; end if;
  if p.state<>'concept' or p.concept_approved_at is not null then raise exception 'The approved concept preview is immutable'; end if;
  select * into strict v from public.versions where id=p_version;
  if nullif(v.file_path,'') is null or coalesce(v.render->>'state','')<>'ready' then raise exception 'Save the finished concept preview before linking it for review'; end if;
  if exists(select 1 from jsonb_array_elements(v.qa) q where q->>'status'='fail') then raise exception 'Resolve failed quality checks before submitting the concept'; end if;
  if (p.kind='static' and coalesce(v.content_type,'') not in ('image/png','image/jpeg'))
    or (p.kind='motion' and coalesce(v.content_type,'') not like 'video/%') then raise exception 'Concept preview must match the folder media kind'; end if;
  perform app_private.link_creative_package_asset(p_id,v.asset_id,actor);
  update public.creative_packages set concept_version_id=p_version,updated_at=now() where id=p_id returning * into p;
  return p;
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
    'requirements',jsonb_build_array(jsonb_build_object('format','square','width',1080,'height',1080),jsonb_build_object('format','feed45','width',1080,'height',1350),jsonb_build_object('format','vertical','width',1080,'height',1920)),
    'nextAction','Reuse the approved preview where suitable; generate only missing native formats, attach exact versions, and review the complete folder. Concept approval does not generate files or approve finished media.');
end $$;

create or replace function app_private.set_creative_rendition(p_id uuid,p_format text,p_version text,p_actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; asset text;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required' using errcode='42501'; end if;
  if p.state<>'production' or p.approved_at is not null then raise exception 'Approve the concept first; approved package membership is immutable'; end if;
  select v.asset_id into strict asset from public.versions v where v.id=p_version;
  perform app_private.link_creative_package_asset(p_id,asset,actor);
  insert into public.creative_package_renditions(package_id,format,version_id) values(p_id,p_format,p_version)
    on conflict(package_id,format) do update set version_id=excluded.version_id;
  update public.creative_packages set updated_at=now() where id=p_id;
end $$;

-- New production assets can be created atomically inside an approved concept folder.
-- Existing standalone imports remain supported; no unsaved drafting records are created here.
create function app_private.create_creative_package_asset(p_id uuid,p_name text,p_kind text,p_format text,p_actor uuid) returns public.assets
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; a public.assets;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required' using errcode='42501'; end if;
  if p.state<>'production' or p.concept_approved_at is null or p.approved_at is not null then raise exception 'Approve the concept before creating production assets'; end if;
  if p_name is null or length(trim(p_name)) not between 1 and 200 or p_kind not in ('static','motion','video') or p_format not in ('square','feed45','vertical','landscape') then raise exception 'A name, media kind and supported native format are required'; end if;
  if (p.kind='static' and p_kind<>'static') or (p.kind='motion' and p_kind not in ('motion','video')) then raise exception 'Asset must match the folder media kind'; end if;
  insert into public.assets(concept_name,kind,format,created_by,owner_id)
    values(p_name,p_kind,p_format,actor,p.owner_id) returning * into a;
  if a.owner_id is distinct from p.owner_id then update public.assets set owner_id=p.owner_id where id=a.id returning * into a; end if;
  insert into public.creative_package_assets(package_id,asset_id) values(p_id,a.id);
  return a;
end $$;

create function public.link_creative_package_asset(p_id uuid,p_asset text,p_actor uuid default null) returns void
language sql set search_path='' as $$select app_private.link_creative_package_asset(p_id,p_asset,p_actor)$$;
create function public.set_creative_concept(p_id uuid,p_version text,p_actor uuid default null) returns public.creative_packages
language sql set search_path='' as $$select app_private.set_creative_concept(p_id,p_version,p_actor)$$;
create function public.create_creative_package_asset(p_id uuid,p_name text,p_kind text,p_format text,p_actor uuid default null) returns public.assets
language sql set search_path='' as $$select app_private.create_creative_package_asset(p_id,p_name,p_kind,p_format,p_actor)$$;
revoke all on function app_private.link_creative_package_asset(uuid,text,uuid),app_private.set_creative_concept(uuid,text,uuid),app_private.create_creative_package_asset(uuid,text,text,text,uuid) from public;
revoke all on function public.link_creative_package_asset(uuid,text,uuid),public.set_creative_concept(uuid,text,uuid),public.create_creative_package_asset(uuid,text,text,text,uuid) from public,anon;
grant execute on function app_private.link_creative_package_asset(uuid,text,uuid),app_private.set_creative_concept(uuid,text,uuid),app_private.create_creative_package_asset(uuid,text,text,text,uuid) to authenticated,service_role;
grant execute on function public.link_creative_package_asset(uuid,text,uuid),public.set_creative_concept(uuid,text,uuid),public.create_creative_package_asset(uuid,text,text,text,uuid) to authenticated,service_role;

create function app_private.submit_creative_concept(p_name text,p_kind text,p_version text,p_actor uuid) returns public.creative_packages
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages;
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('creator') then raise exception 'Creator permission required' using errcode='42501'; end if;
  -- A retry of the same exact submission reuses its folder, including after approval.
  -- Lock the immutable version so simultaneous submissions cannot create duplicates.
  perform 1 from public.versions where id=p_version for update;
  select * into p from public.creative_packages where owner_id=actor and kind=p_kind and concept_version_id=p_version order by created_at,id limit 1;
  if found then return p; end if;
  p:=app_private.create_creative_package(p_name,p_kind,actor);
  return app_private.set_creative_concept(p.id,p_version,actor);
end $$;
create function public.submit_creative_concept(p_name text,p_kind text,p_version text,p_actor uuid default null) returns public.creative_packages
language sql set search_path='' as $$select app_private.submit_creative_concept(p_name,p_kind,p_version,p_actor)$$;
revoke all on function app_private.submit_creative_concept(text,text,text,uuid) from public;
revoke all on function public.submit_creative_concept(text,text,text,uuid) from public,anon;
grant execute on function app_private.submit_creative_concept(text,text,text,uuid),public.submit_creative_concept(text,text,text,uuid) to authenticated,service_role;
