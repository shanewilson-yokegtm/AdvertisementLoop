import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { CampaignState } from '../campaigns/contracts';
import { compilePublication, previewFormats, type PublicationPlan } from '../campaigns/publication';
import { hostingHash } from '../campaigns/hosting';
import { ApiError, dbError, type Actor } from './api';
import { hostingPacket } from './campaign-hosting';
import { requireRole } from '../campaigns/workflow';
import { assertCreativePackageReady } from './creative-package-gate';
import { assertPublicationMedia } from './publication-media-gate';
import { adsetPayload, campaignPayload, creativePayload, metaPublicationGraph, metaPublicationPreflight,
  MetaPublicationError, publicationConfig, publicationOperationKey, type MetaPublicationGraph } from './meta-publication';

export type PublicationDependencies = { graph?: MetaPublicationGraph | null; now?: () => Date; maxEffects?: number };
type Dependencies = PublicationDependencies;
type Operation = { id: string; operation_key: string; kind: string; payload_hash: string; payload: any; status: string;
  provider_id: string | null; lease_expires_at: string; receipt: any };
const unwrap = <T>(r: { data: T; error: any }): T => {
  if (r.error) {
    if (['42P01','PGRST202','PGRST205','42883'].includes(r.error.code)) throw new ApiError(503,'publication_schema_not_ready','The publication migration is not installed on this server.');
    throw dbError(r.error);
  } return r.data;
};
const now = (d: Dependencies) => (d.now || (() => new Date()))();
async function view(db: SupabaseClient, state: CampaignState) {
  const packet = await hostingPacket(db, state);
  const result = compilePublication(state, packet);
  if (result.plan) {
    for (const ad of result.plan.ads) {
      try { ad.creativePackageId = await assertCreativePackageReady(db, ad.media.map(r => r.versionId), state.ownerId); }
      catch (e) { result.blockers.push(`${ad.key}: ${e instanceof Error ? e.message : 'A complete approved asset folder is required.'}`); }
    }
    result.fingerprint = hostingHash(result.plan);
  }
  result.ready = !!result.plan && !result.blockers.length;
  return result;
}
async function operations(db: SupabaseClient, state: CampaignState) {
  if (!state.publicationAuthorization) return [];
  return (unwrap(await db.from('campaign_publication_operations').select('*').eq('campaign_id',state.id)
    .eq('authorization_id',state.publicationAuthorization.id)) || []) as Operation[];
}
async function reload(db: SupabaseClient, id: string) {
  const row = unwrap(await db.from('campaign_records').select('state').eq('id',id).maybeSingle());
  if (!row) throw new ApiError(404,'not_found','Campaign not found');
  return row.state as CampaignState;
}

