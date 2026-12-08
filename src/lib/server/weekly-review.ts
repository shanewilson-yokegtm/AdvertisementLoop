/** Weekly Review service. The browser route, the personal-token API and the Claude connector all call `handleWeeklyReview`
 * as the signed-in member, so every surface opens the same saved review and passes the same revision check. */
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, atLeast, dbError, type Actor } from './api';
import { digest } from '../campaigns/playbook';
import { MetaReportingError } from './meta-reporting';
import { handleRun } from './weekly-review-run';
import { checkPages, readLibrary, readMetaWeek, readSignupTracker, trackerConfig } from './weekly-review-sources';
import { ACTIONS, SOURCE_LABELS } from '../weekly-review/labels';
import { compact, derive, diffInputs, emptyReview, inputsHash, reviewId, reviewWeek, scopeKey,
  type Decision, type Inputs, type LibraryInput, type MetaInput, type PagesInput, type ReviewKey, type ReviewState, type ScopeCampaign, type SignupInput, type SourceKey, type SourceStatus } from '../weekly-review/model';

export type ReviewReaders = { meta: ((key: ReviewKey) => Promise<MetaInput>) | null; signups: ((key: ReviewKey) => Promise<SignupInput>) | null;
  library: (() => Promise<LibraryInput>) | null; pages: ((urls: string[]) => Promise<PagesInput>) | null };
export type ReviewDeps = { now?: () => Date; env?: Record<string, string | undefined>; fetcher?: typeof fetch; readers?: Partial<ReviewReaders>; appUrl?: string };

const unwrap = <T>(r: { data: T; error: any }): T => { if (r.error) throw dbError(r.error); return r.data; };
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const adId = z.string().regex(/^\d{6,40}$/);
const groupSchema = z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), name: z.string().trim().min(1).max(80), role: z.enum(['winners', 'experiments']),
  campaignId: adId.nullable().default(null), adSetId: adId.nullable().default(null),
  budget: z.object({ level: z.literal('adset'), type: z.enum(['lifetime', 'daily']), amountMinor: z.number().int().positive().max(1_000_000_000), currency: z.enum(['CAD', 'USD', 'EUR', 'GBP']) }).strict().nullable() }).strict();
export const saveSchema = z.object({
  compact: z.boolean().optional(),
  week: day.optional(), expectedRevision: z.number().int().positive(), requestKey: z.string().min(8).max(120),
  decisions: z.array(z.object({ adId, action: z.enum(ACTIONS).nullable(), rationale: z.string().trim().max(2000).default(''), variable: z.string().trim().max(200).nullable().default(null),
    revisitOn: day.nullable().default(null), groupKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).nullable().default(null) }).strict()).max(100).default([]),
  plan: z.object({ label: z.string().trim().min(1).max(120), groups: z.array(groupSchema).min(1).max(8) }).strict().optional(),
  identities: z.array(z.object({ adId, folderId: z.string().uuid().nullable(), note: z.string().trim().min(3).max(500) }).strict()).max(50).default([]),
  copies: z.array(z.object({ adId, originalAdId: adId, note: z.string().trim().min(3).max(500) }).strict()).max(50).default([]),
}).strict();
export type SaveInput = z.input<typeof saveSchema>;

