-- A concept decision authorizes production; only a complete, reviewed set is publishable.
-- Existing single-file approvals are deliberately not backfilled into approved packages.
create table public.creative_packages (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 160),
  kind text not null check (kind in ('static','motion')),
  owner_id uuid not null references public.members(user_id),
  state text not null default 'concept' check (state in ('concept','production','approved')),
  concept_approved_by uuid references public.members(user_id), concept_approved_at timestamptz,
  approved_by uuid references public.members(user_id), approved_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table public.creative_package_renditions (
  package_id uuid not null references public.creative_packages(id),
  format text not null check (format in ('square','feed45','vertical')),
  version_id text not null references public.versions(id),
  primary key(package_id,format), unique(package_id,version_id)
);
create index creative_package_versions on public.creative_package_renditions(version_id);
create table app_private.creative_media_inspections (
  version_id text primary key references public.versions(id),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  width integer not null check (width>0), height integer not null check(height>0),
  content_type text not null, inspected_at timestamptz not null default now()
);
alter table app_private.creative_media_inspections enable row level security;
revoke all on app_private.creative_media_inspections from public,anon,authenticated,service_role;
alter table public.creative_packages enable row level security;
alter table public.creative_package_renditions enable row level security;
revoke all on public.creative_packages, public.creative_package_renditions from public, anon, authenticated, service_role;
grant select on public.creative_packages, public.creative_package_renditions to authenticated, service_role;
create policy creative_packages_read on public.creative_packages for select to authenticated using (app_private.role_at_least('viewer'));
create policy creative_package_renditions_read on public.creative_package_renditions for select to authenticated using (app_private.role_at_least('viewer'));
-- Preserve the connector's existing prohibition on accessing the Data API directly.
do $$ begin
  if to_regprocedure('app_private.oauth_client_id()') is not null then
    execute 'create policy no_oauth_connector on public.creative_packages as restrictive for all to anon, authenticated using (app_private.oauth_client_id() is null) with check (app_private.oauth_client_id() is null)';
    execute 'create policy no_oauth_connector on public.creative_package_renditions as restrictive for all to anon, authenticated using (app_private.oauth_client_id() is null) with check (app_private.oauth_client_id() is null)';
  end if;
end $$;

create function app_private.creative_package_blockers(p_id uuid) returns text[]
language sql stable security definer set search_path='' as $$
  select coalesce(array_agg(reason order by format) filter(where reason is not null),'{}'::text[]) from (
    select f.format, case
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
    cross join (values ('square',1080,1080),('feed45',1080,1350),('vertical',1080,1920)) f(format,w,h)
    left join public.creative_package_renditions r on r.package_id=p.id and r.format=f.format
    left join public.versions v on v.id=r.version_id
    left join public.assets a on a.id=v.asset_id
    left join public.reviews rv on rv.version_id=v.id
    left join app_private.creative_media_inspections inspection on inspection.version_id=v.id
    where p.id=p_id and (app_private.is_server() or app_private.role_at_least('viewer'))
  ) checks
$$;
revoke all on function app_private.creative_package_blockers(uuid) from public;
grant execute on function app_private.creative_package_blockers(uuid) to authenticated, service_role;
create view public.creative_package_readiness with (security_invoker=true) as
  select p.*, app_private.creative_package_blockers(p.id) as blockers,
    (p.state='approved' and cardinality(app_private.creative_package_blockers(p.id))=0) as ready
  from public.creative_packages p;
revoke all on public.creative_package_readiness from public, anon;
grant select on public.creative_package_readiness to authenticated, service_role;

create function app_private.create_creative_package(p_name text,p_kind text,p_actor uuid) returns public.creative_packages
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); result public.creative_packages;
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('creator') then raise exception 'Creator permission required'; end if;
  insert into public.creative_packages(name,kind,owner_id) values(trim(p_name),p_kind,actor) returning * into result;
  return result;
