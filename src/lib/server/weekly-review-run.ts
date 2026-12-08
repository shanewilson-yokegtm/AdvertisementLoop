/** Alignment and execution on the saved Weekly Review. The Monday brief, choices and the lock come from the person or from
 * Claude acting on what the person said; authorization of a live change comes only from a person in the app; work orders
 * are claimed and reported by the controller's agents. Every write is one version-checked commit on the same review. */
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, atLeast, dbError, type Actor } from './api';
import { digest } from '../campaigns/playbook';
import { scopeKey, type ReviewKey, type ReviewState } from '../weekly-review/model';
import { PROPOSAL_KINDS, RunError, align, authorize, claim, report, runOf, settle, workPacket, writeBrief, type WithRun } from '../weekly-review/run';

type Helpers = {
  load: (db: SupabaseClient, key: ReviewKey, now: Date) => Promise<{ state: ReviewState | null; checkedAt: string | null }>;
  commit: (db: SupabaseClient, actor: Actor, state: ReviewState, expected: number, kind: 'brief' | 'align' | 'authorize' | 'work', requestKey: string, hash: string) => Promise<{ state: ReviewState; repeated: boolean }>;
  keyFor: (deps: any, week: string | null | undefined, now: Date) => ReviewKey;
};
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const metaId = z.string().regex(/^\d{6,40}$/);
const text = (max: number) => z.string().trim().min(1).max(max);
const budget = z.object({ type: z.enum(['lifetime', 'daily']), amountMinor: z.number().int().positive().max(1_000_000_000) }).strict();
export const proposalSchema = z.object({
  id: z.string().regex(/^p\d{1,3}$/).optional(), kind: z.enum(PROPOSAL_KINDS), verb: text(40), target: text(120),
  why: text(600), expect: text(600), check: text(400), checkOn: day.nullable().default(null),
  adIds: z.array(metaId).max(10).default([]), adSetId: metaId.nullable().default(null), budget: budget.nullable().default(null),
}).strict();
const base = { week: day.optional(), requestKey: z.string().min(8).max(120) };
export const briefSchema = z.object({ ...base, expectedRevision: z.number().int().positive(), analysis: z.array(text(1600)).min(1).max(3), proposals: z.array(proposalSchema).min(1).max(12) }).strict();
export const alignSchema = z.object({ ...base, expectedRevision: z.number().int().positive(),
  choices: z.array(z.object({ id: z.string(), choice: z.enum(['approve', 'skip']).nullable() }).strict()).max(20).default([]),
  changes: z.array(proposalSchema.partial().extend({ id: z.string().regex(/^p\d{1,3}$/) }).strict()).max(12).default([]),
  add: z.array(proposalSchema).max(6).default([]), remove: z.array(z.string()).max(12).default([]), lock: z.boolean().default(false) }).strict();
const authorizeSchema = z.object({ ...base, expectedRevision: z.number().int().positive(), workOrderIds: z.array(z.string().regex(/^wo_[a-f0-9]{16}$/)).min(1).max(20) }).strict();
const observed = z.array(z.object({ id: metaId, status: z.string().max(40).nullable().default(null), budgetMinor: z.number().int().nonnegative().nullable().default(null), readAt: z.string().max(40) }).strict()).max(20);
export const workSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('claim'), ...base, week: day, workOrderId: z.string(), runId: z.string().min(4).max(80) }).strict(),
  z.object({ step: z.literal('report'), ...base, week: day, workOrderId: z.string(), runId: z.string().min(4).max(80), outcome: z.enum(['done', 'failed', 'unknown']),
    before: observed.nullable().default(null), after: observed.nullable().default(null), result: text(1000), followUp: proposalSchema.nullable().default(null) }).strict(),
  z.object({ step: z.enum(['reconcile_done', 'reconcile_failed', 'retry', 'cancel']), ...base, week: day, workOrderId: z.string(), note: text(500), observed: observed.nullable().default(null) }).strict(),
]);

