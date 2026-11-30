-- Recover the exact original project without changing an immutable creative version or making a new ad.
-- One attachment per version: a conflicting replacement requires human investigation, never a silent overwrite.
create table public.version_sources (
  version_id text primary key references public.versions(id),
  editable_path text not null check (length(editable_path) between 3 and 300),
  attached_by uuid not null references public.members(user_id),
  note text not null check (length(btrim(note)) between 1 and 1000),
  created_at timestamptz not null default now()
);
alter table public.version_sources enable row level security;
revoke all on public.version_sources from public, anon, authenticated, service_role;
grant select on public.version_sources to authenticated;
grant select, insert on public.version_sources to service_role;
create policy version_sources_member_read on public.version_sources for select to authenticated
  using (app_private.role_at_least('viewer'));
create policy no_oauth_connector on public.version_sources as restrictive for all to anon, authenticated
  using (app_private.oauth_client_id() is null) with check (app_private.oauth_client_id() is null);
create trigger version_sources_immutable before update or delete on public.version_sources
  for each row execute function app_private.forbid_mutation();