export async function handlePublication(db: SupabaseClient, actor: Actor, method: string, state: CampaignState, path: string[], body: unknown, deps: Dependencies = {}) {
  const action = path[0];
  if (method === 'GET' && !action) {
    const result = await view(db, state); const cfg = publicationConfig();
    const verification=state.publicationAuthorization?unwrap(await db.from('campaign_publication_verifications').select('evidence,created_at')
      .eq('campaign_id',state.id).eq('authorization_id',state.publicationAuthorization.id).order('created_at',{ascending:false}).limit(1).maybeSingle()):null;
    return { ...result, measurementHash: hostingHash(state.preparation?.measurement ?? null), authorization: state.publicationAuthorization || null,
      connection: { configured: !!cfg, enabled: !!cfg?.enabled, operationallyVerified: false,
        expectedAccountId:cfg?.accountId||null,expectedPageId:cfg?.pageId||null },
      operations: await operations(db,state),lastVerification:verification,
      observationNote:'Saved verification records describe their observation time. Run a fresh readback before asserting current platform settings.',activationSupported: false };
  }
  if (method === 'POST' && action === 'authorize') {
    requireRole(actor,'approver');
    const input = z.object({ expectedRevision: z.number().int().positive(), requestKey: z.string().min(8).max(120),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/), personConfirmed: z.literal(true) }).strict().parse(body);
    const hash = hostingHash({ actor: actor.user_id, mode: 'publish_paused', input });
    const previous = unwrap(await db.from('campaign_events').select('request_hash,actor_id,result').eq('campaign_id',state.id).eq('request_key',input.requestKey).maybeSingle());
    if (previous) {
      if (previous.request_hash !== hash || previous.actor_id !== actor.user_id) throw new ApiError(409,'conflict','Request key already belongs to another publication command.');
      return { authorization: previous.result.publicationAuthorization, revision: previous.result.revision, repeated: true };
    }
    if (state.revision !== input.expectedRevision) throw new ApiError(409,'conflict','Campaign changed; reload before authorizing publication.');
    const result = await view(db,state);
    if (!result.ready || !result.plan) throw new ApiError(409,'publication_not_ready',result.blockers.join(' '));
    if (input.fingerprint !== result.fingerprint) throw new ApiError(409,'stale_plan','The publication plan changed; review the current packet.');
    try { await assertPublicationMedia(db, result.plan); }
    catch (e) { throw new ApiError(409, 'media_gate_failed', e instanceof Error ? e.message : 'Actual media could not be verified.'); }
    if (state.publicationAuthorization && Date.parse(state.publicationAuthorization.expiresAt) > now(deps).getTime())
      throw new ApiError(409,'already_authorized','Resume the existing publication authorization.');
    const next = structuredClone(state); next.revision++;
    // An expired grant for the unchanged plan resumes the same object journal. Never start a duplicate hierarchy.
    const authorizationId = state.publicationAuthorization?.fingerprint === input.fingerprint ? state.publicationAuthorization.id : randomUUID();
    next.publicationAuthorization = { id: authorizationId, mode: 'publish_paused', fingerprint: input.fingerprint,
      manifestHash: result.manifestHash, sourceRevision: state.revision, actor: actor.user_id, at: now(deps).toISOString(),
      expiresAt: new Date(Math.min(now(deps).getTime()+24*3600_000, state.preparation?.spendEndsAt ? Date.parse(state.preparation.spendEndsAt) : Infinity)).toISOString() };
    const saved = unwrap(await db.rpc('campaign_commit',{p_campaign:state.id,p_expected:state.revision,p_actor:actor.user_id,
      p_kind:'authorize_publication',p_key:input.requestKey,p_hash:hash,p_state:next,p_note:'Publish in Meta with delivery OFF. Activation is excluded.'}));
    return { authorization: saved.state.publicationAuthorization, revision: saved.state.revision, repeated: saved.repeated };
  }
  if (method === 'POST' && action === 'run') {
    requireRole(actor,'creator');
    const retrySchema=z.object({
      operationId:z.string().regex(/^yp_[a-f0-9]{32}$/),requestKey:z.string().min(8).max(120),
      note:z.string().trim().min(10).max(2000),personConfirmed:z.literal(true),
    }).strict();
    const input = z.object({authorizationId:z.string().uuid(),retryRejectedCreative:retrySchema.optional(),retryRejectedAd:retrySchema.optional()})
      .strict().refine(v=>!(v.retryRejectedCreative&&v.retryRejectedAd),'Confirm one rejected operation at a time.').parse(body);
    const retry=input.retryRejectedCreative||input.retryRejectedAd;
    if(retry) {
      requireRole(actor,'approver');
      const kind=input.retryRejectedAd?'ad':'creative',a=state.publicationAuthorization,current=await view(db,state);
      if(!a||a.id!==input.authorizationId||Date.parse(a.expiresAt)<=now(deps).getTime()||!current.ready||current.fingerprint!==a.fingerprint)
        throw new ApiError(409,'stale_plan','Retry requires the unchanged, ready plan and its current unexpired authorization.');
      const op=unwrap(await db.from('campaign_publication_operations').select('*').eq('id',retry.operationId).eq('campaign_id',state.id).maybeSingle());
      if(!op||op.authorization_id!==a.id||op.fingerprint!==a.fingerprint||op.kind!==kind||op.status!=='failed'||op.provider_id||op.receipt?.code!=='graph_100')
        throw new ApiError(409,'not_rejected_'+kind,`Only a definitively rejected ${kind} with no provider identity can be explicitly retried.`);
      const hash=hostingHash({actor:actor.user_id,authorizationId:a.id,operationId:op.id,payloadHash:op.payload_hash,retry});
      const events=unwrap(await db.from('campaign_publication_events').select('*').eq('operation_id',op.id).eq('status','retry_authorized'))||[];
      const previous=events.find((event:any)=>event.evidence?.requestKey===retry.requestKey);
      if(previous) {
        if(previous.actor_id!==actor.user_id||previous.evidence?.requestHash!==hash)throw new ApiError(409,'conflict','Retry request key belongs to another confirmation.');
      } else {
        if(events.length)throw new ApiError(409,'retry_already_authorized','Resume the existing retry; a further rejection must be reviewed by its own operation ID.');
        unwrap(await db.from('campaign_publication_events').insert({operation_id:op.id,campaign_id:state.id,status:'retry_authorized',actor_id:actor.user_id,
          evidence:{requestKey:retry.requestKey,requestHash:hash,authorizationId:a.id,fingerprint:a.fingerprint,payloadHash:op.payload_hash,
            retryOperationKey:op.operation_key+':retry:'+hostingHash({operationId:op.id,payloadHash:op.payload_hash}).slice(0,32),
            note:retry.note,personConfirmed:true,observedAt:now(deps).toISOString()}}));
      }
    }
    return publishPaused(db,state.id,input.authorizationId,deps);
  }
  if (method === 'POST' && action === 'reconcile') {
    requireRole(actor,'approver');
    const input=z.object({operationId:z.string().regex(/^yp_[a-f0-9]{32}$/),providerId:z.string().regex(/^[A-Za-z0-9_]{3,128}$/),
      note:z.string().trim().min(10).max(2000),personConfirmed:z.literal(true)}).strict().parse(body);
    const cfg=publicationConfig();const graph=deps.graph===undefined?cfg&&metaPublicationGraph(cfg):deps.graph;
    if(!graph)throw new ApiError(503,'meta_publication_not_connected','A member-authorized Meta read connection is needed to reconcile the existing effect.');
    const operation=unwrap(await db.from('campaign_publication_operations').select('*').eq('id',input.operationId).eq('campaign_id',state.id).maybeSingle());
    if(!operation||operation.authorization_id!==state.publicationAuthorization?.id)throw new ApiError(404,'not_found','Operation does not belong to this publication.');
    if(operation.status==='succeeded'&&operation.provider_id===input.providerId&&operation.receipt?.source==='explicit_operator_reconciliation'
      &&operation.receipt?.actorId===actor.user_id&&operation.receipt?.note===input.note)return {operation,repeated:true};
    if(!['unknown','claimed'].includes(operation.status))throw new ApiError(409,'not_unknown','Only an unknown or expired claim can be reconciled.');
    const p=state.publicationProfile;
    if(!p||p.accountId!==graph.config.accountId||p.pageId!==graph.config.pageId)throw new ApiError(409,'account_mismatch','Reconciliation account/Page differs from the saved publication.');
    let mismatch:string[]=[];
    if(operation.kind==='image') {
      const images=await graph.pages<any>(`act_${p.accountId}/adimages`,{hashes:JSON.stringify([input.providerId]),fields:'hash,width,height'});
      const image=images.find(x=>x.hash===input.providerId);
      if(!image||image.width!==operation.payload.width||image.height!==operation.payload.height)mismatch.push('image identity or dimensions');
      // Metadata cannot prove pixel equivalence. The explicit human note must describe their visual/byte review.
    } else if(operation.kind==='video') {
      const videos=await graph.pages<any>(`act_${p.accountId}/advideos`,{fields:'id,title'});
      const video=videos.find(x=>x.id===input.providerId);
      if(!video||video.title!==operation.payload.uploadTitle)mismatch.push('account-scoped video recovery marker');
    } else {
      const expected=structuredClone(operation.payload);
      if(operation.kind==='ad')expected.creative={id:expected.creative.creative_id};
      const actual=await graph.get<any>(input.providerId,{fields:['id','account_id',...Object.keys(expected)].join(',')});
      mismatch=differences({...expected,account_id:p.accountId},actual,operation.operation_key);
    }
    if(mismatch.length)throw new ApiError(409,'reconciliation_mismatch','The selected provider object differs from the saved operation: '+mismatch.join(', '));
    const reconciled=unwrap(await db.rpc('campaign_publication_reconcile',{p_id:operation.id,p_actor:actor.user_id,p_provider:input.providerId,
      p_evidence:{matches:true,source:'explicit_operator_reconciliation',actorId:actor.user_id,note:input.note,kind:operation.kind,
        mediaEquivalence:operation.kind==='image'?'human_review_required_and_confirmed':'saved_payload_or_recovery_marker',observedAt:now(deps).toISOString()}}));
    return {operation:reconciled,detail:'Existing effect recorded. No replacement object was created. Resume using the same publication authorization.'};
  }
  throw new ApiError(404,'not_found','Unknown publication action');
}

