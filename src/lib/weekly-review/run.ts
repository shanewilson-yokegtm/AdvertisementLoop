/** Weekly Review alignment and execution ledger: the Monday brief, the person's choices, the lock, the authorization of
 * live changes, and the work orders the controller hands to agents. Pure functions over ReviewState; the server commits
 * every result through the same version-checked write as the rest of the review. Nothing here calls a platform. */
import { digest } from '../campaigns/playbook';
import type { ReviewState } from './model';
import type { Agent } from './labels';
export type { Agent };

export const PROPOSAL_KINDS = ['activate_ad', 'pause_ad', 'set_adset_budget', 'no_change', 'check_in', 'creative', 'campaign'] as const;
export type ProposalKind = typeof PROPOSAL_KINDS[number];
export const LIVE_KINDS: readonly ProposalKind[] = ['activate_ad', 'pause_ad', 'set_adset_budget'];
export const KIND_LABELS: Record<ProposalKind, string> = { activate_ad: 'Turn on', pause_ad: 'Pause', set_adset_budget: 'Change budget', no_change: 'No change', check_in: 'Check in', creative: 'New creative', campaign: 'New ads' };
export const AGENT_FOR: Record<ProposalKind, Agent | null> = { activate_ad: 'meta', pause_ad: 'meta', set_adset_budget: 'meta', no_change: null, check_in: 'check_in', creative: 'creative', campaign: 'campaign' };

type Who = { userId: string; name: string };
export type Budget = { type: 'lifetime' | 'daily'; amountMinor: number };
export type ProposalInput = { id?: string; kind: ProposalKind; verb: string; target: string; why: string; expect: string; check: string; checkOn: string | null; adIds: string[]; adSetId: string | null; budget: Budget | null };
export type Proposal = Omit<ProposalInput, 'id'> & { id: string; live: boolean; source: 'brief' | 'chat' | 'check_in'; choice: 'approve' | 'skip' | null; changed: boolean;
  decidedBy: Who | null; decidedAt: string | null; lockedAt: string | null };
export type Brief = { writtenBy: Who; writtenAt: string; basedOnRevision: number; analysis: string[]; proposals: Proposal[] };
export type Observed = { id: string; status: string | null; budgetMinor: number | null; readAt: string };
export type WorkStatus = 'needs_authorization' | 'scheduled' | 'queued' | 'running' | 'done' | 'failed' | 'unknown' | 'cancelled';
export type WorkOrder = {
  id: string; proposalId: string; agent: Agent; kind: ProposalKind; title: string; target: string; adIds: string[]; adSetId: string | null; budget: Budget | null; currency: string | null;
  live: boolean; dueOn: string | null; why: string; expect: string; check: string; status: WorkStatus; createdAt: string;
  authorizedBy: Who | null; authorizedAt: string | null; run: { runId: string; claimedBy: Who; claimedAt: string } | null; attempts: number;
  before: Observed[] | null; after: Observed[] | null; result: string | null; history: { at: string; by: string; status: WorkStatus; note: string | null }[];
};
export type RunState = { brief: Brief | null; workOrders: WorkOrder[] };
export type WithRun = ReviewState & Partial<RunState>;

export class RunError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
const fail = (status: number, code: string, message: string): never => { throw new RunError(status, code, message); };
export const runOf = (s: WithRun): RunState => ({ brief: s.brief || null, workOrders: s.workOrders || [] });
const TERMINAL: WorkStatus[] = ['done', 'cancelled'];

/** Every proposal names exact objects in this review. A live change can only touch an ad or ad set Meta returned for this week,
 * and never one whose ad set has already ended: turning that on would do nothing. */