export function reviewConfig(env: Record<string, string | undefined>) {
  const accountId = (env.WEEKLY_REVIEW_ACCOUNT_ID || env.META_AD_ACCOUNT_ID || '').replace(/^act_/, '');
  const scope: ScopeCampaign[] = (env.WEEKLY_REVIEW_SCOPE || '').split(',').map(s => s.trim()).filter(Boolean).map(s => { const [id, role = 'source'] = s.split(':'); return { id, role: role as ScopeCampaign['role'] }; });
  if (!/^\d{3,40}$/.test(accountId) || !scope.length || scope.some(s => !/^\d{6,40}$/.test(s.id) || !['source', 'experiments', 'winners'].includes(s.role)))
    throw new ApiError(503, 'not_configured', 'Weekly Review needs WEEKLY_REVIEW_SCOPE (campaignId:role, comma separated) and the reporting account ID on the server.');
  return { accountId, scope, timezone: env.WEEKLY_REVIEW_TIMEZONE || env.META_ACCOUNT_TIMEZONE || 'America/Vancouver' };
}
function readersFor(db: SupabaseClient, deps: ReviewDeps, now: Date): ReviewReaders {
  const env = deps.env || process.env; const fetcher = deps.fetcher || fetch; const tracker = trackerConfig(env);
  const meta = env.META_ACCESS_TOKEN && env.META_API_VERSION && env.META_AD_ACCOUNT_ID
    ? { token: env.META_ACCESS_TOKEN, accountId: env.META_AD_ACCOUNT_ID.replace(/^act_/, ''), version: env.META_API_VERSION, yokeFormFillConversionId: env.META_YOKE_FORMFILL_CONVERSION_ID } : null;
  const hosts = (env.WEEKLY_REVIEW_PAGE_HOSTS || 'yokegtm.com').split(',').map(h => h.trim()).filter(Boolean);
  return { meta: meta ? key => readMetaWeek(meta, key, now, fetcher) : null, signups: tracker ? key => readSignupTracker(tracker, key, now, fetcher) : null,
    library: () => readLibrary(db, now), pages: urls => checkPages(urls, hosts, now, fetcher), ...deps.readers };
}
export function keyFor(deps: ReviewDeps, week: string | null | undefined, now: Date): ReviewKey {
  const config = reviewConfig(deps.env || process.env);
  try { return { accountId: config.accountId, timezone: config.timezone, scope: config.scope, ...reviewWeek(now, config.timezone, week) }; }
  catch (e) { throw new ApiError(400, 'invalid', (e as Error).message); }
}
export async function load(db: SupabaseClient, key: ReviewKey, now: Date) {
  const row: any = unwrap(await db.from('weekly_reviews').select('state,checked_at').eq('id', reviewId(key)).maybeSingle());
  // Re-derive on read so "ended" and blockers reflect the clock even when no input changed.
  return { state: row?.state ? derive(row.state as ReviewState, now.toISOString()) : null, checkedAt: row?.checked_at ? new Date(row.checked_at).toISOString() : null };
}
export const commit = async (db: SupabaseClient, actor: Actor, state: ReviewState, expected: number, kind: 'refresh' | 'decide' | 'brief' | 'align' | 'authorize' | 'work', requestKey: string, hash: string) =>
  unwrap(await db.rpc('weekly_review_commit', { p_review: state.id, p_expected: expected, p_actor: actor.user_id, p_kind: kind, p_key: requestKey, p_hash: hash, p_state: state,
    p_account: state.key.accountId, p_week_start: state.key.weekStart, p_scope: scopeKey(state.key.scope) })) as unknown as { state: ReviewState; repeated: boolean };

/** Re-read every input. A failed or unconnected source keeps its last successful snapshot and says how old it is.
 * Identical inputs write nothing, so refreshing twice can never produce a second review or a duplicate action. */