export const todayIn = (now: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const who = (a: Actor) => ({ userId: a.user_id, name: a.display_name });
const strip = (b: Record<string, unknown>) => { const { requestKey, expectedRevision, ...rest } = b; return rest; };

export async function handleRun(db: SupabaseClient, actor: Actor, method: string, action: string, body: unknown, query: URLSearchParams, deps: any, h: Helpers): Promise<unknown> {
  const now = (deps.now || (() => new Date()))() as Date; const stamp = now.toISOString();
  const wrap = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof RunError) throw new ApiError(e.status, e.code, e.message); throw e; } };
  const open = async (week: string | null | undefined) => { const key = h.keyFor(deps, week, now); const { state } = await h.load(db, key, now);
    if (!state) throw new ApiError(409, 'conflict', 'This week has no saved review yet. Open it once first.'); return state as WithRun; };
  const result = (s: WithRun, repeated: boolean) => ({ reviewId: s.id, revision: s.revision, repeated, ...runOf(s) });

  // The controller's view: open orders across recent weeks, because a check-in can fall due after the week rolls over.
  if (method === 'GET' && action === 'work') {
    if (!atLeast(actor, 'viewer')) throw new ApiError(403, 'forbidden', 'Yoke membership required');
    const key = h.keyFor(deps, null, now); const today = todayIn(now, key.timezone);
    const since = new Date(now.getTime() - 35 * 86400_000).toISOString().slice(0, 10);
    const { data, error } = await db.from('weekly_reviews').select('state').eq('account_id', key.accountId).eq('scope_key', scopeKey(key.scope)).gte('week_start', since).order('week_start', { ascending: false });
    if (error) throw dbError(error);
    return { today, timezone: key.timezone, workOrders: (data || []).flatMap((r: any) => workPacket(r.state as WithRun, today)) };
  }
  if (method !== 'POST') throw new ApiError(404, 'not_found', 'Unknown weekly review action');
  if (!atLeast(actor, 'creator')) throw new ApiError(403, 'forbidden', 'Creators align and run the weekly review.');

  if (action === 'brief' || action === 'align' || action === 'authorize') {
    const input: any = (action === 'brief' ? briefSchema : action === 'align' ? alignSchema : authorizeSchema).parse(body);
    if (action === 'authorize' && !atLeast(actor, 'approver')) throw new ApiError(403, 'forbidden', 'An approver authorizes live changes.');
    const state = await open(input.week); const hash = digest({ actor: actor.user_id, action, input: strip(input) });
    const prior: any = (await db.from('weekly_review_events').select('request_hash,actor_id,result').eq('review_id', state.id).eq('request_key', input.requestKey).maybeSingle()).data;
    if (prior) { if (prior.request_hash !== hash || prior.actor_id !== actor.user_id) throw new ApiError(409, 'conflict', 'Request key already used for a different save'); return result(prior.result, true); }
    if (input.expectedRevision !== state.revision) throw new ApiError(409, 'conflict', `Review changed (now revision ${state.revision}); reload before saving`);
    const next = wrap(() => action === 'brief' ? writeBrief(state, who(actor), input.analysis, input.proposals, stamp)
      : action === 'align' ? align(state, who(actor), input, stamp) : authorize(state, who(actor), input.workOrderIds, stamp));
    const saved = await h.commit(db, actor, { ...next, revision: state.revision + 1 } as ReviewState, state.revision, action, input.requestKey, hash);
    return result(saved.state as WithRun, saved.repeated);
  }

  if (action === 'work') {
    const input = workSchema.parse(body); const hash = digest({ actor: actor.user_id, action, input: strip(input as any) });
    if (input.step === 'retry' && !atLeast(actor, 'creator')) throw new ApiError(403, 'forbidden', 'Creators retry work orders.');
    // Agents run in parallel; an order's own request key keeps each step single, so a revision race simply re-applies on the latest review.
    for (let attempt = 0; ; attempt++) {
      const state = await open(input.week); const today = todayIn(now, state.key.timezone);
      const prior: any = (await db.from('weekly_review_events').select('request_hash,actor_id,result').eq('review_id', state.id).eq('request_key', input.requestKey).maybeSingle()).data;
      if (prior) { if (prior.request_hash !== hash || prior.actor_id !== actor.user_id) throw new ApiError(409, 'conflict', 'Request key already used for a different step'); return result(prior.result, true); }
      const target = runOf(state).workOrders.find(w => w.id === input.workOrderId);
      if (target?.live && (input.step === 'reconcile_done' || input.step === 'reconcile_failed') && !atLeast(actor, 'approver')) throw new ApiError(403, 'forbidden', 'An approver reconciles a live change.');
      const next = wrap(() => input.step === 'claim' ? claim(state, who(actor), input.workOrderId, input.runId, stamp, today)
        : input.step === 'report' ? report(state, who(actor), input.workOrderId, input.runId, input, stamp)
        : settle(state, who(actor), input.workOrderId, input.step, input.note, input.observed, stamp));
      if (next === state) return result(state, true);
      try { const saved = await h.commit(db, actor, { ...next, revision: state.revision + 1 } as ReviewState, state.revision, 'work', input.requestKey, hash); return result(saved.state as WithRun, saved.repeated); }
      catch (e) { if (e instanceof ApiError && e.status === 409 && attempt < 3) continue; throw e; }
    }
  }
  throw new ApiError(404, 'not_found', 'Unknown weekly review action');
}