function checkTargets(state: ReviewState, p: ProposalInput, now: string) {
  const ads = new Map((state.inputs.meta?.ads || []).map(a => [a.adId, a])); const sets = new Map((state.inputs.meta?.adSets || []).map(s => [s.adSetId, s]));
  if (!p.why.trim() || !p.expect.trim() || !p.check.trim()) fail(422, 'explain', `Say why, what it should do and how we'll know for "${p.target}".`);
  if (p.kind === 'check_in' && !p.checkOn) fail(422, 'check_date', `A check-in needs a date: "${p.target}".`);
  for (const id of p.adIds) if (!ads.has(id) && !state.candidates.some(c => c.key === id)) fail(422, 'unknown_ad', `Meta ad ${id} is not in this review. Use an exact ad ID from the review; names are not accepted.`);
  if (p.adSetId && !sets.has(p.adSetId)) fail(422, 'unknown_ad_set', `Ad set ${p.adSetId} is not in this review.`);
  if (p.kind === 'activate_ad' || p.kind === 'pause_ad') {
    if (!p.adIds.length) fail(422, 'target_required', `"${p.verb}" needs the exact Meta ad IDs.`);
    if (p.budget) fail(422, 'invalid', 'Turning an ad on or off does not change a budget. Propose the budget separately.');
    for (const id of p.adIds) { const set = sets.get(ads.get(id)?.adSetId || ''); if (p.kind === 'activate_ad' && set?.endTime && set.endTime <= now) fail(422, 'ad_set_ended', `Ad ${id} is in ad set ${set.adSetId}, which ended ${set.endTime}. Turning it on would not deliver.`); }
  }
  if (p.kind === 'set_adset_budget' && (!p.adSetId || !p.budget)) fail(422, 'target_required', 'A budget change needs the exact ad set ID and the new budget.');
}

function proposal(state: ReviewState, input: ProposalInput, id: string, source: Proposal['source'], now: string): Proposal {
  checkTargets(state, input, now);
  return { kind: input.kind, verb: input.verb.trim(), target: input.target.trim(), why: input.why.trim(), expect: input.expect.trim(), check: input.check.trim(), checkOn: input.checkOn,
    adIds: [...new Set(input.adIds)], adSetId: input.adSetId, budget: input.budget, id, live: LIVE_KINDS.includes(input.kind), source, choice: null, changed: false, decidedBy: null, decidedAt: null, lockedAt: null };
}
const nextId = (props: Proposal[]) => `p${props.reduce((n, p) => Math.max(n, Number(p.id.slice(1)) || 0), 0) + 1}`;

/** The Monday brief. Replaces the open proposals while nothing is locked; after a lock the week's decisions stand. */
export function writeBrief(state: WithRun, who: Who, analysis: string[], inputs: ProposalInput[], now: string): WithRun {
  const run = runOf(state);
  if (run.brief?.proposals.some(p => p.lockedAt)) fail(409, 'locked', 'This week is already locked. Add a proposal through the review instead of rewriting the brief.');
  const proposals: Proposal[] = [];
  for (const p of inputs) proposals.push(proposal(state, p, p.id && /^p\d{1,3}$/.test(p.id) && !proposals.some(x => x.id === p.id) ? p.id : nextId(proposals), 'brief', now));
  return { ...state, brief: { writtenBy: who, writtenAt: now, basedOnRevision: state.revision, analysis, proposals }, workOrders: run.workOrders };
}

export type AlignInput = { choices: { id: string; choice: 'approve' | 'skip' | null }[]; changes: (Partial<ProposalInput> & { id: string })[]; add: ProposalInput[]; remove: string[]; lock: boolean };
/** Choices, chat changes and the lock. A change clears that proposal's choice so it has to be approved again. */
export function align(state: WithRun, who: Who, input: AlignInput, now: string, source: Proposal['source'] = 'chat'): WithRun {
  const run = runOf(state); if (!run.brief) fail(409, 'no_brief', 'This week has no brief yet.');
  let props = [...run.brief!.proposals];
  const open = (id: string) => { const p = props.find(x => x.id === id); if (!p) fail(422, 'unknown_proposal', `No proposal ${id}.`); if (p!.lockedAt) fail(409, 'locked', `Proposal ${id} is locked.`); return p!; };
  for (const id of input.remove) { open(id); props = props.filter(p => p.id !== id); }
  for (const c of input.changes) {
    const p = open(c.id); const merged: ProposalInput = { kind: c.kind ?? p.kind, verb: c.verb ?? p.verb, target: c.target ?? p.target, why: c.why ?? p.why, expect: c.expect ?? p.expect,
      check: c.check ?? p.check, checkOn: c.checkOn !== undefined ? c.checkOn : p.checkOn, adIds: c.adIds ?? p.adIds, adSetId: c.adSetId !== undefined ? c.adSetId : p.adSetId, budget: c.budget !== undefined ? c.budget : p.budget };
    props = props.map(x => x.id === p.id ? { ...proposal(state, merged, p.id, p.source, now), changed: true } : x);
  }
  for (const a of input.add) props.push({ ...proposal(state, a, nextId(props), source, now), changed: source === 'chat' });
  for (const c of input.choices) { const p = open(c.id); props = props.map(x => x.id === p.id ? { ...x, choice: c.choice, decidedBy: c.choice ? who : null, decidedAt: c.choice ? now : null } : x); }
  let workOrders = run.workOrders;
  if (input.lock) {
    const pending = props.filter(p => !p.lockedAt); if (!pending.length) fail(409, 'nothing_to_lock', 'Nothing new to lock.');
    const undecided = pending.filter(p => !p.choice); if (undecided.length) fail(422, 'undecided', `Approve or skip every proposal before locking: ${undecided.map(p => p.id).join(', ')}.`);
    const made = pending.filter(p => p.choice === 'approve').flatMap(p => ordersFor(state, p, who, now));
    workOrders = [...workOrders, ...made.filter(w => !workOrders.some(x => x.id === w.id))];
    props = props.map(p => p.lockedAt ? p : { ...p, lockedAt: now });
  }
  return { ...state, brief: { ...run.brief!, proposals: props }, workOrders };
}

