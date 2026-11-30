import type { SupabaseClient } from '@supabase/supabase-js';
import type { CampaignState } from '../campaigns/contracts';
import { ApiError, dbError } from './api';

const unwrap = <T>(r: { data: T; error: any }): T => { if (r.error) throw dbError(r.error); return r.data; };

/** Every creative in the plan must be the exact approved, ready Ad Studio version with the declared dimensions.
 * Checked at approval, launch authorization, and again by the executor before any external step. */
export async function assertAssetsReady(db: SupabaseClient, state: CampaignState, channel?: string) {
  const refs = (state.brief?.channels || []).filter(p => !channel || p.channel === channel).flatMap(p => p.creatives);
  if (!refs.length) return;
  // Brief validation bounds this set to 40 renditions. Check exact versions in three reads for the entire gate.
  const versionIds = [...new Set(refs.map(c => c.versionId))];
  const [ar, vr, rr] = await Promise.all([
    db.from('assets').select('id,archived').in('id', [...new Set(refs.map(c => c.assetId))]),
    db.from('versions').select('id,asset_id,file_path,render,qa,width,height').in('id', versionIds),
    db.from('reviews').select('version_id,status').in('version_id', versionIds),
  ]);
  const assets = unwrap(ar), versions = unwrap(vr), reviews = unwrap(rr);
  for (const c of refs) {
    const asset = assets?.find(a => a.id === c.assetId);
    const version = versions?.find(v => v.id === c.versionId && v.asset_id === c.assetId);
    const review = reviews?.find(r => r.version_id === c.versionId);
    if (!asset || asset.archived || !version || !version.file_path || version.render?.state !== 'ready' || review?.status !== 'approved'
      || version.qa?.some((q: any) => q.status === 'fail') || version.width !== c.width || version.height !== c.height)
      throw new ApiError(409, 'asset_not_ready', `Creative ${c.versionId} must be an approved, ready Ad Studio version on a non-archived asset with the declared dimensions`);
  }
}
