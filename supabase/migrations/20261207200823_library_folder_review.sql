-- The app verifies the stored files first. Record the exact reviewed set and
-- finalize its folder in one transaction, using the same campaign-readiness gate.
create function app_private.approve_creative_package_renditions(p_id uuid, p_versions jsonb, p_actor uuid)
returns public.creative_packages language plpgsql security definer set search_path='' as $$
declare
  actor uuid := app_private.actor(p_actor);
  folder public.creative_packages;
  actual jsonb;
  changed text;
begin
  if not app_private.is_server() or actor is null
    or app_private.role_rank(app_private.role_of(actor)) < app_private.role_rank('approver') then
    raise exception 'Approver permission required' using errcode='42501';
  end if;

  -- Match the asset-then-folder lock order used by concept production approval.
  perform 1 from public.assets a join public.versions v on v.asset_id=a.id
    where v.id in (select value from jsonb_each_text(p_versions))
    order by a.id for update of a;
  select * into strict folder from public.creative_packages where id=p_id for update;
  if folder.archived_at is not null or folder.concept_approved_at is null
    or folder.state not in ('production', 'approved') then
    raise exception 'This folder is unavailable for campaign asset approval' using errcode='40001';
  end if;

  select coalesce(jsonb_object_agg(format, version_id), '{}'::jsonb) into actual
    from public.creative_package_renditions where package_id=p_id;
  if actual is distinct from p_versions then
    select string_agg(f, ', ' order by f) into changed
      from unnest(array['square', 'feed45', 'vertical', 'reels']) f
      where actual->f is distinct from p_versions->f;
    raise exception 'Folder files changed (%). Open the folder again to review the current files.',
      coalesce(changed, 'renditions') using errcode='40001';
  end if;

  if folder.state='approved' then
    if cardinality(app_private.creative_package_blockers(p_id))=0 then return folder; end if;
    raise exception 'This approved folder needs attention. Check its saved files.' using errcode='40001';
  end if;

  perform 1 from public.reviews rv
    where rv.version_id in (select value from jsonb_each_text(actual))
    order by rv.version_id for update;
  -- Keep existing decisions and attribution, including explicit requests for changes.
  -- Any missing, invalid or changed file rolls back all newly written decisions.
  insert into public.reviews(version_id, status, reviewer)
    select r.version_id, 'approved', actor from public.creative_package_renditions r
    where r.package_id=p_id
    and not exists(select 1 from public.reviews rv where rv.version_id=r.version_id)
    order by r.version_id
    on conflict (version_id) do nothing;
  return app_private.approve_creative_package(p_id, actor);
end $$;

create function public.approve_creative_package_renditions(p_id uuid, p_versions jsonb, p_actor uuid)
returns public.creative_packages language sql set search_path='' as $$
  select app_private.approve_creative_package_renditions(p_id, p_versions, p_actor)
$$;

revoke all on function app_private.approve_creative_package_renditions(uuid,jsonb,uuid),
  public.approve_creative_package_renditions(uuid,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function app_private.approve_creative_package_renditions(uuid,jsonb,uuid),
  public.approve_creative_package_renditions(uuid,jsonb,uuid) to service_role;