/** An approved proposal becomes at most two orders: the change itself, and a dated check-in for "how we'll know". */
function ordersFor(state: ReviewState, p: Proposal, who: Who, now: string): WorkOrder[] {
  const agent = AGENT_FOR[p.kind]; const out: WorkOrder[] = [];
  const base = { proposalId: p.id, title: p.verb, target: p.target, adIds: p.adIds, adSetId: p.adSetId, budget: p.budget, currency: state.currency, why: p.why, expect: p.expect, check: p.check,
    createdAt: now, authorizedBy: null, authorizedAt: null, run: null, attempts: 0, before: null, after: null, result: null };
  const make = (a: Agent, kind: ProposalKind, status: WorkStatus, dueOn: string | null): WorkOrder => ({ ...base, id: `wo_${digest({ review: state.id, p: p.id, a, kind, adIds: p.adIds, adSetId: p.adSetId, budget: p.budget, dueOn }).slice(0, 16)}`,
    agent: a, kind, live: LIVE_KINDS.includes(kind), dueOn, status, history: [{ at: now, by: who.name, status, note: 'Locked' }] });
  if (agent && agent !== 'check_in') out.push(make(agent, p.kind, LIVE_KINDS.includes(p.kind) ? 'needs_authorization' : 'queued', null));
  if (p.checkOn) out.push({ ...make('check_in', 'check_in', 'scheduled', p.checkOn), title: p.kind === 'check_in' ? p.verb : 'Check in' });
  return out;
}

/** A person, not an agent, authorizes live changes: the exact orders they saw, each still waiting. */
export function authorize(state: WithRun, who: Who, ids: string[], now: string): WithRun {
  const run = runOf(state); if (!ids.length) fail(422, 'invalid', 'Choose the changes to authorize.');
  for (const id of ids) { const w = run.workOrders.find(x => x.id === id); if (!w) fail(422, 'unknown_work_order', `No work order ${id}.`); if (w!.status !== 'needs_authorization') fail(409, 'not_waiting', `${w!.title} · ${w!.target} is ${w!.status}, not waiting for authorization.`); }
  return { ...state, workOrders: run.workOrders.map(w => ids.includes(w.id) ? step(w, 'queued', who.name, now, 'Authorized', { authorizedBy: who, authorizedAt: now }) : w) };
}

const step = (w: WorkOrder, status: WorkStatus, by: string, at: string, note: string | null, extra: Partial<WorkOrder> = {}): WorkOrder => ({ ...w, ...extra, status, history: [...w.history, { at, by, status, note }] });
export const isDue = (w: WorkOrder, today: string) => w.status === 'queued' || (w.status === 'scheduled' && !!w.dueOn && w.dueOn <= today);

export function claim(state: WithRun, who: Who, id: string, runId: string, now: string, today: string): WithRun {
  const run = runOf(state); const w = run.workOrders.find(x => x.id === id) || fail(422, 'unknown_work_order', `No work order ${id}.`);
  if (w.status === 'running' && w.run?.runId === runId) return state;
  if (w.status === 'running') fail(409, 'claimed', `${w.title} · ${w.target} is already running under another run.`);
  if (!isDue(w, today)) fail(409, 'not_ready', w.status === 'needs_authorization' ? 'This live change is waiting for a person to authorize it.' : w.status === 'scheduled' ? `Not due until ${w.dueOn}.` : `${w.title} is ${w.status}.`);
  if (w.live && !w.authorizedAt) fail(409, 'not_authorized', 'Live changes run only after a person authorizes them.');
  return { ...state, workOrders: run.workOrders.map(x => x.id === id ? step(x, 'running', who.name, now, `Claimed by run ${runId}`, { run: { runId, claimedBy: who, claimedAt: now }, attempts: x.attempts + 1 }) : x) };
}

