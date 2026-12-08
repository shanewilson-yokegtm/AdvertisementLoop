// Weekly Review on the per-person Ad Studio connector: one read/resume operation and one version-checked save.
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, type Actor } from '../server/api';
import { handleWeeklyReview, saveSchema, type ReviewDeps } from '../server/weekly-review';

type Registry = { registerTool: (name: string, config: any, callback: (args: any) => Promise<any>) => unknown };
export const WEEKLY_REVIEW_TOOL_NAMES = ['weekly_review', 'weekly_review_save'] as const;
export function registerWeeklyReviewTools(server: Registry, db: SupabaseClient, actor: Actor, deps: ReviewDeps = {}) {
  const run = async (path: string[], body: unknown) => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await handleWeeklyReview(db, actor, 'POST', path, body, new URLSearchParams(), deps)) }] }; }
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
}
