// Registered on Ad Studio's per-person authenticated MCP server.
// Auth is supplied by that server, never inferred from tool arguments. No second shared credential.
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Actor } from '../server/api';
import { commandSchema } from './contracts';
import { handleCampaign } from '../server/campaign-api';
import { ApiError } from '../server/api';
import { hostingBriefSchema } from './hosting-contracts';

type Registry = { registerTool: (name: string, config: any, callback: (args: any) => Promise<any>) => unknown };
export const CAMPAIGN_TOOL_NAMES = ['campaign_playbook','campaign_list','campaign_create','campaign_get','campaign_command','campaign_audit','campaign_report','campaign_closeout','campaign_due','campaign_hosting_guide','campaign_hosting_save','campaign_prepare','campaign_asset_search','campaign_creative_context',
  'campaign_publication_plan','campaign_authorize_publication','campaign_publish_paused','campaign_reconcile_publication'] as const;
export function registerCampaignTools(server: Registry, db: SupabaseClient, actor: Actor) {
  const id = z.string().regex(/^yc_[a-f0-9]{24}$/);
  const reg = (name: string, description: string, schema: z.ZodRawShape, write: boolean, route: (a: any) => { method: string; path: string[]; body?: unknown; query?: Record<string,string> }) => {
    const title = name.replaceAll('_',' ').replace(/^c/,'C');
    server.registerTool(name, { title, description, inputSchema: schema,
      annotations: { title, readOnlyHint: !write, destructiveHint: false, openWorldHint: false } }, async args => {
      try {
        const r = route(args); const data = await handleCampaign(db, actor, r.method, r.path, r.body || null, new URLSearchParams(r.query));
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
      } catch (e) { return { isError: true, content: [{ type: 'text', text: JSON.stringify(e instanceof ApiError ? { error: e.code, message: e.message } : { error: 'unavailable' }) }] }; }
    });
  };
  reg('campaign_playbook','Read campaign defaults, required evidence and actual connection status.',{},false,()=>({method:'GET',path:['playbook']}));
  reg('campaign_publication_plan','Read the exact Meta publication plan, fingerprint, measurement agreement, current authorization, durable operation receipts and specific blockers. A configured credential is not proof of working platform execution. Publication ends with delivery OFF; activation is unsupported on this path.',
    {campaignId:id},false,a=>({method:'GET',path:[a.campaignId,'publication']}));
  reg('campaign_authorize_publication','Authorize the exact reviewed preparation for real Meta publication with campaign, ad sets and ads OFF. Only after an explicit authorized human instruction. Requires current revision/fingerprint and an approver/admin. This does not authorize activation.',
    {campaignId:id,expectedRevision:z.number().int().positive(),requestKey:z.string().min(8).max(120),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),personConfirmed:z.literal(true)},true,
    a=>({method:'POST',path:[a.campaignId,'publication','authorize'],body:{expectedRevision:a.expectedRevision,requestKey:a.requestKey,fingerprint:a.fingerprint,personConfirmed:a.personConfirmed}}));
  const rejectedRetry=z.object({operationId:z.string().regex(/^yp_[a-f0-9]{32}$/),requestKey:z.string().min(8).max(120),
    note:z.string().min(10).max(2000),personConfirmed:z.literal(true)}).strict();
  reg('campaign_publish_paused','Run or resume one bounded chunk of the separately authorized Meta publication. Use the SAME authorization ID. Optional retryRejectedCreative or retryRejectedAd requires an approver/admin, explicit human confirmation and a review note for one definitive validation rejection with no provider ID; it retains the failed attempt and all successful objects. Recover a lost retry response with the same request key/body. Unknown effects require reconciliation, never a replacement create. Reports published_paused only after real readback; cannot activate.',
    {campaignId:id,authorizationId:z.string().uuid(),retryRejectedCreative:rejectedRetry.optional(),retryRejectedAd:rejectedRetry.optional()},true,
    a=>({method:'POST',path:[a.campaignId,'publication','run'],body:{authorizationId:a.authorizationId,
      ...(a.retryRejectedCreative?{retryRejectedCreative:a.retryRejectedCreative}:{}),...(a.retryRejectedAd?{retryRejectedAd:a.retryRejectedAd}:{})}}));
  reg('campaign_reconcile_publication','Record a human-selected existing Meta object for an unknown or expired publication operation. Requires an approver, explicit confirmation, provider ID and review note; server reads back and compares the saved operation. For images, the person must verify exact media equivalence: metadata alone cannot prove it. Never select a same-named candidate automatically. Creates no replacement Meta object.',
    {campaignId:id,operationId:z.string().regex(/^yp_[a-f0-9]{32}$/),providerId:z.string().regex(/^[A-Za-z0-9_]{3,128}$/),note:z.string().min(10).max(2000),personConfirmed:z.literal(true)},true,
    a=>({method:'POST',path:[a.campaignId,'publication','reconcile'],body:{operationId:a.operationId,providerId:a.providerId,note:a.note,personConfirmed:a.personConfirmed}}));
  reg('campaign_creative_context','Read campaign memos, revisions, naming conventions and all selected exact Library versions with saved copy, current approvals, open feedback and downloadable media/editable source in one batch. Replaces repeated campaign_get/get_ad calls for a creative handoff. Without selections, returns a compact Library discovery index. No mutations or private processing drafts.',
    {campaignIds:z.array(id).max(5).optional(),selections:z.array(z.object({assetId:z.string().min(3).max(120),versionId:z.string().min(3).max(120)}).strict()).max(200).optional()},false,
    a=>({method:'GET',path:['creative-context'],query:{campaignIds:(a.campaignIds || []).join(','),selections:JSON.stringify(a.selections || [])}}));
  reg('campaign_hosting_guide','Hosting skill v1: naming conventions, preparation template and actual hosting capabilities. No platform execution.',{},false,()=>({method:'GET',path:['hosting-guide']}));
  reg('campaign_asset_search','Find Library assets by concept name, format and approval. Returns exact latest version IDs and readiness, with truncation explicit. Use get_ad for older versions.',
    {query:z.string().max(100).optional(),format:z.enum(['square','feed45','vertical','landscape']).optional(),approvedOnly:z.boolean().optional()},false,
    a=>({method:'GET',path:['hosting-assets'],query:{q:a.query||'',...(a.format?{format:a.format}:{}),approvedOnly:String(a.approvedOnly ?? true)}}));
  reg('campaign_hosting_save','Save a hosting-only preparation brief in a draft campaign. Missing decisions are null. Preserves stable identities, revision checks and retries. Does not approve, launch or reject assets.',
    {campaignId:id,expectedRevision:z.number().int().nonnegative(),requestKey:z.string().min(8).max(120),preparation:hostingBriefSchema},true,
    a=>({method:'POST',path:[a.campaignId,'commands'],body:{expectedRevision:a.expectedRevision,requestKey:a.requestKey,command:{type:'save_preparation',preparation:a.preparation}}}));
  reg('campaign_prepare','GET the current hosting review packet: manifest, questions, tracking, CSV and Markdown. Read-only even when called compile/prepare: computed on demand, never writes or persists a campaign. Use for read-only review requests. An empty legacy deploymentPlan is unrelated. No platform work or spend. libraryCheckedAt is outside the stable manifest hash.',
    {campaignId:id},false,a=>({method:'GET',path:[a.campaignId,'preparation']}));
  reg('campaign_list','List shared campaigns. A creator can resume another teammate’s campaign; revisions prevent overwrite.',{},false,()=>({method:'GET',path:[]}));
  reg('campaign_create','Create a shared campaign. Reuse the request key when recovering a lost response.',{title:z.string().min(1).max(150),requestKey:z.string().min(8).max(120)},true,a=>({method:'POST',path:[],body:a}));
  reg('campaign_get','Get saved campaign state, revision and hostingPreparation review-packet capability. When preparation exists, call read-only campaign_prepare for the current packet; legacy memo/deploymentPlan may be empty.',{campaignId:id},false,a=>({method:'GET',path:[a.campaignId]}));
  reg('campaign_command','Save a complete memo, approve it, authorize publication with delivery OFF, or separately authorize activation only after the person explicitly requests it and the paused build is verified. Include the last observed revision. Adapters are not connected; an attempt records a blocker and never launches.',
    {campaignId:id,expectedRevision:z.number().int().nonnegative(),requestKey:z.string().min(8).max(120),command:commandSchema},true,a=>({method:'POST',path:[a.campaignId,'commands'],body:{expectedRevision:a.expectedRevision,requestKey:a.requestKey,command:a.command}}));
  reg('campaign_audit','Get imported settings, captured plan and differences. Manual evidence is explicitly labelled.',{campaignId:id},false,a=>({method:'GET',path:[a.campaignId,'observations']}));
  reg('campaign_report','Performance by concept, channel, audience or version. Unavailable and conflicting sources never become zero.',{campaignId:id,groupBy:z.enum(['concept','channel','audience','version']).optional()},false,a=>({method:'GET',path:[a.campaignId,'report'],query:{groupBy:a.groupBy||'concept'}}));
  reg('campaign_closeout','Generate an evidence packet against the declared hypothesis and dates; human judgment completes the learning memo.',{campaignId:id},false,a=>({method:'GET',path:[a.campaignId,'closeout']}));
  reg('campaign_due','List campaigns past their analysis date. No scheduled worker is enabled.',{},false,()=>({method:'GET',path:['due']}));
}
