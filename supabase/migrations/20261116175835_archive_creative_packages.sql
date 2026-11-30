-- Removing a folder hides the grouping, not its files, members, reviews or approvals.
alter table public.creative_packages
  add column archived_at timestamptz,
  add column archived_by uuid references public.members(user_id);

create table app_private.creative_package_archive_history (
  id bigint generated always as identity primary key,
  package_id uuid not null references public.creative_packages(id),
  archived boolean not null,
  actor uuid not null references public.members(user_id),
  at timestamptz not null default now()
);
alter table app_private.creative_package_archive_history enable row level security;
revoke all on app_private.creative_package_archive_history from public,anon,authenticated,service_role;
create trigger creative_package_archive_history_immutable
  before update or delete on app_private.creative_package_archive_history
  for each row execute function app_private.forbid_mutation();

-- Keep the existing function identity so every final approval/publication caller
-- observes the archive blocker, including folders approved before this migration.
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
    cross join (values ('square',1080,1080),('feed45',1080,1350),('vertical',1080,1920)) f(format,w,h)
    left join public.creative_package_renditions r on r.package_id=p.id and r.format=f.format
    left join public.versions v on v.id=r.version_id
    left join public.assets a on a.id=v.asset_id
    left join public.reviews rv on rv.version_id=v.id
    left join app_private.creative_media_inspections inspection on inspection.version_id=v.id
    where p.id=p_id and (app_private.is_server() or app_private.role_at_least('viewer'))
  ) checks
$$;

-- Append archive facts without reordering any existing view fields.
create or replace view public.creative_package_readiness with (security_invoker=true) as
  select p.id,p.name,p.kind,p.owner_id,p.state,p.concept_approved_by,p.concept_approved_at,
    p.approved_by,p.approved_at,p.created_at,p.updated_at,
    app_private.creative_package_blockers(p.id) as blockers,
    (p.state='approved' and cardinality(app_private.creative_package_blockers(p.id))=0) as ready,
    p.concept_version_id,p.archived_at,p.archived_by
  from public.creative_packages p;
revoke all on public.creative_package_readiness from public,anon;
grant select on public.creative_package_readiness to authenticated,service_role;

create function app_private.archive_creative_package(p_id uuid,p_archived boolean,p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.actor(p_actor); p public.creative_packages;
begin
  if p_archived is null then raise exception 'archived must be true or false' using errcode='22023'; end if;
  select * into strict p from public.creative_packages where id=p_id for update;
  if actor is null or not (app_private.role_of(actor)='admin'
    or (p.owner_id=actor and app_private.role_rank(app_private.role_of(actor))>=app_private.role_rank('creator'))) then
    raise exception 'Only the folder owner or an admin can remove or restore this folder' using errcode='42501';
  end if;
  if (p.archived_at is not null) is distinct from p_archived then
    update public.creative_packages set archived_at=case when p_archived then now() else null end,
      archived_by=case when p_archived then actor else archived_by end,updated_at=now()
      where id=p_id;
    insert into app_private.creative_package_archive_history(package_id,archived,actor)
      values(p_id,p_archived,actor);
  end if;
  -- Keep the previous remover in archived_by on restore; history records both actors.
  -- State and original concept/folder approval actors/timestamps are never rewritten.
  return (select to_jsonb(r) from public.creative_package_readiness r where r.id=p_id);
end $$;
create function public.archive_creative_package(p_id uuid,p_archived boolean,p_actor uuid default null) returns jsonb
language sql set search_path='' as $$select app_private.archive_creative_package(p_id,p_archived,p_actor)$$;
revoke all on function app_private.archive_creative_package(uuid,boolean,uuid),public.archive_creative_package(uuid,boolean,uuid) from public,anon;
grant execute on function app_private.archive_creative_package(uuid,boolean,uuid),public.archive_creative_package(uuid,boolean,uuid) to authenticated,service_role;
