-- Native preparation -> Meta publication. No activation operation is represented in this journal.
create table public.campaign_publication_operations (
  id text primary key check (id ~ '^yp_[a-f0-9]{32}$'),
  campaign_id text not null references public.campaign_records(id), authorization_id text not null,
  fingerprint text not null, operation_key text not null, kind text not null check (kind in ('campaign','adset','image','video','creative','ad')),
  payload_hash text not null, payload jsonb not null,
  status text not null check (status in ('claimed','succeeded','failed','unknown')),
  worker_id text not null, claimed_at timestamptz not null default now(), lease_expires_at timestamptz not null,
  provider_id text, receipt jsonb, updated_at timestamptz not null default now(),
  unique(campaign_id,authorization_id,operation_key)
);
create table public.campaign_publication_events (
  id bigint generated always as identity primary key,
  operation_id text not null references public.campaign_publication_operations(id),
  campaign_id text not null references public.campaign_records(id),
  status text not null, actor_id uuid, evidence jsonb, created_at timestamptz not null default now()
);
create table public.campaign_publication_verifications (
  id bigint generated always as identity primary key,
  campaign_id text not null references public.campaign_records(id), authorization_id text not null,
  fingerprint text not null, evidence jsonb not null, created_at timestamptz not null default now()
);
do $$ declare t text; begin
  foreach t in array array['campaign_publication_operations','campaign_publication_events','campaign_publication_verifications'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('grant all on public.%I to service_role',t);
    execute format('create policy publication_member_read on public.%I for select to authenticated using (app_private.role_at_least(''viewer''))',t);
    execute format('create policy no_oauth_connector on public.%I as restrictive for all to anon,authenticated using ((nullif(current_setting(''request.jwt.claims'',true),'''')::jsonb->>''client_id'') is null) with check ((nullif(current_setting(''request.jwt.claims'',true),'''')::jsonb->>''client_id'') is null)',t);
    execute format('create trigger publication_no_delete before delete on public.%I for each row execute function app_private.campaign_history_immutable()',t);
  end loop;
end $$;
create trigger publication_events_immutable before update on public.campaign_publication_events for each row execute function app_private.campaign_history_immutable();
create trigger publication_verifications_immutable before update on public.campaign_publication_verifications for each row execute function app_private.campaign_history_immutable();
grant usage,select on sequence public.campaign_publication_events_id_seq,public.campaign_publication_verifications_id_seq to service_role;

create function app_private.publication_authorized(p_campaign text,p_authorization text,p_fingerprint text)
returns boolean language sql stable security invoker set search_path='' as $$
  select coalesce((select r.state->>'status'='draft'
    and r.state->'publicationAuthorization'->>'id'=p_authorization
    and r.state->'publicationAuthorization'->>'fingerprint'=p_fingerprint
    and r.state->'publicationAuthorization'->>'mode'='publish_paused'
    and (r.state->'publicationAuthorization'->>'expiresAt')::timestamptz>now()
    and app_private.role_of((r.state->'publicationAuthorization'->>'actor')::uuid) in ('approver','admin')
    from public.campaign_records r where r.id=p_campaign),false)
$$;
revoke all on function app_private.publication_authorized(text,text,text) from public,anon,authenticated;
grant execute on function app_private.publication_authorized(text,text,text) to service_role;

create function public.campaign_publication_claim(p_id text,p_campaign text,p_authorization text,p_fingerprint text,
  p_key text,p_kind text,p_payload_hash text,p_payload jsonb,p_worker text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.campaign_publication_operations; rec public.campaign_records;
begin
  if not app_private.is_server() then raise exception 'server only' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id,0));
  select * into rec from public.campaign_records where id=p_campaign for share;
  if not app_private.publication_authorized(p_campaign,p_authorization,p_fingerprint) then
    raise exception 'publication authorization missing, stale or expired' using errcode='40001';
  end if;
  if p_kind in ('campaign','adset','ad') and p_payload->>'status' is distinct from 'PAUSED' then
    raise exception 'delivery must be OFF' using errcode='22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(rec.state->'preparation'->'ads') ad,
      jsonb_array_elements(ad->'renditions') rendition
      left join public.versions v on v.id=rendition->>'versionId' and v.asset_id=rendition->>'assetId'
      left join public.assets a on a.id=v.asset_id
      left join public.reviews r on r.version_id=v.id
    where ad->>'disposition'='included' and (v.id is null or a.archived or v.file_path is null
      or v.render->>'state' is distinct from 'ready' or r.status is distinct from 'approved'
      or exists(select 1 from jsonb_array_elements(v.qa) check_item where check_item->>'status'='fail'))
  ) then raise exception 'selected exact creative is no longer approved and ready' using errcode='40001'; end if;
  if p_kind='campaign' and p_key<>'campaign' or p_kind='adset' and p_key<>'adset' then
    raise exception 'invalid hierarchy operation identity' using errcode='22023';
  end if;
  if p_kind='adset' and not exists(select 1 from public.campaign_publication_operations
    where campaign_id=p_campaign and authorization_id=p_authorization and kind='campaign' and status='succeeded'
      and provider_id=p_payload->>'campaign_id') then raise exception 'recorded parent campaign required' using errcode='40001'; end if;
  if p_kind='ad' and not exists(select 1 from public.campaign_publication_operations
    where campaign_id=p_campaign and authorization_id=p_authorization and kind='adset' and status='succeeded'
      and provider_id=p_payload->>'adset_id') then raise exception 'recorded parent ad set required' using errcode='40001'; end if;
  select * into s from public.campaign_publication_operations where id=p_id for update;
  if s.id is not null then
    if s.payload_hash<>p_payload_hash or s.fingerprint<>p_fingerprint or s.campaign_id<>p_campaign
      or s.authorization_id<>p_authorization or s.operation_key<>p_key or s.kind<>p_kind then
      raise exception 'publication operation payload conflict' using errcode='40001';
    end if;
    if s.status='claimed' and s.lease_expires_at<=now() then
      update public.campaign_publication_operations set status='unknown',updated_at=now() where id=p_id returning * into s;
      insert into public.campaign_publication_events(operation_id,campaign_id,status,evidence)
        values(p_id,p_campaign,'unknown','{"reason":"lease expired; no automatic retry"}');
    end if;
    return jsonb_build_object('claimed',false,'operation',to_jsonb(s));
  end if;
  insert into public.campaign_publication_operations(id,campaign_id,authorization_id,fingerprint,operation_key,kind,payload_hash,payload,status,worker_id,lease_expires_at)
    values(p_id,p_campaign,p_authorization,p_fingerprint,p_key,p_kind,p_payload_hash,p_payload,'claimed',p_worker,now()+interval '120 seconds') returning * into s;
  insert into public.campaign_publication_events(operation_id,campaign_id,status,evidence)
    values(p_id,p_campaign,'claimed',jsonb_build_object('payloadHash',p_payload_hash,'kind',p_kind));
  return jsonb_build_object('claimed',true,'operation',to_jsonb(s));