export async function refreshReview(db: SupabaseClient, actor: Actor, key: ReviewKey, deps: ReviewDeps = {}, attempt = 0): Promise<{ review: ReviewState; checkedAt: string | null; unchanged: boolean }> {
  const now = (deps.now || (() => new Date()))(); const stamp = now.toISOString(); const readers = readersFor(db, deps, now);
  const saved = await load(db, key, now); const state = saved.state || emptyReview(key);
  const fixtures = new Map<string, any>((unwrap(await db.from('weekly_review_fixtures').select('source,data,note,captured_at').eq('review_id', state.id)) as any[] || []).map(f => [f.source, f]));
  const inputs: Inputs = { ...state.inputs }; const sources: SourceStatus[] = [];
  const read = async <K extends SourceKey>(source: K, reader: (() => Promise<NonNullable<Inputs[K]>>) | null) => {
    const base = { key: source, label: SOURCE_LABELS[source], attemptedAt: stamp };
    const previous = state.inputs[source]; const fixture = fixtures.get(source);
    if (reader) {
      try { const value = await reader(); inputs[source] = value as Inputs[K]; sources.push({ ...base, mode: value.mode, status: 'ok', asOf: value.asOf, detail: source === 'signups' ? `${(value as SignupInput).fitRule}${(value as SignupInput).lastSync ? ` · tracker sync ${(value as SignupInput).lastSync}` : ''}` : null, error: null }); return; }
      catch (e) { if (previous || !fixture) { sources.push({ ...base, mode: previous?.mode || null, status: 'failed', asOf: previous?.asOf || null, detail: previous ? 'Showing last successful snapshot' : null,
        error: e instanceof MetaReportingError ? e.message : e instanceof Error && e.message.length < 200 ? e.message : 'Read failed.' }); return; } }
    }
    if (fixture) { const value = { ...fixture.data, mode: 'fixture', asOf: new Date(fixture.captured_at).toISOString() }; inputs[source] = value;
      sources.push({ ...base, mode: 'fixture', status: 'ok', asOf: value.asOf, detail: `${fixture.note}${source === 'signups' && value.fitRule ? ` · ${value.fitRule}` : ''}`, error: null }); return; }
    sources.push({ ...base, mode: previous?.mode || null, status: 'not_connected', asOf: previous?.asOf || null, detail: previous ? 'Showing last successful snapshot' : 'No live read or saved snapshot', error: null });
  };
  await Promise.all([read('meta', readers.meta ? () => readers.meta!(key) : null), read('signups', readers.signups ? () => readers.signups!(key) : null), read('library', readers.library)]);
  const urls = (inputs.meta?.ads || []).filter(a => a.spend > 0 && a.landingUrl).map(a => a.landingUrl!);
  await read('pages', readers.pages ? () => readers.pages!(urls) : null);
  const order: SourceKey[] = ['meta', 'signups', 'library', 'pages']; sources.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));

  const hash = inputsHash(inputs); const signature = digest(sources.map(s => [s.key, s.mode, s.status, s.error, s.detail]));
  const before = digest(state.sources.map(s => [s.key, s.mode, s.status, s.error, s.detail]));
  if (state.revision > 0 && hash === state.inputsHash && signature === before) {
    const checkedAt = atLeast(actor, 'creator') ? new Date(unwrap(await db.rpc('weekly_review_checked', { p_review: state.id })) as unknown as string).toISOString() : saved.checkedAt;
    return { review: state, checkedAt, unchanged: true };
  }
  if (!atLeast(actor, 'creator')) return { review: state, checkedAt: saved.checkedAt, unchanged: true };
  const changed = hash !== state.inputsHash; let carried = state;
  if (state.revision === 0) {
    // A new week starts from last week's verified identities and shows the decisions already made there.
    const prior: any[] = unwrap(await db.from('weekly_reviews').select('state,week_start').eq('account_id', key.accountId).eq('scope_key', scopeKey(key.scope)).order('week_start', { ascending: false }).limit(12)) as any[] || [];
    const last = prior.map(r => r.state as ReviewState).find(s => s.key.weekStart < key.weekStart);
    if (last) carried = { ...state, identities: last.identities, copies: last.copies,
      previous: { id: last.id, weekStart: last.key.weekStart, decisions: last.decisions.map(d => ({ adId: d.adId, name: last.candidates.find(c => c.key === d.adId)?.name || d.adId, action: d.action, rationale: d.rationale, revisitOn: d.revisitOn })) } };
  }
  const next = derive({ ...carried, revision: state.revision + 1, inputs, inputsHash: hash, sources, cutoff: changed ? stamp : state.cutoff,
    changes: changed ? diffInputs(state.inputs, inputs, inputs.meta?.account.currency || state.currency) : state.changes, changesSince: changed ? state.cutoff : state.changesSince }, stamp);
  try {
    const result = await commit(db, actor, next, state.revision, 'refresh', `refresh:${hash.slice(0, 32)}:${signature.slice(0, 16)}:${state.revision}`, digest({ actor: actor.user_id, hash, signature }));
    return { review: result.state, checkedAt: stamp, unchanged: false };
  } catch (e) {
    // Someone saved a decision while inputs were loading. Their save wins; merge the fresh inputs onto it once.
    if (e instanceof ApiError && e.status === 409 && attempt < 2) return refreshReview(db, actor, key, deps, attempt + 1);
    throw e;
  }
}