class PublicationStop extends Error {
  constructor(public status: 'in_progress'|'needs_reconciliation'|'blocked'|'waiting_for_media', message: string, public operationId?: string, public candidateProviderId?: string) { super(message); }
}

/** Bounded, restartable work. Each external create has its own persisted claim/receipt.
 * A caller may resume with the same authorization ID; no request can activate or update an existing Meta object. */
export async function publishPaused(db: SupabaseClient, campaignId: string, authorizationId: string, deps: Dependencies = {}) {
  const cfg = publicationConfig(); const graph = deps.graph === undefined ? cfg && metaPublicationGraph(cfg) : deps.graph;
  if (!graph?.config.enabled) throw new ApiError(503,'meta_publication_not_connected','Set the dedicated verified management credential, fixed account/Page and publication flag before executing. Reporting credentials are never used for writes.');
  const worker = randomUUID(); const started = Date.now(); let effects = 0;
  let state = await reload(db,campaignId);
  async function guard() {
    state = await reload(db,campaignId);
    const a = state.publicationAuthorization;
    if (!a || a.id !== authorizationId || a.mode !== 'publish_paused' || Date.parse(a.expiresAt) <= now(deps).getTime())
      throw new PublicationStop('blocked','The exact delivery-OFF publication authorization is missing or expired.');
    const current = await view(db,state);
    if (!current.ready || !current.plan || current.fingerprint !== a.fingerprint)
      throw new PublicationStop('blocked',current.blockers.join(' ') || 'Saved preparation, settings or Library approval changed.');
    return current.plan;
  }
  let plan: PublicationPlan;
  try { plan = await guard(); } catch (e) { if (e instanceof PublicationStop) return {status:e.status,detail:e.message}; throw e; }
  const rows = await operations(db,state); const byKey = new Map(rows.map(r=>[r.operation_key,r]));
  const retryEvents=unwrap(await db.from('campaign_publication_events').select('*').eq('campaign_id',campaignId).eq('status','retry_authorized'))||[];
  const retryApprovals=new Map<string,any>(retryEvents.filter((event:any)=>event.evidence?.authorizationId===authorizationId
    &&event.evidence?.fingerprint===state.publicationAuthorization!.fingerprint).map((event:any)=>[event.operation_id,event.evidence]));
  const marker = (key: string) => publicationOperationKey(authorizationId,key).slice(-10);
  async function perform(kind: string, key: string, payload: Record<string,unknown>, create: () => Promise<{id:string;receipt?:Record<string,unknown>}>) {
    const hash = hostingHash(payload); let prior = byKey.get(key);
    // A definitive validation rejection created no creative. A corrected deterministic
    // payload may use a new journal entry while retaining the failed attempt. Never
    // replace succeeded, claimed or uncertain effects, or recreate hierarchy objects.
    if (prior && prior.payload_hash !== hash && kind === 'creative' && prior.status === 'failed'
      && !prior.provider_id && prior.receipt?.code === 'graph_100') {
      key += ':corrected:' + hash.slice(0,32);
      prior = byKey.get(key);
    }
    for(let depth=0;prior?.status==='failed'&&['creative','ad'].includes(kind)&&depth<20;depth++) {
      const approval=retryApprovals.get(prior.id);
      if(!approval||prior.provider_id||prior.receipt?.code!=='graph_100'||approval.payloadHash!==hash)break;
      key=approval.retryOperationKey;
      prior=byKey.get(key);
    }
    if (prior && prior.payload_hash !== hash) throw new PublicationStop('blocked','The intended operation payload changed.',prior.id);
    if (prior?.status === 'succeeded' && prior.provider_id) return prior.provider_id;
    if (effects >= (deps.maxEffects ?? 6) || Date.now()-started > 60_000)
      throw new PublicationStop('in_progress','Work is saved. Resume with the same authorization ID.');
    await guard();
    const id = publicationOperationKey(authorizationId,key);
    const claimed = unwrap(await db.rpc('campaign_publication_claim',{p_id:id,p_campaign:campaignId,p_authorization:authorizationId,
      p_fingerprint:state.publicationAuthorization!.fingerprint,p_key:key,p_kind:kind,p_payload_hash:hash,p_payload:payload,p_worker:worker}));
    if (!claimed.claimed) {
      if (claimed.operation.status === 'succeeded') return claimed.operation.provider_id as string;
      if (claimed.operation.status === 'claimed') throw new PublicationStop('in_progress','Another worker holds this exact operation.',id);
      throw new PublicationStop(claimed.operation.status === 'unknown' ? 'needs_reconciliation' : 'blocked',
        'This operation was not confirmed. Do not create a replacement; inspect and reconcile its Meta effect.',id);
    }
    effects++;
    let result: {id:string;receipt?:Record<string,unknown>};
    try {
      result = await create();
      if (!result.id) throw new MetaPublicationError('response','Meta returned no object identity; reconcile the possible effect.');
    } catch (e) {
      const definite = e instanceof MetaPublicationError && e.definite;
      const receipt = {code:e instanceof MetaPublicationError ? e.code : 'unconfirmed',detail:e instanceof MetaPublicationError ? e.message : 'Operation response was not confirmed.'};
      unwrap(await db.rpc('campaign_publication_finish',{p_id:id,p_worker:worker,p_status:definite?'failed':'unknown',p_provider:null,p_receipt:receipt}));
      throw new PublicationStop(definite?'blocked':'needs_reconciliation',receipt.detail,id);
    }
    let finished:Operation;
    try {
      finished = unwrap(await db.rpc('campaign_publication_finish',{p_id:id,p_worker:worker,p_status:'succeeded',p_provider:result.id,
        p_receipt:{providerId:result.id,...result.receipt}}));
    } catch {
      const readback=await db.from('campaign_publication_operations').select('*').eq('id',id).maybeSingle();
      if(!readback.error&&readback.data?.status==='succeeded'&&readback.data.provider_id===result.id)finished=readback.data;
      else throw new PublicationStop('needs_reconciliation','Meta returned an object, but its durable receipt could not be confirmed. Keep this provider ID and reconcile; do not create a replacement.',id,result.id);
    }
    byKey.set(key,finished); return result.id;
  }
  try {
    // All selected files and complete folders must pass before even a paused hierarchy is created.
    try { await assertPublicationMedia(db, plan); }
    catch (e) { throw new PublicationStop('blocked', e instanceof Error ? e.message : 'Actual media could not be verified.'); }
    const preflight = await metaPublicationPreflight(graph,plan);
    if (!preflight.ready) return {status:'blocked',blockers:preflight.blockers,connectionEvidence:preflight.evidence};
    const campaign = campaignPayload(plan,marker('campaign'));
    const metaCampaignId = await perform('campaign','campaign',campaign,()=>graph.create('campaigns',campaign));
    const adset = adsetPayload(plan,metaCampaignId,marker('adset'));
    const metaAdsetId = await perform('adset','adset',adset,()=>graph.create('adsets',adset));
    const media: Record<string,string> = {};
    // The compiler already selects the exact media required by either placement policy.
    // Automatic placement profiles deliberately have no explicit placements array.
    for (const ad of plan.ads) for (const r of ad.media) {
      if (media[r.versionId]) continue;
      const v = unwrap(await db.from('versions').select('id,asset_id,file_path,sha256,size_bytes').eq('id',r.versionId).maybeSingle());
      if (!v || v.asset_id !== r.assetId || !v.file_path) throw new PublicationStop('blocked','Exact media version is unavailable.');
      const kind = ad.kind === 'static' ? 'image' : 'video'; const key = 'media:'+r.versionId;
      const uploadTitle=`${r.versionId}__${marker(key)}`;
      media[r.versionId] = await perform(kind,key,{assetId:r.assetId,versionId:r.versionId,sha256:v.sha256,contentType:r.contentType,
        width:r.width,height:r.height,...(kind==='video'?{uploadTitle}: {})},async()=>{
        const slash=v.file_path.lastIndexOf('/'),folder=slash<0?'':v.file_path.slice(0,slash),name=v.file_path.slice(slash+1);
        const listed=await db.storage.from('ad-assets').list(folder,{search:name,limit:5});
        const object=listed.data?.find(x=>x.name===name);const size=Number(object?.metadata?.size);
        const limit=(kind==='image'?30:200)*1024*1024;
        if(listed.error||!Number.isFinite(size)||size<=0)throw new MetaPublicationError('storage','The exact media object could not be checked; no upload was attempted.',true);
        if(size>limit)throw new MetaPublicationError('media_size',`This file exceeds the supported ${kind==='image'?30:200} MB upload limit.`,true);
        if(v.size_bytes&&Number(v.size_bytes)!==size)throw new MetaPublicationError('media_size','Stored object size differs from the exact saved version.',true);
        if (kind === 'image') {
          const downloaded = await db.storage.from('ad-assets').download(v.file_path);
          if (downloaded.error || !downloaded.data) throw new MetaPublicationError('storage','The selected image could not be downloaded; no upload was attempted.',true);
          const bytes = Buffer.from(await downloaded.data.arrayBuffer());
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          if (v.sha256 && sha256 !== v.sha256) throw new MetaPublicationError('media_hash','Selected image bytes differ from the saved version.',true);
          if (!bytes.length || bytes.length > 30*1024*1024) throw new MetaPublicationError('media_size','The image is empty or exceeds the supported upload size.',true);
          const response = await graph.create<any>('adimages',{bytes:bytes.toString('base64')});
          const images = Object.values(response.images || {}) as any[];
          if (images.length!==1 || !images[0].hash) throw new MetaPublicationError('response','Image upload identity is ambiguous; reconcile it.');
          return {id:images[0].hash,receipt:{sha256,versionId:r.versionId}};
        }
        if(v.size_bytes&&v.size_bytes>200*1024*1024)throw new MetaPublicationError('video_size','This video requires a verified large-file upload path; it exceeds the supported 200 MB limit.',true);
        const downloaded=await db.storage.from('ad-assets').download(v.file_path);
        if(downloaded.error||!downloaded.data)throw new MetaPublicationError('storage','The selected video could not be checked; no upload was attempted.',true);
        const videoBytes=Buffer.from(await downloaded.data.arrayBuffer());
        const videoSha=createHash('sha256').update(videoBytes).digest('hex');
        if(!videoBytes.length||videoBytes.length>200*1024*1024)throw new MetaPublicationError('video_size','The video is empty or exceeds the supported 200 MB upload limit.',true);
        if(v.sha256&&videoSha!==v.sha256)throw new MetaPublicationError('media_hash','Selected video bytes differ from the saved exact version.',true);
        const signed = await db.storage.from('ad-assets').createSignedUrl(v.file_path,3600);
        if (signed.error || !signed.data?.signedUrl) throw new MetaPublicationError('storage','The selected video could not be retrieved; no upload was attempted.',true);
        const uploaded = await graph.create<any>('advideos',{file_url:signed.data.signedUrl,title:uploadTitle});
        return {id:uploaded.id,receipt:{versionId:r.versionId,sha256:videoSha}};
      });
      if (kind === 'video' && !byKey.get(key)?.receipt?.videoReady) {
        const status = await graph.get<any>(media[r.versionId],{fields:'id,status'});
        if (status.status?.video_status === 'error') throw new PublicationStop('blocked','Meta video processing failed. Inspect the existing video and keep its receipt; do not replace it automatically.',publicationOperationKey(authorizationId,key));
        if (status.status?.video_status !== 'ready') throw new PublicationStop('waiting_for_media','Meta is still processing the saved video. Resume after processing; do not upload it again.',publicationOperationKey(authorizationId,key));
        const ready = unwrap(await db.rpc('campaign_publication_video_ready',{p_id:publicationOperationKey(authorizationId,key)}));
        byKey.set(key,ready);
      }
    }
    const identities: {key:string;adId:string;creativeId:string;creative:Record<string,unknown>}[] = [];
    for (const ad of plan.ads) {
      const creative = creativePayload(plan,ad,media,marker('creative:'+ad.key));
      const creativeId = await perform('creative','creative:'+ad.key,creative,()=>graph.create('adcreatives',creative));
      const payload = {name:ad.label,adset_id:metaAdsetId,creative:{creative_id:creativeId},status:'PAUSED'};
      const adId = await perform('ad','ad:'+ad.key,payload,()=>graph.create('ads',payload));
      identities.push({key:ad.key,adId,creativeId,creative});
    }
    await guard();
    const verified = await verifyPausedPublication(graph,plan,{campaignId:metaCampaignId,adsetId:metaAdsetId,ads:identities},campaign,adset);
    const evidence = {...verified,observedAt:now(deps).toISOString(),campaignId:metaCampaignId,adsetId:metaAdsetId,
      ads:identities.map(x=>({key:x.key,adId:x.adId,creativeId:x.creativeId})),sourceRevision:state.publicationAuthorization!.sourceRevision,
      approvedManifestHash:state.publicationAuthorization!.manifestHash};
    unwrap(await db.from('campaign_publication_verifications').insert({campaign_id:campaignId,authorization_id:authorizationId,
      fingerprint:state.publicationAuthorization!.fingerprint,evidence}));
    return {status:verified.matches?'published_paused':'blocked',...evidence,activationSupported:false,delivery:verified.matches?'OFF':'NOT_VERIFIED',
      detail:verified.matches?'Real Meta hierarchy read back with delivery OFF. No activation was performed.':'Readback differs from the reviewed plan; resolve the differences before proceeding.'};
  } catch(e) {
    if (e instanceof PublicationStop) return {status:e.status,detail:e.message,operationId:e.operationId,candidateProviderId:e.candidateProviderId,effectsThisRequest:effects,authorizationId,activationSupported:false};
    if (e instanceof MetaPublicationError) return {status:'blocked',detail:e.message,code:e.code,effectsThisRequest:effects,authorizationId};
    throw e;
  }
}

