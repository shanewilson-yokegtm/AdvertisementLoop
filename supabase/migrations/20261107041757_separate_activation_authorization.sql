-- Additive gate over the existing ledger. Old launch grants authorize delivery-OFF publication only.
-- No tables, grants, adapters, routes or schedules are added. Apply before deploying the new worker code.
create function app_private.campaign_activation_current(p_campaign text, p_launch text, p_fingerprint text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select coalesce((select
    app_private.campaign_launch_current(p_campaign, p_launch, p_fingerprint)
    and r.state->'launch'->'activation'->>'launchId' = p_launch
    and r.state->'launch'->'activation'->>'fingerprint' = p_fingerprint
    and coalesce(r.state->'launch'->'activation'->>'id', '') <> ''
    and (r.state->'launch'->'activation'->>'expiresAt')::timestamptz > now()
    from public.campaign_records r where r.id = p_campaign), false)
$$;
revoke all on function app_private.campaign_activation_current(text,text,text) from public,anon,authenticated;
grant execute on function app_private.campaign_activation_current(text,text,text) to service_role;

-- A separate grant can be persisted only after every channel has a recorded build and matching paused readback.
-- Existing campaign_commit provides CAS, replay safety and an immutable event. Additional role checks are below.
create function app_private.campaign_activation_grant_gate()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare channel_plan jsonb; grant_value jsonb;
begin
  grant_value := new.state->'launch'->'activation';
  if grant_value is null or grant_value = 'null'::jsonb
    or grant_value is not distinct from old.state->'launch'->'activation' then return new; end if;
  if coalesce(app_private.role_of((grant_value->>'actor')::uuid), '') not in ('approver','admin') then
    raise exception 'approver permission required for activation' using errcode='42501';
  end if;
  if not app_private.campaign_launch_current(old.id, old.state->'launch'->>'id', old.state->'launch'->>'fingerprint')
    or new.state->'launch'->>'id' is distinct from old.state->'launch'->>'id'
    or grant_value->>'launchId' is distinct from old.state->'launch'->>'id'
    or grant_value->>'fingerprint' is distinct from old.state->'launch'->>'fingerprint'
    or coalesce(grant_value->>'id','') = ''
    or not coalesce((grant_value->>'expiresAt')::timestamptz > now(),false)
    or not coalesce((grant_value->>'expiresAt')::timestamptz <= (new.state->'launch'->>'expiresAt')::timestamptz,false)
    or jsonb_array_length(coalesce(new.state->'brief'->'channels', '[]'::jsonb)) = 0 then
    raise exception 'separate activation requires the current approved publication authorization' using errcode='40001';
  end if;
  for channel_plan in select * from jsonb_array_elements(new.state->'brief'->'channels') loop
    if not exists (select 1 from public.campaign_execution_steps s where s.campaign_id=new.id
      and s.launch_id=grant_value->>'launchId' and s.channel=channel_plan->>'channel'
      and s.step='build_paused' and s.status='succeeded' and s.platform_ids is not null and s.platform_ids <> '{}'::jsonb)
    or not exists (select 1 from public.campaign_execution_steps s where s.campaign_id=new.id
      and s.launch_id=grant_value->>'launchId' and s.channel=channel_plan->>'channel'
      and s.step='verify_paused' and s.status='succeeded' and s.receipt->>'matches'='true') then
      raise exception 'publish and verify every channel with delivery OFF before authorizing activation' using errcode='40001';
    end if;
  end loop;
  return new;
end $$;
revoke all on function app_private.campaign_activation_grant_gate() from public,anon,authenticated;
grant execute on function app_private.campaign_activation_grant_gate() to service_role;
create trigger campaign_activation_grant_gate before update on public.campaign_records
  for each row execute function app_private.campaign_activation_grant_gate();

-- Bind the grant to the authenticated command actor, including direct calls to campaign_commit.
create function app_private.campaign_activation_event_gate()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare grant_value jsonb; previous_grant jsonb;
begin
  grant_value := new.result->'launch'->'activation';
  if grant_value is null or grant_value='null'::jsonb then return new; end if;
  select result->'launch'->'activation' into previous_grant from public.campaign_events
    where campaign_id=new.campaign_id order by revision desc limit 1;
  if grant_value is not distinct from previous_grant then return new; end if;
  if new.kind <> 'authorize_activation' or grant_value->>'actor' is distinct from new.actor_id::text
    or coalesce(app_private.role_of(new.actor_id), '') not in ('approver','admin') then
    raise exception 'separate activation command from an approver is required' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function app_private.campaign_activation_event_gate() from public,anon,authenticated;
grant execute on function app_private.campaign_activation_event_gate() to service_role;
create trigger campaign_activation_event_gate before insert on public.campaign_events
  for each row execute function app_private.campaign_activation_event_gate();

-- Enforce the same boundary for older workers and direct step RPCs, including the pre-call evidence gate.
create function app_private.campaign_activation_step_gate()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare s public.campaign_execution_steps;
begin
  if tg_table_name = 'campaign_execution_steps' then
    if new.step <> 'activate' or new.status <> 'claimed' then return new; end if;
    s := new;
  else
    if new.to_status <> 'claimed' then return new; end if;
    select * into s from public.campaign_execution_steps where operation_id=new.operation_id;
    if s.step <> 'activate' then return new; end if;
  end if;
  perform 1 from public.campaign_records where id=s.campaign_id for share;
  if not app_private.campaign_activation_current(s.campaign_id, s.launch_id, s.plan_fingerprint) then
    raise exception 'separate explicit activation authorization required or expired' using errcode='40001';
  end if;
  return new;
end $$;
revoke all on function app_private.campaign_activation_step_gate() from public,anon,authenticated;
grant execute on function app_private.campaign_activation_step_gate() to service_role;
create trigger campaign_activation_step_gate before insert or update on public.campaign_execution_steps
  for each row execute function app_private.campaign_activation_step_gate();
create trigger campaign_activation_evidence_gate before insert on public.campaign_execution_log
  for each row execute function app_private.campaign_activation_step_gate();