end $$;
create function app_private.approve_creative_concept(p_id uuid,p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages;
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('approver') then raise exception 'Approver permission required'; end if;
  select * into strict p from public.creative_packages where id=p_id for update;
  if p.state='concept' then
    update public.creative_packages set state='production',concept_approved_by=actor,concept_approved_at=now(),updated_at=now() where id=p_id;
  end if;
  return jsonb_build_object('packageId',p_id,'state',case when p.state='concept' then 'production' else p.state end,
    'requirements',jsonb_build_array(jsonb_build_object('format','square','width',1080,'height',1080),jsonb_build_object('format','feed45','width',1080,'height',1350),jsonb_build_object('format','vertical','width',1080,'height',1920)),
    'nextAction','Generate or upload a separately composed asset for each required format, attach exact versions, and review every asset. Concept approval does not approve media.');
end $$;
create function app_private.set_creative_rendition(p_id uuid,p_format text,p_version text,p_actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; asset text;
begin
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin' or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then raise exception 'Package owner or admin required'; end if;
  if p.state<>'production' or p.approved_at is not null then raise exception 'Approve the concept first; approved package membership is immutable'; end if;
  select v.asset_id into strict asset from public.versions v where v.id=p_version;
  if not app_private.can_manage_as(actor,asset) then raise exception 'Only an asset owner or admin can attach its version'; end if;
  insert into public.creative_package_renditions(package_id,format,version_id) values(p_id,p_format,p_version)
    on conflict(package_id,format) do update set version_id=excluded.version_id;
  update public.creative_packages set updated_at=now() where id=p_id;
end $$;
create function app_private.approve_creative_package(p_id uuid,p_actor uuid) returns public.creative_packages
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages; blockers text[];
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('approver') then raise exception 'Approver permission required'; end if;
  select * into strict p from public.creative_packages where id=p_id for update;
  if p.concept_approved_at is null then raise exception 'Approve the concept before the asset package'; end if;
  blockers:=app_private.creative_package_blockers(p_id);
  if cardinality(blockers)>0 then raise exception 'Incomplete asset package: %',array_to_string(blockers,'; '); end if;
  update public.creative_packages set state='approved',approved_by=actor,approved_at=coalesce(approved_at,now()),updated_at=now() where id=p_id returning * into p;
  return p;
end $$;
create function app_private.creative_package_for_versions(p_versions jsonb,p_actor uuid) returns uuid
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); result uuid; versions text[];
begin
  if actor is null or app_private.role_rank(app_private.role_of(actor))<app_private.role_rank('viewer') then raise exception 'Member permission required'; end if;
  if p_versions is null or jsonb_typeof(p_versions)<>'array' then raise exception 'Exact asset versions required'; end if;
  if jsonb_array_length(p_versions)=0 or exists(select 1 from jsonb_array_elements(p_versions) v where jsonb_typeof(v)<>'string' or length(v#>>'{}')=0) then raise exception 'Exact asset versions required'; end if;
  select array_agg(v) into versions from jsonb_array_elements_text(p_versions) v;
  select p.id into result from public.creative_packages p where p.state='approved'
    and cardinality(app_private.creative_package_blockers(p.id))=0
    and not exists(select 1 from unnest(versions) v where not exists(select 1 from public.creative_package_renditions r where r.package_id=p.id and r.version_id=v))
    order by p.approved_at,p.id limit 1;
  if result is null then raise exception 'All ad renditions must belong to one complete approved asset package'; end if;
  return result;
end $$;

create function public.create_creative_package(p_name text,p_kind text,p_actor uuid default null) returns public.creative_packages language sql set search_path='' as $$select app_private.create_creative_package(p_name,p_kind,p_actor)$$;
create function public.approve_creative_concept(p_id uuid,p_actor uuid default null) returns jsonb language sql set search_path='' as $$select app_private.approve_creative_concept(p_id,p_actor)$$;
create function public.set_creative_rendition(p_id uuid,p_format text,p_version text,p_actor uuid default null) returns void language sql set search_path='' as $$select app_private.set_creative_rendition(p_id,p_format,p_version,p_actor)$$;
create function public.approve_creative_package(p_id uuid,p_actor uuid default null) returns public.creative_packages language sql set search_path='' as $$select app_private.approve_creative_package(p_id,p_actor)$$;
create function public.creative_package_for_versions(p_versions jsonb,p_actor uuid default null) returns uuid language sql stable set search_path='' as $$select app_private.creative_package_for_versions(p_versions,p_actor)$$;
revoke all on function app_private.create_creative_package(text,text,uuid),app_private.approve_creative_concept(uuid,uuid),app_private.set_creative_rendition(uuid,text,text,uuid),app_private.approve_creative_package(uuid,uuid),app_private.creative_package_for_versions(jsonb,uuid) from public;
revoke all on function public.create_creative_package(text,text,uuid),public.approve_creative_concept(uuid,uuid),public.set_creative_rendition(uuid,text,text,uuid),public.approve_creative_package(uuid,uuid),public.creative_package_for_versions(jsonb,uuid) from public,anon;
grant execute on function app_private.create_creative_package(text,text,uuid),app_private.approve_creative_concept(uuid,uuid),app_private.set_creative_rendition(uuid,text,text,uuid),app_private.approve_creative_package(uuid,uuid),app_private.creative_package_for_versions(jsonb,uuid) to authenticated,service_role;
grant execute on function public.create_creative_package(text,text,uuid),public.approve_creative_concept(uuid,uuid),public.set_creative_rendition(uuid,text,text,uuid),public.approve_creative_package(uuid,uuid),public.creative_package_for_versions(jsonb,uuid) to authenticated,service_role;

create function app_private.creative_package_record_inspection(p_version text,p_sha256 text,p_width int,p_height int,p_content_type text) returns void
language plpgsql security definer set search_path='' as $$
declare v public.versions;
begin
  if not app_private.is_server() then raise exception 'Server media inspection required'; end if;
  select * into strict v from public.versions where id=p_version;
  if v.sha256 is distinct from p_sha256 or v.width is distinct from p_width or v.height is distinct from p_height or v.content_type is distinct from p_content_type then
    raise exception 'Inspected media does not match the immutable version metadata';
  end if;
  insert into app_private.creative_media_inspections(version_id,sha256,width,height,content_type) values(p_version,p_sha256,p_width,p_height,p_content_type)
    on conflict(version_id) do update set sha256=excluded.sha256,width=excluded.width,height=excluded.height,content_type=excluded.content_type,inspected_at=now();
end $$;
create function public.creative_package_record_inspection(p_version text,p_sha256 text,p_width int,p_height int,p_content_type text) returns void
language sql set search_path='' as $$select app_private.creative_package_record_inspection(p_version,p_sha256,p_width,p_height,p_content_type)$$;
revoke all on function app_private.creative_package_record_inspection(text,text,int,int,text),public.creative_package_record_inspection(text,text,int,int,text) from public,anon,authenticated;
grant execute on function app_private.creative_package_record_inspection(text,text,int,int,text),public.creative_package_record_inspection(text,text,int,int,text) to service_role;