// Readback compares expected fields recursively, tolerating extra server metadata, unordered arrays and numeric strings.
function differences(expected: any, actual: any, path: string): string[] {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length!==expected.length) return [path];
    const unused = [...actual];
    for (const value of expected) { const index=unused.findIndex(x=>!differences(value,x,path).length); if(index<0)return [path]; unused.splice(index,1); }
    return [];
  }
  if (expected && typeof expected==='object') {
    const changes=Object.entries(expected).flatMap(([k,v])=>differences(v,actual?.[k],path+'.'+k));
    // Automatic delivery and the final media fallback must not acquire hidden placement restrictions.
    if ((path.endsWith('.targeting') || path.endsWith('.customization_spec')) && !('publisher_platforms' in expected))
      for(const key of Object.keys(actual||{}))if(key==='publisher_platforms'||key.endsWith('_positions'))changes.push(path+'.'+key);
    return changes;
  }
  if (path.endsWith('_time') && typeof expected==='string' && typeof actual==='string') return Date.parse(expected)===Date.parse(actual)?[]:[path];
  return String(expected)===String(actual)?[]:[path];
}
export async function verifyPausedPublication(graph: MetaPublicationGraph,plan:PublicationPlan,ids:{campaignId:string;adsetId:string;ads:{key:string;adId:string;creativeId:string;creative:Record<string,unknown>}[]},campaign:Record<string,unknown>,adset:Record<string,unknown>) {
  const [actualCampaign,actualAdset] = await Promise.all([
    graph.get<any>(ids.campaignId,{fields:['id','account_id',...Object.keys(campaign)].join(',')}),
    graph.get<any>(ids.adsetId,{fields:['id','account_id',...Object.keys(adset)].join(',')}),
  ]);
  const changes = [...differences(campaign,actualCampaign,'campaign'),...differences(adset,actualAdset,'adset')];
  for(const obj of [actualCampaign,actualAdset])if(obj.account_id!==plan.profile.accountId)changes.push('account_id');
  const previewRefs: {adId:string;format:string}[]=[];
  const creativeNameNormalizations: {creativeId:string;requested:string;returned:string;reason:string}[]=[];
  for(let start=0;start<ids.ads.length;start+=4) await Promise.all(ids.ads.slice(start,start+4).map(async x=>{
    const [ad,creative] = await Promise.all([
      graph.get<any>(x.adId,{fields:'id,name,account_id,campaign_id,adset_id,status,creative{id}'}),
      graph.get<any>(x.creativeId,{fields:['id',...Object.keys(x.creative)].join(',')}),
    ]);
    const planned=plan.ads.find(a=>a.key===x.key)!;
    changes.push(...differences({name:planned.label,account_id:plan.profile.accountId,campaign_id:ids.campaignId,adset_id:ids.adsetId,status:'PAUSED',creative:{id:x.creativeId}},ad,x.key));
    // Meta's observed creative-name rewrite preserves the first 99 characters and
    // appends a dated hash. Record that narrow cosmetic rewrite; media IDs and all
    // delivery/content controls still use the exact recursive comparison.
    let comparedCreative=creative;
    const requestedName=x.creative.name,returnedName=creative.name;
    if(typeof requestedName==='string'&&typeof returnedName==='string'&&returnedName!==requestedName
      &&returnedName.startsWith(requestedName.slice(0,99)+' ')
      &&/^\d{4}-\d{2}-\d{2}-[a-f0-9]{32}$/.test(returnedName.slice(Math.min(requestedName.length,99)+1))) {
      creativeNameNormalizations.push({creativeId:x.creativeId,requested:requestedName,returned:returnedName,reason:'Meta dated creative-name suffix with 99-character prefix'});
      comparedCreative={...creative,name:requestedName};
    }
    changes.push(...differences(x.creative,comparedCreative,x.key+'.creative'));
    for(const [feature,setting] of Object.entries(creative.degrees_of_freedom_spec?.creative_features_spec||{}))
      if((setting as any)?.enroll_status==='OPT_IN')changes.push(x.key+'.creative.unreviewed_enhancement.'+feature);
    for(const format of previewFormats(plan.profile,planned.kind)) {
      const preview=await graph.pages<any>(x.adId+'/previews',{ad_format:format});
      if(!preview.some(p=>typeof p.body==='string'&&p.body.length))changes.push(x.key+'.preview.'+format);
      else previewRefs.push({adId:x.adId,format});
    }
  }));
  return {matches:!changes.length,differences:[...new Set(changes)],previewRefs,creativeNameNormalizations,
    previewCoverage:plan.profile.placementMode==='automatic'?'reviewed_sample':'explicit_placements'};
}
