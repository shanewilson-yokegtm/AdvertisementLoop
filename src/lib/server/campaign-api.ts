import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, dbError, type Actor } from './api';
import { assertAssetsReady } from './campaign-assets';
import { PLAYBOOK_VERSION, commandSchema, type CampaignState } from '../campaigns/contracts';
import { applyCommand, CampaignError, requireRole } from '../campaigns/workflow';
import { auditPlan, report, closeout, type StoredBatch } from '../campaigns/reporting';
import { playbook, capabilities, digest, deploymentPlan, memoMarkdown, planFingerprint } from '../campaigns/playbook';
import { hostingConventions, hostingCampaignLabel } from '../campaigns/hosting';
import { emptyHostingBrief } from '../campaigns/hosting-contracts';
import { hostingPacket, hostingAssetSearch } from './campaign-hosting';
import { campaignCreativeContext } from './campaign-creative-context';
import { assertPausedBuilds } from './campaign-activation';
import { handlePublication, type PublicationDependencies } from './campaign-publication';

const idSchema = z.string().regex(/^yc_[a-f0-9]{24}$/);
const envelope = z.object({ expectedRevision: z.number().int().nonnegative(), requestKey: z.string().min(8).max(120), command: commandSchema }).strict();
const unwrap = <T>(r: { data: T; error: any }): T => { if (r.error) throw dbError(r.error); return r.data; };
const displayName = (s: CampaignState) => s.preparation ? hostingCampaignLabel(s.id, s.preparation) : s.title;
const enrich = (s: CampaignState) => ({ state: s, displayName: displayName(s), fingerprint: planFingerprint(s), memo: s.preparation ? `# ${displayName(s)}\n\n${s.preparation.memo}` : s.brief ? memoMarkdown(s.brief) : null, deploymentPlan: deploymentPlan(s), capabilities: capabilities(),
  hostingPreparation: { saved: !!s.preparation, reviewPacket: s.preparation ? {
    tool: 'campaign_prepare', method: 'GET', path: `/api/v1/campaigns/${s.id}/preparation`, revision: s.revision,
    readOnly: true, mutatesCampaign: false, computedOnDemand: true,
  } : null, note: 'Hosting review packets are computed on demand. An empty legacy memo or deploymentPlan does not mean the saved hosting preparation or its current review packet is missing.' } });
