// No-network launch rehearsal: real local Postgres (PGlite) with every repository migration, the real executor and
// ledger functions, and an in-memory fake platform. Nothing here reaches a network or an ad account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { pgClient } from '../../supabase/tests/pgshim.mjs';

const root = path.resolve(import.meta.dirname, '../..'); const require = createRequire(import.meta.url); const cache = new Map();
function load(file) {
  file = path.resolve(root, file); if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} }; cache.set(file, module);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(id => {
    if (!id.startsWith('.')) return require(id);
    const resolved = path.resolve(path.dirname(file), id);
    for (const c of [resolved + '.ts', resolved + '.tsx', resolved + '.js']) if (existsSync(c)) return load(c);
    return require(resolved);
  }, module, module.exports); return module.exports;
}
const { handleCampaign } = load('src/lib/server/campaign-api.ts');
const { executeLaunch, executeActivation, reconcileStep, operationId } = load('src/lib/server/campaign-executor.ts');
const { DefiniteFailure, registeredAdapters } = load('src/lib/campaigns/adapters.ts');
const { digest } = load('src/lib/campaigns/playbook.ts');
const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'brief.fixture.json')));
const daysFromNow = days => new Date(Date.now() + days * 86400_000).toISOString();
Object.assign(fixture, { startsAt: daysFromNow(1), spendEndsAt: daysFromNow(15), analyzeAfter: daysFromNow(19) });
const CREATOR = '00000000-0000-0000-0000-000000000001', ADMIN = '00000000-0000-0000-0000-000000000003';
const creator = { user_id: CREATOR, role: 'creator', email: 'one@yokegtm.com', display_name: 'One' };
const admin = { ...creator, user_id: ADMIN, role: 'admin', email: 'admin@yokegtm.com' };