end $$;

create function public.campaign_publication_finish(p_id text,p_worker text,p_status text,p_provider text,p_receipt jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.campaign_publication_operations;
begin
  if not app_private.is_server() then raise exception 'server only' using errcode='42501'; end if;
  if p_status not in ('succeeded','failed','unknown') or p_receipt is null then raise exception 'invalid publication outcome' using errcode='22023'; end if;
  if p_status='succeeded' and coalesce(p_provider,'')='' then raise exception 'provider identity required' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id,0));
  select * into s from public.campaign_publication_operations where id=p_id for update;
  if s.status is distinct from 'claimed' or s.worker_id is distinct from p_worker then raise exception 'publication claim lost; reconcile' using errcode='40001'; end if;
  update public.campaign_publication_operations set status=p_status,provider_id=p_provider,receipt=p_receipt,updated_at=now() where id=p_id returning * into s;
  insert into public.campaign_publication_events(operation_id,campaign_id,status,evidence)
    values(p_id,s.campaign_id,p_status,p_receipt);
  return to_jsonb(s);
end $$;
revoke all on function public.campaign_publication_claim(text,text,text,text,text,text,text,jsonb,text) from public,anon,authenticated;
revoke all on function public.campaign_publication_finish(text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.campaign_publication_claim(text,text,text,text,text,text,text,jsonb,text) to service_role;
grant execute on function public.campaign_publication_finish(text,text,text,text,jsonb) to service_role;

create function public.campaign_publication_video_ready(p_id text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.campaign_publication_operations;
begin
  if not app_private.is_server() then raise exception 'server only' using errcode='42501'; end if;
  select * into s from public.campaign_publication_operations where id=p_id for update;
  if s.kind is distinct from 'video' or s.status is distinct from 'succeeded' then raise exception 'uploaded video required' using errcode='40001'; end if;
  update public.campaign_publication_operations set receipt=receipt||'{"videoReady":true}'::jsonb,updated_at=now() where id=p_id returning * into s;
  insert into public.campaign_publication_events(operation_id,campaign_id,status,evidence) values(p_id,s.campaign_id,'video_ready','{"observedReady":true}');
  return to_jsonb(s);
end $$;
revoke all on function public.campaign_publication_video_ready(text) from public,anon,authenticated;
grant execute on function public.campaign_publication_video_ready(text) to service_role;

create function public.campaign_publication_reconcile(p_id text,p_actor uuid,p_provider text,p_evidence jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.campaign_publication_operations;
begin
  if not app_private.is_server() or coalesce(app_private.role_of(p_actor),'') not in ('approver','admin') then
    raise exception 'approver permission required' using errcode='42501';
  end if;
  if coalesce(p_provider,'')='' or p_evidence->>'matches' is distinct from 'true'
    or p_evidence->>'source' is distinct from 'explicit_operator_reconciliation' then
    raise exception 'verified provider identity and explicit operator reconciliation required' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id,0));
  select * into s from public.campaign_publication_operations where id=p_id for update;
  if s.id is null or s.status not in ('unknown','claimed') or s.status='claimed' and s.lease_expires_at>now() then
    raise exception 'operation is not unknown or is held by a live claim' using errcode='40001';
  end if;
  update public.campaign_publication_operations set status='succeeded',provider_id=p_provider,receipt=p_evidence,updated_at=now() where id=p_id returning * into s;
  insert into public.campaign_publication_events(operation_id,campaign_id,status,actor_id,evidence)
    values(p_id,s.campaign_id,'reconciled',p_actor,p_evidence);
  return to_jsonb(s);
end $$;
revoke all on function public.campaign_publication_reconcile(text,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.campaign_publication_reconcile(text,uuid,text,jsonb) to service_role;

-- Once an effect exists or may exist, edits cannot orphan it or create another authorization for the same record.
create function app_private.publication_fence() returns trigger language plpgsql security invoker set search_path='' as $$
declare renewing boolean;
begin
  renewing := new.state->'preparation' is not distinct from old.state->'preparation'
    and new.state->'publicationProfile' is not distinct from old.state->'publicationProfile'
    and new.state->>'status' is not distinct from old.state->>'status'
    and new.state->'publicationAuthorization'->>'id'=old.state->'publicationAuthorization'->>'id'
    and new.state->'publicationAuthorization'->>'fingerprint'=old.state->'publicationAuthorization'->>'fingerprint'
    and new.state->'publicationAuthorization'->>'mode'='publish_paused'
    and (old.state->'publicationAuthorization'->>'expiresAt')::timestamptz<=now()
    and not exists(select 1 from public.campaign_publication_operations where campaign_id=new.id and status in ('claimed','unknown'));
  if (new.state->'preparation' is distinct from old.state->'preparation'
    or new.state->'publicationProfile' is distinct from old.state->'publicationProfile'
    or new.state->'publicationAuthorization' is distinct from old.state->'publicationAuthorization'
    or new.state->>'status' is distinct from old.state->>'status')
    and exists(select 1 from public.campaign_publication_operations where campaign_id=new.id and status in ('claimed','unknown','succeeded'))
    and not coalesce(renewing,false) then
    raise exception 'publication has external effects or unresolved operations; reconcile before changing the plan or authorization' using errcode='40001';
  end if;
  return new;
end $$;
revoke all on function app_private.publication_fence() from public,anon,authenticated;
grant execute on function app_private.publication_fence() to service_role;
create trigger publication_fence before update on public.campaign_records for each row execute function app_private.publication_fence();

create function app_private.publication_command_gate() returns trigger language plpgsql security invoker set search_path='' as $$
declare prior jsonb; grant_value jsonb;
begin
  select result into prior from public.campaign_events where campaign_id=new.campaign_id order by revision desc limit 1;
  if new.kind in ('authorize_publication','save_publication_profile') and coalesce(app_private.role_of(new.actor_id),'') not in ('approver','admin') then
    raise exception 'approver permission required' using errcode='42501';
  end if;
  grant_value:=new.result->'publicationAuthorization';
  if grant_value is not null and grant_value<>'null'::jsonb and grant_value is distinct from prior->'publicationAuthorization' then
    if new.kind<>'authorize_publication' or grant_value->>'actor' is distinct from new.actor_id::text
      or grant_value->>'mode' is distinct from 'publish_paused' then
      raise exception 'explicit delivery-OFF publication command required' using errcode='42501';
    end if;
  end if;
  if prior->'preparation'->'measurement' is not null and prior->'preparation'->'measurement'<>'null'::jsonb
    and (new.result->'preparation'->'measurement' is distinct from prior->'preparation'->'measurement'
      or new.result->'preparation'->>'primaryOutcome' is distinct from prior->'preparation'->>'primaryOutcome')
    and (new.kind<>'revise_measurement' or coalesce(length(trim(new.note)),0)=0) then
    raise exception 'explicit measurement revision with reason required' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function app_private.publication_command_gate() from public,anon,authenticated;
grant execute on function app_private.publication_command_gate() to service_role;
create trigger publication_command_gate before insert on public.campaign_events for each row execute function app_private.publication_command_gate();