export async function handleCampaign(db: SupabaseClient, actor: Actor, method: string, path: string[], body: unknown, query: URLSearchParams, publicationDeps?:PublicationDependencies) {
  try { return await route(db, actor, method, path, body, query,publicationDeps); }
  catch (e) {
    if (e instanceof CampaignError) throw new ApiError(e.status, e.code, e.message);
    if (e instanceof z.ZodError) throw new ApiError(400, 'invalid', e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    throw e;
  }
}
async function route(db: SupabaseClient, actor: Actor, method: string, path: string[], body: unknown, query: URLSearchParams, publicationDeps?:PublicationDependencies): Promise<unknown> {
  if (!['viewer','creator','approver','admin'].includes(actor.role)) throw new ApiError(403, 'forbidden', 'Yoke membership required');
  const [id, action] = path;
  if (id === 'creative-context' && method === 'GET') {
    const campaignIds = z.array(idSchema).max(5).parse((query.get('campaignIds') || '').split(',').filter(Boolean));
    let raw: unknown = [];
    try { raw = JSON.parse(query.get('selections') || '[]'); } catch { throw new ApiError(400,'invalid','Selections must be a JSON array of exact asset/version references.'); }
    const selections = z.array(z.object({assetId:z.string().min(3).max(120),versionId:z.string().min(3).max(120)}).strict()).max(200).parse(raw);
    return campaignCreativeContext(db,actor,[...new Set(campaignIds)],selections);
  }
  if (id === 'hosting-assets' && method === 'GET') {
    const q=z.string().max(100).parse(query.get('q') || '');
    const format=z.enum(['square','feed45','vertical','landscape']).nullable().parse(query.get('format'));
    return hostingAssetSearch(db,q,format,query.get('approvedOnly') !== 'false');
  }
  if (id === 'hosting-guide' && method === 'GET') return { conventions: hostingConventions, template: emptyHostingBrief(),
    capabilities: { compile: true, save: true, externalExecution: false },
    publication: { tool:'campaign_publication_plan',path:'<campaign>/publication',mode:'publish_paused',activationSupported:false,
      instructions:'Native publication consumes this same preparation. Save the agreed structured measurement and reviewed publication profile, inspect the exact plan and connection blockers, then authorize only on an explicit delivery-OFF publication instruction.' },
    instructions: 'Save with save_preparation; compile with GET <campaign>/preparation. This does not create or activate platform campaigns.' };
  if (id === 'playbook' && method === 'GET') return { playbook, capabilities: capabilities() };
  if (id === 'due' && method === 'GET') {
    const rows = unwrap(await db.from('campaign_records').select('state').order('updated_at', { ascending: true }).limit(501)) || [];
    if (rows.length > 500) throw new ApiError(422,'pagination_required','Due scan exceeds 500 campaigns; implement cursor-based scheduling before enabling the worker');
    return { scheduled: false, items: rows.map((r: any) => r.state as CampaignState).filter(s => s.status !== 'closed' && s.brief && Date.parse(s.brief.analyzeAfter) <= Date.now()).map(s => ({ id: s.id, revision: s.revision, title: s.title, analyzeAfter: s.brief!.analyzeAfter })) };
  }
  if (!id && method === 'GET') {
    const rows = unwrap(await db.from('campaign_records').select('id,owner_id,revision,state,updated_at').order('updated_at', { ascending: false }).limit(101)) || [];
    return { items: rows.slice(0,100).map((r: any) => ({...r, displayName: displayName(r.state)})), hasMore: rows.length > 100 };
  }
  if (!id && method === 'POST') {
    requireRole(actor, 'creator');
    const input = z.object({ title: z.string().trim().min(1).max(150), requestKey: z.string().min(8).max(120) }).strict().parse(body);
    // Stable create identity makes a lost create response safe to retry for this actor and key.
    const newId = `yc_${digest({ actor: actor.user_id, key: input.requestKey }).slice(0,24)}`;
    const state: CampaignState = { schemaVersion: 1, id: newId, title: input.title, ownerId: actor.user_id, revision: 1, status: 'draft', playbookVersion: PLAYBOOK_VERSION, planningNotes: '', brief: null, approval: null, launch: null };
    const result: any = unwrap(await db.rpc('campaign_commit', { p_campaign: newId, p_expected: 0, p_actor: actor.user_id, p_kind: 'create', p_key: input.requestKey, p_hash: digest(input), p_state: state }));
    return { ...enrich(result.state), repeated: result.repeated };
  }
  idSchema.parse(id);
  const record: any = unwrap(await db.from('campaign_records').select('state').eq('id', id).maybeSingle());
  if (!record) throw new ApiError(404, 'not_found', 'Campaign not found');
  const state = record.state as CampaignState;
  if (action === 'publication') return handlePublication(db,actor,method,state,path.slice(2),body,publicationDeps);
  if (method === 'GET' && action === 'preparation') return hostingPacket(db,state);
  if (method === 'GET' && !action) return enrich(state);
  if (method === 'GET' && (action === 'events' || action === 'observations')) {
    const table = action === 'events' ? 'campaign_events' : 'campaign_observations';
    const rows = unwrap(await db.from(table).select('*').eq('campaign_id', id).order('created_at', { ascending: false }).limit(101)) || [];
    return { items: rows.slice(0,100), hasMore: rows.length > 100 };
  }
  if (method === 'GET' && (action === 'report' || action === 'closeout')) {
    const batches = unwrap(await db.from('campaign_metric_batches').select('*').eq('campaign_id', id).order('created_at', { ascending: true }).limit(501)) as StoredBatch[];
    if (batches.length > 500) throw new ApiError(422,'pagination_required','Reporting exceeds 500 batches; query paginated facts before computing totals');
    const groupBy = z.enum(['concept','channel','audience','version']).parse(query.get('groupBy') || 'concept');
    const from = query.get('from') || undefined, to = query.get('to') || undefined;
    for (const value of [from,to]) if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400,'invalid','Use YYYY-MM-DD dates');
    if (from && to && from > to) throw new ApiError(400,'invalid','Start must precede end');
    return action === 'closeout' ? closeout(state,batches) : report(state,batches,groupBy,from,to);
  }
  if (method === 'POST' && action === 'commands') {
    const input = envelope.parse(body);
    const hash = digest({ actor: actor.user_id, command: input.command });
    const prior: any = unwrap(await db.from('campaign_events').select('request_hash,actor_id,result').eq('campaign_id',id).eq('request_key',input.requestKey).maybeSingle());
    if (prior) {
      if (prior.request_hash !== hash || prior.actor_id !== actor.user_id) throw new ApiError(409,'conflict','Request key already used for another command');
      return { ...enrich(prior.result), repeated: true };
    }
    if (input.expectedRevision !== state.revision) throw new ApiError(409,'conflict','Campaign changed; reload before saving');
    if (input.command.type === 'approve' || input.command.type === 'authorize_launch' || input.command.type === 'authorize_activation') {
      await assertAssetsReady(db, state);
    }
    if (input.command.type === 'authorize_activation') await assertPausedBuilds(db, state);
    const next = applyCommand(state, input.command, actor);
    const cmd = input.command;
    const result: any = unwrap(await db.rpc('campaign_commit', {
      p_campaign: id, p_expected: input.expectedRevision, p_actor: actor.user_id, p_kind: cmd.type,
      p_key: input.requestKey, p_hash: hash, p_state: next,
      p_note: cmd.type === 'close' ? cmd.note : cmd.type === 'revise_measurement' ? cmd.reason : null,
      p_observation: cmd.type === 'observe' ? cmd.observation : null,
      p_audit: cmd.type === 'observe' ? auditPlan(state, cmd.observation) : null,
      p_metrics: cmd.type === 'import_metrics' ? cmd.batch : null,
    }));
    return { ...enrich(result.state), repeated: result.repeated };
  }
  throw new ApiError(404, 'not_found', 'Unknown campaign action');
}
