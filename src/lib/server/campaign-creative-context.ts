import type { SupabaseClient } from '@supabase/supabase-js';
import type { CampaignState } from '../campaigns/contracts';
import { hostingConventions, hostingCampaignLabel } from '../campaigns/hosting';
import { ApiError, atLeast, dbError, resumeContext, withRecoveredSources, type Actor } from './api';

export type CreativeRef = { assetId: string; versionId: string };
const rows = (r: {data:any;error:any}): any[] => { if (r.error) throw dbError(r.error); return r.data || []; };

/** One read for a cross-chat handoff. No claims, uploads, saves, review changes or private processing drafts. */
export async function campaignCreativeContext(db: SupabaseClient, actor: Actor, campaignIds: string[], selections: CreativeRef[]) {
  const campaigns = campaignIds.length ? rows(await db.from('campaign_records').select('state').in('id', campaignIds)) : [];
  if (campaigns.length !== campaignIds.length) throw new ApiError(404,'not_found','One or more campaigns were not found.');
  const states = campaigns.map(r => r.state as CampaignState);
  const refs = [...new Map([...selections,...states.flatMap(s => s.preparation?.ads.filter(a => a.disposition === 'included').flatMap(a => a.renditions) || [])]
    .map(r => [r.assetId+':'+r.versionId,r])).values()];
  if (refs.length > 200) throw new ApiError(422,'too_many_assets','Request fewer campaigns or exact selections; at most 200 version references per context.');
  let items: any[] = []; let feedbackHasMore = false;
  if (refs.length) {
    const ids = [...new Set(refs.map(r => r.assetId))];
    const [ar,vr,rr,cr,mr] = await Promise.all([
      db.from('assets').select('id,concept_name,kind,format,owner_id,archived,latest_version').in('id',ids),
      db.from('versions').select('*').in('id',[...new Set(refs.map(r => r.versionId))]),
      db.from('reviews').select('version_id,status,reviewer,at').in('version_id',refs.map(r => r.versionId)),
      db.from('comments').select('id,asset_id,version_id,body,author,legacy_author,at_sec,status,decision,applied_in,deleted_at,created_at').in('asset_id',ids).order('created_at',{ascending:false}).limit(1001),
      db.from('members').select('user_id,display_name'),
    ]);
    const assets = rows(ar), versions = await withRecoveredSources(db,rows(vr)), reviews = rows(rr), comments = rows(cr), members = rows(mr);
    feedbackHasMore = comments.length > 1000;
    const name = (id: string) => members.find(m => m.user_id === id)?.display_name || null;
    const paths = [...new Set(versions.flatMap(v => [v.file_path,v.poster_path,v.source?.editable_path]).filter(Boolean))] as string[];
    let signed: Record<string,string> = {};
    if (paths.length) {
      const result = await db.storage.from('ad-assets').createSignedUrls(paths,3600);
      // Storage failure is reported as unavailable media/source, never as missing ownership or permission.
      signed = Object.fromEntries((result.data || []).filter(d => d.path && d.signedUrl).map(d => [d.path!,d.signedUrl!]));
    }
    items = refs.map(ref => {
      const a = assets.find(a => a.id === ref.assetId), v = versions.find(v => v.id === ref.versionId && v.asset_id === ref.assetId);
      if (!a || !v) return {...ref,status:'missing',approved:false};
      const review = reviews.find(r => r.version_id === v.id) || null;
      return {...ref,conceptName:a.concept_name,kind:a.kind,format:a.format,archived:a.archived,
        ownerName:name(a.owner_id),youCanManage:actor.role === 'admin' || atLeast(actor,'creator') && a.owner_id === actor.user_id,
        libraryPath:`/a/${a.id}?v=${v.id}`,review,approved:review?.status === 'approved',
        ready:!!v.file_path && v.render?.state === 'ready' && !v.qa?.some((q:any) => q.status === 'fail'),
        version:{...v,file_url:signed[v.file_path] || null,poster_url:signed[v.poster_path] || null,editable_url:signed[v.source?.editable_path] || null,...resumeContext(v,signed[v.source?.editable_path] || null)},
        feedback:comments.slice(0,1000).filter(c => c.asset_id === a.id && !c.deleted_at && c.status === 'open').map(c => ({...c,authorName:name(c.author) || c.legacy_author}))};
    });
  }
  // With no selected campaign/assets, return a compact discovery index, not hundreds of full get_ad results.
  const catalog = refs.length ? null : rows(await db.from('assets').select('id,concept_name,kind,format,latest_version').eq('archived',false).order('updated_at',{ascending:false}).limit(101));
  return {actor:{user_id:actor.user_id,display_name:actor.display_name,role:actor.role},conventions:hostingConventions,
    campaigns:states.map(state => ({state,displayName:state.preparation ? hostingCampaignLabel(state.id,state.preparation) : state.title})),
    assets:items,catalog:catalog?.slice(0,100) || null,catalogHasMore:!!catalog && catalog.length > 100,feedbackHasMore,
    observedAt:new Date().toISOString(),urls_expire_in_seconds:3600,
    instructions:'Reuse this packet for the current campaign revisions. Preserve saved copy; missing copy is a gap, not permission to write it. Download editable_url directly for an authorized adaptation; assembly needs only finished media. Refresh this packet after saves, review changes or URL expiry. Use get_ad only for unresolved history or truncated feedback. Missing source never authorizes a rebuild.'};
}
