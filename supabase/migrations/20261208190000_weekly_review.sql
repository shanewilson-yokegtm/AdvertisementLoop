-- Weekly Review: one saved review per ad account, reporting week and campaign scope.
-- Reporting inputs and saved decisions only. Nothing here reads credentials or changes a platform object.
create table public.weekly_reviews (
  id text primary key check (id ~ '^wr_[a-f0-9]{24}$'),
  account_id text not null check (account_id ~ '^\d{3,40}$'),
  week_start date not null, scope_key text not null check (scope_key ~ '^[a-f0-9]{16}$'),
  revision integer not null check (revision > 0),
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  checked_at timestamptz not null default now(),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique(account_id, week_start, scope_key),
  check (state->>'id' = id and (state->>'revision')::integer = revision)
);
create index weekly_reviews_recent on public.weekly_reviews(account_id, week_start desc);
create table public.weekly_review_events (
  id uuid primary key default gen_random_uuid(), review_id text not null references public.weekly_reviews(id),
  revision integer not null, actor_id uuid not null references public.members(user_id),
  kind text not null check (kind in ('refresh','decide','brief','align','authorize','work')), request_key text not null, request_hash text not null,
  result jsonb not null, created_at timestamptz not null default now(),
  unique(review_id, revision), unique(review_id, request_key)
);
-- A saved input snapshot used only where a live read is not connected. Every row derived from one is labelled.
create table public.weekly_review_fixtures (
  review_id text not null check (review_id ~ '^wr_[a-f0-9]{24}$'),
  source text not null check (source in ('meta','signups','library','pages')),
  data jsonb not null check (jsonb_typeof(data) = 'object'), note text not null,
  captured_by uuid not null references public.members(user_id), captured_at timestamptz not null default now(),
  primary key(review_id, source)
);
do $$ declare t text;
begin
  foreach t in array array['weekly_reviews','weekly_review_events','weekly_review_fixtures'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    execute format('create policy weekly_review_member_read on public.%I for select to authenticated using (app_private.role_at_least(''viewer''))', t);
    execute format('create policy no_oauth_connector on public.%I as restrictive for all to anon, authenticated using ((nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb ->> ''client_id'') is null) with check ((nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb ->> ''client_id'') is null)', t);
  end loop;
end $$;

-- One atomic, version-checked write. The same request key returns the first result and writes nothing.
create function public.weekly_review_commit(
  p_review text, p_expected integer, p_actor uuid, p_kind text, p_key text, p_hash text,
  p_state jsonb, p_account text, p_week_start date, p_scope text
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare existing public.weekly_reviews; prior public.weekly_review_events;
begin
  if not app_private.is_server() then raise exception 'server only' using errcode='42501'; end if;
  if app_private.role_rank(app_private.role_of(p_actor)) < app_private.role_rank('creator') then raise exception 'creator permission required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_review, 0));
  select * into prior from public.weekly_review_events where review_id=p_review and request_key=p_key;
  if found then
    if prior.request_hash <> p_hash or prior.actor_id <> p_actor then raise exception 'conflict: request key already used for a different save' using errcode='40001'; end if;
    return jsonb_build_object('state',prior.result,'repeated',true);
  end if;
  select * into existing from public.weekly_reviews where id=p_review for update;
  if coalesce(existing.revision,0) <> p_expected then raise exception 'conflict: review changed; reload before saving' using errcode='40001'; end if;
  if (p_state->>'revision')::integer <> p_expected+1 or p_state->>'id' <> p_review then raise exception 'invalid revision or review' using errcode='22023'; end if;
  if existing.id is null then
    insert into public.weekly_reviews(id,account_id,week_start,scope_key,revision,state) values(p_review,p_account,p_week_start,p_scope,1,p_state);
  else
    if existing.account_id <> p_account or existing.week_start <> p_week_start or existing.scope_key <> p_scope then raise exception 'review identity is immutable' using errcode='22023'; end if;
    update public.weekly_reviews set revision=p_expected+1,state=p_state,updated_at=now(),checked_at=now() where id=p_review;
  end if;
  insert into public.weekly_review_events(review_id,revision,actor_id,kind,request_key,request_hash,result)
    values(p_review,p_expected+1,p_actor,p_kind,p_key,p_hash,p_state);
  return jsonb_build_object('state',p_state,'repeated',false);
end $$;
revoke all on function public.weekly_review_commit(text,integer,uuid,text,text,text,jsonb,text,date,text) from public,anon,authenticated;
grant execute on function public.weekly_review_commit(text,integer,uuid,text,text,text,jsonb,text,date,text) to service_role;

-- A refresh that found identical inputs records only that it looked. No revision, no event.
create function public.weekly_review_checked(p_review text) returns timestamptz language plpgsql security invoker set search_path = '' as $$
declare at timestamptz;
begin
  if not app_private.is_server() then raise exception 'server only' using errcode='42501'; end if;
  update public.weekly_reviews set checked_at=now() where id=p_review returning checked_at into at;
  return at;
end $$;
revoke all on function public.weekly_review_checked(text) from public,anon,authenticated;
grant execute on function public.weekly_review_checked(text) to service_role;

create function app_private.weekly_review_history_immutable() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'weekly review history is append-only' using errcode='42501'; end $$;
create trigger weekly_review_history_immutable before update or delete on public.weekly_review_events
  for each row execute function app_private.weekly_review_history_immutable();
