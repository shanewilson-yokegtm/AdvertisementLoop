// Weekly Review on the per-person Ad Studio connector: one read/resume operation and one version-checked save.
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, type Actor } from '../server/api';
import { handleWeeklyReview, saveSchema, type ReviewDeps } from '../server/weekly-review';
import { alignSchema, briefSchema, proposalSchema } from '../server/weekly-review-run';

type Registry = { registerTool: (name: string, config: any, callback: (args: any) => Promise<any>) => unknown };
export const WEEKLY_REVIEW_TOOL_NAMES = ['weekly_review', 'weekly_review_save', 'weekly_review_brief', 'weekly_review_align', 'weekly_review_work'] as const;
export function registerWeeklyReviewTools(server: Registry, db: SupabaseClient, actor: Actor, deps: ReviewDeps = {}) {
  const run = async (path: string[], body: unknown, method = 'POST') => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await handleWeeklyReview(db, actor, method, path, body, new URLSearchParams(), deps)) }] }; }
    catch (e) { return { isError: true, content: [{ type: 'text', text: JSON.stringify(e instanceof ApiError ? { error: e.code, message: e.message } : { error: 'unavailable' }) }] }; }
  };
  server.registerTool('weekly_review', { title: 'Open the weekly review',
    description: 'Open or resume the saved Weekly Review for the V3 Meta campaigns: last completed week by default ("review this week"). One compact packet with the ads still to decide, decisions already saved with their rationale and exact Meta and Library IDs, the lineup and its shared ad-set budget, blockers, unmatched signups, what changed since the last review, and how fresh each input is. Re-reads inputs first; identical inputs change nothing. Reporting and saved decisions only: it cannot change spend or delivery.',
    inputSchema: { week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Monday that starts the reporting week, YYYY-MM-DD. Omit for the last completed week.') },
    annotations: { title: 'Open the weekly review', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, a => run(['open'], { week: a.week }));
  const shape = saveSchema.shape;
  server.registerTool('weekly_review_save', { title: 'Save weekly review decisions',
    description: 'Save the choices the person stated, against the revision weekly_review returned. Each decision names a Meta ad ID (never a name), an action, the rationale, the variable tested and a revisit date; action null clears one. Also saves the lineup (a shared budget is entered once on its group, at the ad-set level), a person-verified Library folder for an ad, or a verified copy link. A changed review returns a conflict: open it again. The same requestKey never saves twice. Saves decisions only; nothing is staged, published or paused.',
    inputSchema: { week: shape.week, expectedRevision: shape.expectedRevision, requestKey: shape.requestKey, decisions: shape.decisions, plan: shape.plan, identities: shape.identities, copies: shape.copies },
    annotations: { title: 'Save weekly review decisions', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, a => run(['decisions'], { ...a, compact: true }));
  const b = briefSchema.shape, al = alignSchema.shape;
  server.registerTool('weekly_review_brief', { title: 'Write the weekly brief',
    description: 'Save the Monday brief on the open weekly review: two short paragraphs of analysis and the proposed actions. Every proposal names exact Meta IDs from the review (never names) and says why (with the numbers), what it should do, and how we will know (checkOn date and threshold). Kinds: activate_ad, pause_ad, set_adset_budget (live changes, run only after a person authorizes them in the app), no_change, check_in, creative, campaign. Replaces open proposals; refused once the week is locked.',
    inputSchema: { week: b.week, expectedRevision: b.expectedRevision, requestKey: b.requestKey, analysis: b.analysis, proposals: b.proposals },
    annotations: { title: 'Write the weekly brief', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, a => run(['brief'], a));
  server.registerTool('weekly_review_align', { title: 'Change or decide weekly proposals',
    description: 'Change, add or remove proposals when the person asks (a changed proposal needs approving again), record approve or skip only when the person states it, and lock when every open proposal is decided. Locking turns approved proposals into work orders; live changes then wait for a person to authorize them in the app. Nothing is sent to Meta.',
    inputSchema: { week: al.week, expectedRevision: al.expectedRevision, requestKey: al.requestKey, choices: al.choices, changes: al.changes, add: al.add, remove: al.remove, lock: al.lock },
    annotations: { title: 'Change or decide weekly proposals', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, a => run(['align'], a));
  server.registerTool('weekly_review_work', { title: 'Weekly review work orders',
    description: 'For the weekly review controller and its agents. step "list": open work orders across recent weeks with exact IDs, due flag and the rule for done. step "claim": take one due order with your runId before acting. step "report": done, failed (confirmed not applied) or unknown (cannot tell; stop, never retry). A live order is done only with `after` read back from Meta showing the authorized state. A check-in may return one followUp proposal for the person to approve. Live orders cannot be claimed until a person authorizes them.',
    inputSchema: { step: z.enum(['list', 'claim', 'report']), week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), workOrderId: z.string().optional(), runId: z.string().min(4).max(80).optional(), requestKey: z.string().min(8).max(120).optional(),
      outcome: z.enum(['done', 'failed', 'unknown']).optional(), before: z.array(z.object({ id: z.string(), status: z.string().nullable().optional(), budgetMinor: z.number().int().nullable().optional(), readAt: z.string() })).optional(),
      after: z.array(z.object({ id: z.string(), status: z.string().nullable().optional(), budgetMinor: z.number().int().nullable().optional(), readAt: z.string() })).optional(), result: z.string().max(1000).optional(), followUp: proposalSchema.optional() },
    annotations: { title: 'Weekly review work orders', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    ({ step, ...a }) => step === 'list' ? run(['work'], null, 'GET') : run(['work'], { step, ...a }));
}