/** Save accepted choices, the lineup, verified identities and copy links against the revision the person was looking at. */
export async function saveReview(db: SupabaseClient, actor: Actor, body: unknown, deps: ReviewDeps = {}) {
  if (!atLeast(actor, 'creator')) throw new ApiError(403, 'forbidden', 'Creators save review decisions.');
  const input = saveSchema.parse(body); const now = (deps.now || (() => new Date()))(); const stamp = now.toISOString();
  const key = keyFor(deps, input.week, now); const { state } = await load(db, key, now);
  if (!state) throw new ApiError(409, 'conflict', 'This week has no saved review yet. Open it once before saving decisions.');
  const hash = digest({ actor: actor.user_id, input: { ...input, requestKey: undefined, compact: undefined } });
  const prior: any = unwrap(await db.from('weekly_review_events').select('request_hash,actor_id,result').eq('review_id', state.id).eq('request_key', input.requestKey).maybeSingle());
  if (prior) { if (prior.request_hash !== hash || prior.actor_id !== actor.user_id) throw new ApiError(409, 'conflict', 'Request key already used for a different save'); return { review: prior.result as ReviewState, repeated: true }; }
  if (input.expectedRevision !== state.revision) throw new ApiError(409, 'conflict', `Review changed (now revision ${state.revision}); reload before saving`);
  const who = { userId: actor.user_id, name: actor.display_name };
  const ads = new Map((state.inputs.meta?.ads || []).map(a => [a.adId, a])); const folders = new Map((state.inputs.library?.folders || []).map(f => [f.id, f]));
  let identities = state.identities, copies = state.copies;
  for (const i of input.identities) {
    const ad = ads.get(i.adId); if (!ad) throw new ApiError(422, 'unknown_ad', `Meta ad ${i.adId} is not in this review.`);
    identities = identities.filter(x => x.adId !== i.adId); if (!i.folderId) continue;
    const folder = folders.get(i.folderId); if (!folder) throw new ApiError(422, 'unknown_folder', `Library folder ${i.folderId} is not in this review's Library snapshot.`);
    if (folder.state !== 'approved') throw new ApiError(422, 'not_approved', `"${folder.name}" is not an approved folder.`);
    if ((ad.format === 'video' && folder.kind !== 'motion') || (ad.format === 'static' && folder.kind !== 'static')) throw new ApiError(422, 'format_mismatch', `Meta ad ${i.adId} is ${ad.format}; "${folder.name}" is ${folder.kind}.`);
    identities = [...identities, { adId: i.adId, folderId: i.folderId, verifiedBy: who, verifiedAt: stamp, note: i.note }];
  }
  for (const c of input.copies) {
    if (!ads.has(c.adId) || !ads.has(c.originalAdId) || c.adId === c.originalAdId) throw new ApiError(422, 'unknown_ad', 'A copy link needs two different Meta ads from this review.');
    copies = [...copies.filter(x => x.adId !== c.adId), { adId: c.adId, originalAdId: c.originalAdId, verifiedBy: who, verifiedAt: stamp, note: c.note }];
  }
  const plan = input.plan ? input.plan as ReviewState['plan'] : state.plan;
  if (input.plan && new Set(plan.groups.map(g => g.key)).size !== plan.groups.length) throw new ApiError(422, 'invalid', 'Each lineup group needs its own key.');
  // Derive once with the new identities so each saved decision records the exact objects it was made about.
  const staged = derive({ ...state, identities, copies, plan }, stamp); const byKey = new Map(staged.candidates.map(c => [c.key, c]));
  let decisions = state.decisions;
  for (const d of input.decisions) {
    const c = byKey.get(d.adId); if (!c) throw new ApiError(422, 'unknown_ad', `Meta ad ${d.adId} is not a candidate in this review. Names are not accepted; use the ad ID.`);
    decisions = decisions.filter(x => x.adId !== d.adId); if (!d.action) continue;
    if (!d.rationale) throw new ApiError(422, 'rationale_required', `Add the reason for ${d.action} on ad ${d.adId}.`);
    if (d.groupKey && !plan.groups.some(g => g.key === d.groupKey)) throw new ApiError(422, 'unknown_group', `Lineup group "${d.groupKey}" does not exist.`);
    if (d.action === 'promote' && !d.groupKey) throw new ApiError(422, 'group_required', `Choose the lineup group ad ${d.adId} is promoted into.`);
    const decision: Decision = { adId: d.adId, action: d.action, rationale: d.rationale, variable: d.variable, revisitOn: d.revisitOn, groupKey: d.groupKey, decidedBy: who, decidedAt: stamp, edited: d.action !== c.proposal.action,
      objects: { adId: c.ids.adId, creativeId: c.ids.creativeId, adSetId: c.ids.adSetId, campaignId: c.ids.campaignId, libraryFolderId: c.identity.folderId, libraryVersions: c.identity.versions },
      evidence: { hash: c.evidenceHash, spend: c.metrics.spend, formfills: c.metrics.formfills, signups: c.metrics.signups, fit: c.metrics.fit } };
    decisions = [...decisions, decision];
  }
  const next = derive({ ...state, revision: state.revision + 1, identities, copies, plan, decisions }, stamp);
  const result = await commit(db, actor, next, state.revision, 'decide', input.requestKey, hash);
  return { review: result.state, repeated: result.repeated };
}