async function setup() {
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth,public to anon,authenticated,service_role; grant execute on function auth.uid() to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
  for (const f of readdirSync(path.join(root, 'supabase/migrations')).filter(x => x.endsWith('.sql')).sort())
    await db.exec(readFileSync(path.join(root, 'supabase/migrations', f), 'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm, ''));
  await db.exec(`insert into role_grants values('admin@yokegtm.com','admin');
    insert into auth.users(id,email) values('${CREATOR}','one@yokegtm.com'),('${ADMIN}','admin@yokegtm.com');
    insert into assets(id,concept_name,kind,format,created_by,owner_id) values('fixture-asset','Fixture','static','square','${CREATOR}','${CREATOR}');
    insert into versions(id,asset_id,version,file_path,width,height,render,created_by) values('fixture-asset_v1','fixture-asset',1,'fixture.png',1080,1080,'{"state":"ready"}','${CREATOR}');
    insert into reviews(version_id,status,reviewer) values('fixture-asset_v1','approved','${ADMIN}');`);
  const client = pgClient(db); const q = new URLSearchParams();
  const api = (a, m, p, b) => handleCampaign(client, a, m, p, b, q);
  const authorized = async key => {
    const { state } = await api(creator, 'POST', [], { title: 'Rehearsal ' + key, requestKey: 'create-' + key });
    const send = (a, rev, k, command) => api(a, 'POST', [state.id, 'commands'], { expectedRevision: rev, requestKey: k + '-' + key, command });
    const saved = await send(creator, 1, 'brief', { type: 'save_brief', brief: fixture });
    await send(admin, 2, 'approve', { type: 'approve', fingerprint: saved.fingerprint });
    const auth = await send(admin, 3, 'authorize', { type: 'authorize_launch', fingerprint: saved.fingerprint, personConfirmed: true });
    return { id: state.id, launch: auth.state.launch, fingerprint: saved.fingerprint, send };
  };
  const steps = async id => (await db.query(`select step,status,attempt from campaign_execution_steps where campaign_id='${id}' order by claimed_at,step`)).rows;
  return { db, client, api, authorized, steps };
}

/** In-memory platform keyed by operation id. `fault` hooks let a test inject crashes, hangs and rejections.
 * `inflight` models the provider's own view of requests that have not settled: while one is open, a lookup that
 * finds nothing is NOT terminal. */
function fakePlatform(fault = {}) {
  const ops = new Map(); const inflight = new Set(); const calls = { build: 0, verify: 0, activate: 0, reconcile: 0, preflight: 0 };
  const track = (op, p) => { inflight.add(op); return Promise.resolve(p).finally(() => inflight.delete(op)); };
  const adapter = {
    channel: fault.channel || 'meta',
    async preflight(plan) { calls.preflight++; if (fault.preflight) return fault.preflight(calls.preflight); return { ready: true, evidenceRefs: ['account:' + plan.accountId], blockers: [] }; },
    buildPaused(plan, op) {
      calls.build++;
      return track(op, fault.build ? fault.build(op, ops) : (ops.set(op, { state: 'paused', ids: { campaign: 'c-' + op.slice(3, 9) } }), { platformIds: ops.get(op).ids, receiptRef: 'build:' + op }));
    },
    async verifyPaused(ids, plan) {
      calls.verify++; if (fault.verify) return fault.verify(ids, calls.verify);
      return { matches: true, previewRefs: ['preview:' + ids.campaign], differences: [] };
    },
    activate(ids, authId, op) {
      calls.activate++;
      return track(op, fault.activate ? fault.activate(op, ops) : (ops.set(op, { state: 'active' }), { state: 'active', receiptRef: 'activate:' + op }));
    },
    // Activation is looked up on the built campaign: with no activation recorded it is still paused.
    async reconcile(op, step) {
      calls.reconcile++; const o = ops.get(op);
      const built = [...ops.values()].some(v => v.ids);
      return { state: o?.state ?? (step === 'activate' && built ? 'paused' : 'absent'), evidenceRefs: ['lookup:' + op], platformIds: o?.ids, terminalNoEffect: !o && !inflight.has(op) };
    },
    async observe() { throw new Error('not used'); },
  };
  return { adapter, ops, calls, inflight };
}
// Existing failure/recovery rehearsals explicitly model the second human instruction after paused publication.
// Boundary tests below call the two executor entry points directly, without this convenience helper.
const run = async (env, id, platform, extra = {}) => {
  const options = { db: env.client, campaignId: id, workerId: extra.workerId || 'worker-a', adapters: { meta: platform.adapter }, leaseSeconds: 60, stepTimeoutMs: 200, ...extra };
  const published = await executeLaunch(options);
  if (published.some(r => r.status !== 'paused')) return published;
  const current = await env.api(admin, 'GET', [id]);
  if (!current.state.launch.activation) await env.api(admin, 'POST', [id, 'commands'], {
    expectedRevision: current.state.revision, requestKey: 'separate-human-activation-' + current.state.launch.id,
    command: { type: 'authorize_activation', fingerprint: current.fingerprint, personConfirmed: true },
  });
  return executeActivation(options);
};

test('publishing never activates delivery under the publication authorization', async () => {
  const env = await setup();
  try {
    const c = await env.authorized('publish-only'); const p = fakePlatform();
    const [out] = await executeLaunch({ db: env.client, campaignId: c.id, workerId: 'publisher', adapters: { meta: p.adapter } });
    assert.equal(p.calls.activate, 0, 'publishing must stop before activation');
    assert.equal(out.status, 'paused');
    assert.deepEqual((await env.steps(c.id)).map(s => s.step), ['build_paused', 'verify_paused']);
  } finally { await env.db.close(); }
});

test('activation requires a separate approver command after paused publication, including at the SQL boundary', async () => {
  const env = await setup();
  try {
    const c = await env.authorized('separate-grant'); const p = fakePlatform();
    const options = { db: env.client, campaignId: c.id, workerId: 'separate-worker', adapters: { meta: p.adapter } };
    assert.match((await executeActivation(options))[0].detail, /Separate explicit activation/);
    assert.equal(p.calls.build, 0); assert.equal(p.calls.activate, 0);
    const command = { type: 'authorize_activation', fingerprint: c.fingerprint, personConfirmed: true };
    await assert.rejects(c.send(admin, 4, 'too-early', command), /publish and verify/i);
    assert.equal((await executeLaunch(options))[0].status, 'paused');
    const forced = await env.client.rpc('campaign_step_claim', {
      p_operation: operationId(c.launch.id, 'meta', 'activate'), p_campaign: c.id, p_launch: c.launch.id,
      p_channel: 'meta', p_step: 'activate', p_fingerprint: c.fingerprint, p_payload_hash: 'legacy-worker',
      p_before: {}, p_worker: 'old-worker', p_lease_seconds: 60,
    });
    assert.match(forced.error.message, /separate explicit activation/i);
    await assert.rejects(c.send(creator, 4, 'wrong-role', command), /approver/);
    await assert.rejects(c.send(admin, 4, 'not-confirmed', { ...command, personConfirmed: false }), /true/);
    await assert.rejects(c.send(admin, 4, 'wrong-plan', { ...command, fingerprint: 'stale' }), /exact approved/);
    // A service RPC cannot attribute a new grant to an approver while the command actor is a creator.
    const forged = (await env.api(admin, 'GET', [c.id])).state;
    forged.revision++;
    forged.launch.activation = { id: 'forged-grant', launchId: c.launch.id, fingerprint: c.fingerprint, actor: ADMIN,
      at: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const spoofed = await env.client.rpc('campaign_commit', { p_campaign: c.id, p_expected: 4, p_actor: CREATOR,
      p_kind: 'authorize_activation', p_key: 'spoofed-activation-actor', p_hash: 'forged', p_state: forged });
    assert.match(spoofed.error.message, /separate activation command from an approver/);
    assert.equal((await env.api(admin, 'GET', [c.id])).state.revision, 4);
    const granted = await c.send(admin, 4, 'human-activate', command);
    assert.equal(granted.state.launch.activation.launchId, c.launch.id);
    assert.equal(granted.state.launch.activation.actor, ADMIN);
    assert.equal((await c.send(admin, 4, 'human-activate', command)).repeated, true);
    // Publication remains delivery OFF even after activation authority exists.
    assert.equal((await executeLaunch(options))[0].status, 'paused'); assert.equal(p.calls.activate, 0);
    assert.equal((await executeActivation(options))[0].status, 'active'); assert.equal(p.calls.activate, 1);
    const observed = await executeLaunch(options);
    assert.equal(observed[0].status, 'active'); assert.match(observed[0].detail, /earlier activation receipt/);
    assert.equal(p.calls.activate, 1);
    const events = await env.api(admin, 'GET', [c.id, 'events']);
    assert.equal(events.items.filter(e => e.kind === 'authorize_activation').length, 1);
  } finally { await env.db.close(); }
});

test('a multi-channel campaign cannot receive activation authority until every paused build is verified', async () => {
  const env = await setup();
  try {
    const brief = structuredClone(fixture);
    brief.channels.push({ ...structuredClone(brief.channels[0]), channel: 'linkedin', accountId: 'linkedin-fixture' });
    brief.totalCeiling = brief.channels.reduce((n, p) => n + p.budget.ceiling, 0);
    const created = await env.api(creator, 'POST', [], { title: 'Two-channel fixture', requestKey: 'two-channel-create' });
    const id = created.state.id;
    const send = (rev, key, command) => env.api(admin, 'POST', [id, 'commands'], { expectedRevision: rev, requestKey: key, command });
    const saved = await send(1, 'two-channel-brief', { type: 'save_brief', brief });
    await send(2, 'two-channel-approve', { type: 'approve', fingerprint: saved.fingerprint });
    await send(3, 'two-channel-publish', { type: 'authorize_launch', fingerprint: saved.fingerprint, personConfirmed: true });
    const meta = fakePlatform(), linkedin = fakePlatform({ channel: 'linkedin' });
    const options = { db: env.client, campaignId: id, workerId: 'two-channel-worker' };
    const partial = await executeLaunch({ ...options, adapters: { meta: meta.adapter } });
    assert.deepEqual(partial.map(r => r.status), ['paused', 'blocked']);
    const command = { type: 'authorize_activation', fingerprint: saved.fingerprint, personConfirmed: true };
    await assert.rejects(send(4, 'two-channel-too-early', command), /linkedin: publish and verify/);
    const complete = await executeLaunch({ ...options, adapters: { meta: meta.adapter, linkedin: linkedin.adapter } });
    assert.deepEqual(complete.map(r => r.status), ['paused', 'paused']);
    assert.ok((await send(4, 'two-channel-human-activate', command)).state.launch.activation);
    assert.equal(meta.calls.activate, 0); assert.equal(linkedin.calls.activate, 0);
  } finally { await env.db.close(); }
});

test('database activation gate checks the separate grant expiry after a slow platform readback', async () => {
  const env = await setup();
  try {
    const c = await env.authorized('activation-db-expiry');
    const p = fakePlatform({ verify: async (ids, n) => {
      if (n === 2) await new Promise(r => setTimeout(r, 2100));
      return { matches: true, previewRefs: ['preview'], differences: [] };
    } });
    const options = { db: env.client, campaignId: c.id, workerId: 'slow-worker', adapters: { meta: p.adapter }, stepTimeoutMs: 5000 };
    await executeLaunch(options);
    await c.send(admin, 4, 'human-activate', { type: 'authorize_activation', fingerprint: c.fingerprint, personConfirmed: true });
    // Local fault injection only: the worker's clock lags behind the database clock.
    await env.db.exec(`update campaign_records set state=jsonb_set(state,'{launch,activation,expiresAt}',to_jsonb(to_char((now()+interval '2 seconds') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) where id='${c.id}'`);
    const [out] = await executeActivation({ ...options, now: () => new Date(Date.now() - 60_000) });
    assert.equal(out.status, 'blocked'); assert.match(out.detail, /Pre-call gate refused.*activation.*expired/);
    assert.equal(p.calls.activate, 0);
  } finally { await env.db.close(); }
});

test('expired activation grants fail closed without losing the paused campaign', async () => {
  const env = await setup();
  try {
    const c = await env.authorized('activation-expired'); const p = fakePlatform();
    const options = { db: env.client, campaignId: c.id, workerId: 'expiry-worker', adapters: { meta: p.adapter } };
    await executeLaunch(options);
    const granted = await c.send(admin, 4, 'human-activate', { type: 'authorize_activation', fingerprint: c.fingerprint, personConfirmed: true });
    const now = () => new Date(Date.parse(granted.state.launch.activation.expiresAt) + 1000);
    assert.match((await executeActivation({ ...options, now }))[0].detail, /expired/);
    assert.equal(p.calls.activate, 0);
    assert.equal((await executeLaunch({ ...options, now }))[0].status, 'paused');
    assert.equal(p.calls.build, 1);
  } finally { await env.db.close(); }
});

test('production wiring stays disconnected: no registered adapters and attempt_launch still blocks', async () => {
  const env = await setup();
  assert.deepEqual(Object.keys(registeredAdapters), []);
  const c = await env.authorized('prod');
  const [out] = await executeLaunch({ db: env.client, campaignId: c.id, workerId: 'w', adapters: registeredAdapters });
  assert.equal(out.status, 'blocked'); assert.match(out.detail, /not connected/);
  assert.equal((await c.send(creator, 4, 'attempt', { type: 'attempt_launch' })).state.status, 'launch_blocked');
  assert.deepEqual(await env.steps(c.id), []);
  await env.db.close();
});

test('separate publication and activation reuse receipts without repeating external effects', async () => {
  const env = await setup(); const c = await env.authorized('happy'); const p = fakePlatform();
  const [first] = await run(env, c.id, p);
  assert.equal(first.status, 'active');
  assert.deepEqual(await env.steps(c.id), [
    { step: 'build_paused', status: 'succeeded', attempt: 1 }, { step: 'verify_paused', status: 'succeeded', attempt: 1 }, { step: 'activate', status: 'succeeded', attempt: 1 }]);
  const [again] = await run(env, c.id, p, { workerId: 'worker-b' });
  assert.equal(again.status, 'active');
  // verify twice = recorded readback + fresh readback under the activation claim; preflight before build and activation.
  assert.equal(p.calls.build, 1); assert.equal(p.calls.verify, 2); assert.equal(p.calls.activate, 1);
  const row = (await env.db.query(`select before_state,payload_hash,receipt from campaign_execution_steps where operation_id='${operationId(c.launch.id, 'meta', 'activate')}'`)).rows[0];
  assert.equal(row.before_state.platform.state, 'paused'); assert.deepEqual(row.before_state.preflight.evidenceRefs, ['account:' + fixture.channels[0].accountId]); assert.match(row.payload_hash, /^[a-f0-9]{64}$/); assert.equal(row.receipt.state, 'active');
  assert.equal((await env.db.query(`select count(*)::int n from campaign_execution_log where campaign_id='${c.id}'`)).rows[0].n, 7);
  const readback = (await env.db.query(`select evidence from campaign_execution_log where operation_id='${operationId(c.launch.id, 'meta', 'activate')}' and from_status='claimed' and to_status='claimed'`)).rows;
  assert.equal(readback.length, 1); assert.equal(readback[0].evidence.preActivationReadback.matches, true);
  await env.db.close();
});

test('concurrent workers never duplicate a step', async () => {
  const env = await setup(); const c = await env.authorized('race');
  let release; const gate = new Promise(r => { release = r; });
  const p = fakePlatform({ build: async (op, ops) => { await gate; ops.set(op, { state: 'paused', ids: { campaign: 'c1' } }); return { platformIds: { campaign: 'c1' }, receiptRef: 'b' }; } });
  const a = run(env, c.id, p, { workerId: 'worker-a', stepTimeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 50));
  const [b] = await run(env, c.id, p, { workerId: 'worker-b' });
  assert.equal(b.status, 'in_progress');
  release(); assert.equal((await a)[0].status, 'active');
  assert.equal(p.calls.build, 1); assert.equal(p.calls.activate, 1);
  // Direct simultaneous claims on a fresh operation: exactly one wins.
  const c2 = await env.authorized('race2');
  const claim = w => env.client.rpc('campaign_step_claim', { p_operation: operationId(c2.launch.id, 'meta', 'build_paused'), p_campaign: c2.id, p_launch: c2.launch.id,
    p_channel: 'meta', p_step: 'build_paused', p_fingerprint: c2.fingerprint, p_payload_hash: 'h', p_before: { state: 'absent' }, p_worker: w, p_lease_seconds: 60 });
  const results = await Promise.all([claim('w1'), claim('w2'), claim('w3')]);
  assert.equal(results.filter(r => r.data?.claimed).length, 1);
  assert.equal((await env.db.query(`select count(*)::int n from campaign_execution_steps where campaign_id='${c2.id}'`)).rows[0].n, 1);
  // Same operation with a different intended payload is refused, not overwritten.
  const changed = await env.client.rpc('campaign_step_claim', { p_operation: operationId(c2.launch.id, 'meta', 'build_paused'), p_campaign: c2.id, p_launch: c2.launch.id,
    p_channel: 'meta', p_step: 'build_paused', p_fingerprint: c2.fingerprint, p_payload_hash: 'other', p_before: {}, p_worker: 'w4', p_lease_seconds: 60 });
  assert.match(changed.error.message, /different payload/);
  await env.db.close();
});

test('a crash after a possible effect becomes unknown and is reconciled, never blindly retried', async () => {
  const env = await setup(); const c = await env.authorized('crash');
  let crash = true;
  const p = fakePlatform({ build: async (op, ops) => {
    ops.set(op, { state: 'paused', ids: { campaign: 'c-crash' } }); // the platform applied it...
    if (crash) throw new Error('socket hang up');                  // ...but the response was lost
    return { platformIds: { campaign: 'c-crash' }, receiptRef: 'b' };
  } });
  assert.equal((await run(env, c.id, p))[0].status, 'needs_reconciliation');
  crash = false;
  assert.equal((await run(env, c.id, p))[0].status, 'needs_reconciliation'); // still refuses without reconciliation
  assert.equal(p.calls.build, 1);
  const op = operationId(c.launch.id, 'meta', 'build_paused');
  const rec = await reconcileStep({ db: env.client, workerId: 'reconciler' }, p.adapter, op);
  assert.equal(rec.status, 'succeeded'); assert.deepEqual(rec.platform_ids, { campaign: 'c-crash' });
  assert.equal((await run(env, c.id, p))[0].status, 'active');
  assert.equal(p.calls.build, 1); // the build was never repeated

  // A worker that died mid-claim (lease expired): becomes unknown; proven absent; then a second attempt runs.
  const c2 = await env.authorized('lease'); const p2 = fakePlatform(); const op2 = operationId(c2.launch.id, 'meta', 'build_paused');
  const plan = (await env.api(creator, 'GET', [c2.id])).deploymentPlan[0];
  await env.client.rpc('campaign_step_claim', { p_operation: op2, p_campaign: c2.id, p_launch: c2.launch.id, p_channel: 'meta', p_step: 'build_paused',
    p_fingerprint: c2.fingerprint, p_payload_hash: digest({ fingerprint: c2.fingerprint, channel: 'meta', step: 'build_paused', payload: plan }), p_before: { state: 'absent' }, p_worker: 'dead', p_lease_seconds: 60 });
  await env.db.exec(`update campaign_execution_steps set lease_expires_at = now() - interval '1 second' where operation_id='${op2}'`);
  assert.equal((await run(env, c2.id, p2))[0].status, 'needs_reconciliation');
  assert.equal((await env.steps(c2.id))[0].status, 'unknown'); assert.equal(p2.calls.build, 0);
  assert.equal((await reconcileStep({ db: env.client, workerId: 'r' }, p2.adapter, op2)).status, 'absent');
  assert.equal((await run(env, c2.id, p2))[0].status, 'active');
  assert.equal((await env.steps(c2.id))[0].attempt, 2);
  await env.db.close();
});

test('timeouts, partial activation and definite rejections are recorded as such', async () => {
  const env = await setup();
  const c = await env.authorized('hang');
  const hang = fakePlatform({ activate: () => new Promise(() => {}) });
  const [h] = await run(env, c.id, hang, { stepTimeoutMs: 30 });
  assert.equal(h.status, 'needs_reconciliation'); assert.equal(h.step, 'activate'); assert.match(h.detail, /timed out/);
  // Still paused right now, but the request is still open: that is not proof it cannot land. Stays unknown.
  assert.equal((await reconcileStep({ db: env.client, workerId: 'r' }, hang.adapter, h.operationId)).status, 'unknown');
  await assert.rejects(c.send(creator, 5, 'rebrief', { type: 'save_brief', brief: { ...fixture, offer: 'New' } }), /unresolved/);
  await assert.rejects(c.send(admin, 5, 'reapprove', { type: 'approve', fingerprint: c.fingerprint }), /unresolved/);
  const c2 = await env.authorized('partial');
  const partial = fakePlatform({ activate: async (op, ops) => { ops.set(op, { state: 'partial' }); return { state: 'partial', receiptRef: 'p' }; } });
  const [pt] = await run(env, c2.id, partial);
  assert.equal(pt.status, 'needs_reconciliation');
  assert.equal((await reconcileStep({ db: env.client, workerId: 'r' }, partial.adapter, pt.operationId)).status, 'unknown'); // ambiguous stays with a person
  assert.equal((await run(env, c2.id, partial))[0].status, 'needs_reconciliation'); assert.equal(partial.calls.activate, 1);
  const c3 = await env.authorized('reject');
  const reject = fakePlatform({ build: async () => { throw new DefiniteFailure('Invalid targeting', { code: 100 }); } });
  const [rj] = await run(env, c3.id, reject);
  assert.equal(rj.status, 'failed'); assert.equal((await env.steps(c3.id))[0].status, 'failed');
  assert.equal((await run(env, c3.id, reject))[0].status, 'failed'); assert.equal(reject.calls.build, 1);
  await env.db.close();
});

test('stale authorization, changed plans, unready assets and mismatched readback stop activation', async () => {
  const env = await setup();
  // Expired authorization: nothing is claimed or called.
  const c = await env.authorized('expired'); const p = fakePlatform();
  const [ex] = await run(env, c.id, p, { now: () => new Date(Date.parse(c.launch.expiresAt) + 1000) });
  assert.equal(ex.status, 'blocked'); assert.match(ex.detail, /expired/); assert.equal(p.calls.build, 0); assert.deepEqual(await env.steps(c.id), []);
  // Plan changed after the paused build: activation is refused by the worker and by the database.
  const c2 = await env.authorized('changed');
  const p2 = fakePlatform({ activate: async () => { throw new Error('should not activate'); } });
  await env.db.exec(`update reviews set status='changes' where version_id='fixture-asset_v1'`); // asset no longer approved
  assert.match((await run(env, c2.id, p2))[0].detail, /approved, ready/); assert.equal(p2.calls.build, 0);
  await env.db.exec(`update reviews set status='approved' where version_id='fixture-asset_v1'`);
  const p3 = fakePlatform({ verify: async () => ({ matches: false, previewRefs: [], differences: ['budget 120 != 100'] }) });
  const [mm] = await run(env, c2.id, p3);
  assert.equal(mm.status, 'blocked'); assert.match(mm.detail, /budget/); assert.equal(p3.calls.activate, 0);
  const forced = await env.client.rpc('campaign_step_claim', { p_operation: operationId(c2.launch.id, 'meta', 'activate'), p_campaign: c2.id, p_launch: c2.launch.id,
    p_channel: 'meta', p_step: 'activate', p_fingerprint: c2.fingerprint, p_payload_hash: 'x', p_before: {}, p_worker: 'w', p_lease_seconds: 60 });
  assert.match(forced.error.message, /did not match/);
  await c2.send(creator, 4, 'rebrief', { type: 'save_brief', brief: { ...fixture, offer: 'Changed offer' } });
  const [ch] = await run(env, c2.id, fakePlatform());
  assert.equal(ch.status, 'blocked'); assert.match(ch.detail, /Stale authorization/);
  const old = await env.client.rpc('campaign_step_claim', { p_operation: operationId(c2.launch.id, 'meta', 'activate'), p_campaign: c2.id, p_launch: c2.launch.id,
    p_channel: 'meta', p_step: 'activate', p_fingerprint: c2.fingerprint, p_payload_hash: 'x', p_before: {}, p_worker: 'w', p_lease_seconds: 60 });
  assert.match(old.error.message, /stale authorization/);
  assert.equal((await env.db.query(`select count(*)::int n from campaign_execution_steps where step='activate'`)).rows[0].n, 0);
  await env.db.close();
});

test('ledger is server-only and its history cannot be erased', async () => {
  const env = await setup(); const c = await env.authorized('perm'); await run(env, c.id, fakePlatform());
  await assert.rejects(env.db.exec(`delete from campaign_execution_steps`), /append-only/);
  await assert.rejects(env.db.exec(`update campaign_execution_log set to_status='forged'`), /append-only/);
  await env.db.exec(`select set_config('request.jwt.claims','{"sub":"${ADMIN}","role":"authenticated"}',false); set role authenticated;`);
  assert.equal((await env.db.query('select operation_id from campaign_execution_steps')).rows.length, 3);
  await assert.rejects(env.db.query(`select campaign_step_reconcile('x','w','applied','{}')`), /permission denied/);
  await assert.rejects(env.db.exec(`update campaign_execution_steps set status='succeeded'`), /permission denied/);
  await env.db.exec('reset role;');
  await env.db.close();
});

test('a late-landing request is not released by an early "not found"; no duplicate effect', async () => {
  const env = await setup(); const c = await env.authorized('late');
  let land;
  const p = fakePlatform({ build: (op, ops) => new Promise(r => { land = () => { ops.set(op, { state: 'paused', ids: { campaign: 'c-late' } }); r({ platformIds: { campaign: 'c-late' }, receiptRef: 'b' }); }; }) });
  const [t] = await run(env, c.id, p, { stepTimeoutMs: 30 });
  assert.equal(t.status, 'needs_reconciliation'); assert.match(t.detail, /timed out/);
  const early = await reconcileStep({ db: env.client, workerId: 'r' }, p.adapter, t.operationId);
  assert.equal(early.status, 'unknown'); // nothing found yet, but the request is still open
  assert.equal((await run(env, c.id, p))[0].status, 'needs_reconciliation');
  // The database also refuses an "absent" release without authoritative evidence.
  const forced = await env.client.rpc('campaign_step_reconcile', { p_operation: t.operationId, p_worker: 'x', p_finding: 'absent', p_evidence: { state: 'absent' } });
  assert.match(forced.error.message, /terminal no-effect/);
  land(); await new Promise(r => setTimeout(r, 10)); // the old request lands after the timeout
  assert.equal((await reconcileStep({ db: env.client, workerId: 'r' }, p.adapter, t.operationId)).status, 'succeeded');
  assert.equal((await run(env, c.id, p))[0].status, 'active');
  assert.equal(p.calls.build, 1); assert.equal([...p.ops.values()].filter(v => v.ids).length, 1);
  const log = (await env.db.query(`select to_status, evidence->>'basis' basis from campaign_execution_log where operation_id='${t.operationId}' order by id`)).rows;
  assert.deepEqual(log.map(r => r.to_status), ['claimed', 'unknown', 'unknown', 'succeeded']);
  await env.db.close();
});

test('preflight gates the build and the activation; fresh readback drift blocks activation', async () => {
  const env = await setup();
  const c = await env.authorized('preflight');
  const notReady = fakePlatform({ preflight: () => ({ ready: false, evidenceRefs: [], blockers: ['Pixel not verified'] }) });
  const [nr] = await run(env, c.id, notReady);
  assert.equal(nr.status, 'blocked'); assert.match(nr.detail, /Pixel not verified/); assert.equal(notReady.calls.build, 0); assert.deepEqual(await env.steps(c.id), []);
  const noEvidence = fakePlatform({ preflight: () => ({ ready: true, evidenceRefs: [], blockers: [] }) });
  assert.match((await run(env, c.id, noEvidence))[0].detail, /no account evidence/);
  const lateFail = fakePlatform({ preflight: n => n === 1 ? { ready: true, evidenceRefs: ['acct'], blockers: [] } : { ready: false, evidenceRefs: ['acct'], blockers: ['Role revoked'] } });
  const [lf] = await run(env, c.id, lateFail);
  assert.equal(lf.status, 'blocked'); assert.match(lf.detail, /before activation.*Role revoked/); assert.equal(lateFail.calls.activate, 0);
  assert.equal((await env.db.query(`select count(*)::int n from campaign_execution_steps where campaign_id='${c.id}' and step='activate'`)).rows[0].n, 0);

  // A colleague edits the paused campaign after the recorded readback: the fresh readback under the claim catches it.
  const c2 = await env.authorized('drift');
  const drift = fakePlatform({ verify: (ids, n) => n === 1 ? { matches: true, previewRefs: ['p'], differences: [] } : { matches: false, previewRefs: ['p2'], differences: ['daily budget 500 != 100 (edited by colleague)'] } });
  const [d] = await run(env, c2.id, drift);
  assert.equal(d.status, 'blocked'); assert.equal(d.step, 'activate'); assert.match(d.detail, /drifted.*500/); assert.equal(drift.calls.activate, 0);
  const act = (await env.db.query(`select status, receipt from campaign_execution_steps where operation_id='${d.operationId}'`)).rows[0];
  assert.equal(act.status, 'blocked'); assert.equal(act.receipt.preActivationReadback.matches, false);
  const ev = (await env.db.query(`select evidence from campaign_execution_log where operation_id='${d.operationId}' and to_status='claimed' and from_status='claimed'`)).rows;
  assert.equal(ev[0].evidence.preActivationReadback.differences[0], 'daily budget 500 != 100 (edited by colleague)');
  assert.equal((await run(env, c2.id, fakePlatform()))[0].status, 'blocked'); // a blocked activation is not silently retried
  await env.db.close();
});

test('reconcile is bound to the recorded channel', async () => {
  const env = await setup(); const c = await env.authorized('channel');
  const p = fakePlatform({ build: async () => { throw new Error('reset'); } });
  const [u] = await run(env, c.id, p);
  const linkedin = fakePlatform({ channel: 'linkedin' });
  await assert.rejects(reconcileStep({ db: env.client, workerId: 'r' }, linkedin.adapter, u.operationId), /linkedin cannot reconcile a meta/);
  assert.equal(linkedin.calls.reconcile, 0);
  assert.equal((await env.steps(c.id))[0].status, 'unknown');
  await env.db.close();
});

test('memo or authorization changes are fenced while a step is in flight, unknown, or the campaign is live', async () => {
  const env = await setup(); const c = await env.authorized('fence');
  const attempts = [];
  const p = fakePlatform({ build: async (op, ops) => {
    // Claim is recorded; the external call has not happened yet. Colleagues try to change the plan right now.
    attempts.push(await c.send(creator, 4, 'midbrief', { type: 'save_brief', brief: { ...fixture, offer: 'Mid-flight' } }).then(() => 'saved', e => e.message));
    attempts.push(await c.send(admin, 4, 'midauth', { type: 'approve', fingerprint: c.fingerprint }).then(() => 'saved', e => e.message));
    ops.set(op, { state: 'paused', ids: { campaign: 'c-f' } }); return { platformIds: { campaign: 'c-f' }, receiptRef: 'b' };
  } });
  const [out] = await run(env, c.id, p, { stepTimeoutMs: 5000 });
  assert.equal(out.status, 'active');
  assert.equal(attempts.length, 2); for (const a of attempts) assert.match(a, /unresolved/);
  // Live: a renewed plan/authorization would start a second launch, so it is refused.
  await assert.rejects(c.send(creator, 5, 'livebrief', { type: 'save_brief', brief: { ...fixture, offer: 'After launch' } }), /campaign is live/);
  assert.equal((await env.api(creator, 'GET', [c.id])).state.revision, 5);
  await env.db.close();
});

test('expiry or asset revocation during the fresh readback stops activation', async () => {
  const env = await setup();
  // Authorization expires while the readback is in progress (worker clock).
  const c = await env.authorized('slowexpiry');
  let clock = Date.now();
  const slow = fakePlatform({ verify: (ids, n) => { if (n === 2) clock = Date.parse(c.launch.expiresAt) + 1000; return { matches: true, previewRefs: ['p'], differences: [] }; } });
  const [ex] = await run(env, c.id, slow, { now: () => new Date(clock) });
  assert.equal(ex.status, 'blocked'); assert.equal(ex.step, 'activate'); assert.match(ex.detail, /expired/); assert.equal(slow.calls.activate, 0);
  assert.equal((await env.db.query(`select status from campaign_execution_steps where operation_id='${ex.operationId}'`)).rows[0].status, 'blocked');
  // Asset approval revoked while the readback is in progress.
  const c2 = await env.authorized('revoke');
  const revoke = fakePlatform({ verify: async (ids, n) => { if (n === 2) await env.db.exec(`update reviews set status='changes' where version_id='fixture-asset_v1'`); return { matches: true, previewRefs: ['p'], differences: [] }; } });
  const [rv] = await run(env, c2.id, revoke);
  assert.equal(rv.status, 'blocked'); assert.match(rv.detail, /approved, ready/); assert.equal(revoke.calls.activate, 0);
  await env.db.exec(`update reviews set status='approved' where version_id='fixture-asset_v1'`);
  // Database-level gate: the authorization expires (database clock) after the worker's own recheck.
  const c3 = await env.authorized('dbexpiry');
  // Worker clock says valid; the stored authorization is already expired in the database.
  await env.db.exec(`set session_replication_role = replica; update campaign_records set state = jsonb_set(state, '{launch,expiresAt}', to_jsonb(to_char((now() + interval '3 seconds') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) where id='${c3.id}'; set session_replication_role = origin;`);
  const p3 = fakePlatform({ verify: async (ids, n) => { if (n === 2) await new Promise(r => setTimeout(r, 3100)); return { matches: true, previewRefs: ['p'], differences: [] }; } });
  const [db] = await run(env, c3.id, p3, { now: () => new Date(Date.now() - 60_000), stepTimeoutMs: 5000 });
  assert.equal(db.status, 'blocked'); assert.match(db.detail, /Pre-call gate refused.*stale authorization/); assert.equal(p3.calls.activate, 0);
  await env.db.close();
});

test('the fence covers the whole launch authorization, not only its id', async () => {
  const env = await setup(); const c = await env.authorized('fullfence');
  const p = fakePlatform({ build: async () => { throw new Error('reset'); } }); // leaves the build unknown
  await run(env, c.id, p);
  await assert.rejects(c.send(creator, 4, 'attempt', { type: 'attempt_launch' }), /unresolved/); // would rewrite launch.status
  await assert.rejects(env.db.exec(`update campaign_records set state = jsonb_set(state, '{launch,expiresAt}', '"2099-01-01T00:00:00Z"') where id='${c.id}'`), /unresolved/);
  await c.send(creator, 4, 'notes', { type: 'save_notes', notes: 'Waiting on reconciliation' }); // unrelated edits still work
  await env.db.close();
});