/** A live change counts as done only when the agent read Meta again and saw exactly the authorized state. */
export function verified(w: WorkOrder, after: Observed[] | null) {
  if (!w.live) return true; if (!after) return false; const seen = new Map(after.map(o => [o.id, o]));
  if (w.kind === 'activate_ad') return w.adIds.every(id => seen.get(id)?.status === 'ACTIVE');
  if (w.kind === 'pause_ad') return w.adIds.every(id => seen.get(id)?.status === 'PAUSED');
  if (w.kind === 'set_adset_budget') return !!w.adSetId && seen.get(w.adSetId)?.budgetMinor === w.budget?.amountMinor;
  return false;
}

export type ReportInput = { outcome: 'done' | 'failed' | 'unknown'; before: Observed[] | null; after: Observed[] | null; result: string; followUp: ProposalInput | null };
export function report(state: WithRun, who: Who, id: string, runId: string, input: ReportInput, now: string): WithRun {
  const run = runOf(state); const w = run.workOrders.find(x => x.id === id) || fail(422, 'unknown_work_order', `No work order ${id}.`);
  if (w.status !== 'running' || w.run?.runId !== runId) fail(409, 'not_claimed', `Claim ${id} with this run before reporting it.`);
  if (input.outcome === 'done' && !verified(w, input.after)) fail(422, 'not_verified', 'Read the ad or ad set back from Meta after the change. Report done only when it shows the authorized state; otherwise report unknown.');
  let next: WithRun = { ...state, workOrders: run.workOrders.map(x => x.id === id ? step(x, input.outcome, who.name, now, input.result, { before: input.before ?? x.before, after: input.after ?? x.after, result: input.result }) : x) };
  // A check-in that trips its rule comes back as a new proposal for the person to approve, never as an action.
  if (input.followUp && w.agent === 'check_in') next = align(next, who, { choices: [], changes: [], add: [input.followUp], remove: [], lock: false }, now, 'check_in');
  return next;
}

/** A person settles an order: confirm what Meta shows after an unknown result, send a failed order back, or cancel. */
export function settle(state: WithRun, who: Who, id: string, action: 'reconcile_done' | 'reconcile_failed' | 'retry' | 'cancel', note: string, observed: Observed[] | null, now: string): WithRun {
  const run = runOf(state); const w = run.workOrders.find(x => x.id === id) || fail(422, 'unknown_work_order', `No work order ${id}.`);
  let next: WorkOrder;
  if (action === 'reconcile_done' || action === 'reconcile_failed') {
    if (w.status !== 'unknown') fail(409, 'not_unknown', 'Only an order with an unknown result is reconciled.');
    if (action === 'reconcile_done' && !verified(w, observed)) fail(422, 'not_verified', 'Record what Meta shows now; it must match the authorized change.');
    next = step(w, action === 'reconcile_done' ? 'done' : 'failed', who.name, now, note, { after: observed ?? w.after, run: null });
  } else if (action === 'retry') {
    if (w.status !== 'failed') fail(409, 'not_failed', 'Only a failed order is retried.');
    // A live change goes back to the person: the earlier authorization covered one attempt.
    next = step(w, w.live ? 'needs_authorization' : w.dueOn ? 'scheduled' : 'queued', who.name, now, note, { run: null, authorizedBy: w.live ? null : w.authorizedBy, authorizedAt: w.live ? null : w.authorizedAt });
  } else {
    if (TERMINAL.includes(w.status) || w.status === 'running') fail(409, 'not_cancellable', `${w.title} is ${w.status}.`);
    next = step(w, 'cancelled', who.name, now, note);
  }
  return { ...state, workOrders: run.workOrders.map(x => x.id === id ? next : x) };
}

/** What the controller needs per order: the job, the exact IDs, and the rule for done. */
export function workPacket(state: WithRun, today: string) {
  const run = runOf(state);
  return run.workOrders.filter(w => !TERMINAL.includes(w.status)).map(w => ({ week: state.key.weekStart, id: w.id, agent: w.agent, kind: w.kind, status: w.status, due: isDue(w, today), dueOn: w.dueOn,
    title: w.title, target: w.target, adIds: w.adIds, adSetId: w.adSetId, budget: w.budget, currency: w.currency, live: w.live, authorized: !!w.authorizedAt,
    why: w.why, expect: w.expect, check: w.check, attempts: w.attempts, runId: w.run?.runId || null, result: w.result }));
}