const fixtureSchema = z.object({ week: day.optional(), source: z.enum(['meta', 'signups', 'library', 'pages']), note: z.string().trim().min(3).max(300), data: z.record(z.string(), z.any()) }).strict();
export async function handleWeeklyReview(db: SupabaseClient, actor: Actor, method: string, path: string[], body: unknown, query: URLSearchParams, deps: ReviewDeps = {}): Promise<unknown> {
  try {
    if (!atLeast(actor, 'viewer')) throw new ApiError(403, 'forbidden', 'Yoke membership required');
    const now = (deps.now || (() => new Date()))(); const [action] = path;
    if (method === 'GET' && (!action || action === 'summary')) {
      const key = keyFor(deps, query.get('week'), now); const { state, checkedAt } = await load(db, key, now);
      if (action === 'summary') return state ? compact(state, deps.appUrl || '', checkedAt) : { reviewId: reviewId(key), revision: 0, week: `${key.weekStart}..${key.weekEnd}`, saved: false };
      return { key, reviewId: reviewId(key), review: state, checkedAt, canEdit: atLeast(actor, 'creator'), canAuthorize: atLeast(actor, 'approver') };
    }
    if (method === 'POST' && (action === 'refresh' || action === 'open')) {
      const key = keyFor(deps, (body as any)?.week ?? query.get('week'), now); const result = await refreshReview(db, actor, key, deps);
      // `open` is the Claude read/resume: the same refresh the page runs, returned as one compact packet.
      return action === 'open' ? { ...compact(result.review, deps.appUrl || '', result.checkedAt), saved: result.review.revision > 0, refreshed: !result.unchanged } : { ...result, key, canEdit: atLeast(actor, 'creator'), canAuthorize: atLeast(actor, 'approver') };
    }
    if (method === 'POST' && action === 'decisions') {
      const result = await saveReview(db, actor, body, deps);
      return (body as any)?.compact ? { repeated: result.repeated, ...compact(result.review, deps.appUrl || '', null) } : result;
    }
    if (action === 'brief' || action === 'align' || action === 'authorize' || action === 'work') return await handleRun(db, actor, method, action, body, query, deps, { load, commit, keyFor });
    if (method === 'POST' && action === 'fixtures') {
      if (actor.role !== 'admin') throw new ApiError(403, 'forbidden', 'Admins load saved input snapshots.');
      const input = fixtureSchema.parse(body); const key = keyFor(deps, input.week, now);
      unwrap(await db.from('weekly_review_fixtures').upsert({ review_id: reviewId(key), source: input.source, data: input.data, note: input.note, captured_by: actor.user_id, captured_at: now.toISOString() }));
      return { reviewId: reviewId(key), source: input.source, saved: true };
    }
    throw new ApiError(404, 'not_found', 'Unknown weekly review action');
  } catch (e) {
    if (e instanceof z.ZodError) throw new ApiError(400, 'invalid', e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    throw e;
  }
}
