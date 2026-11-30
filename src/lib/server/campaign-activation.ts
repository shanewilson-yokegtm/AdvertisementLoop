import type { SupabaseClient } from '@supabase/supabase-js';
import type { CampaignState } from '../campaigns/contracts';
import { ApiError, dbError } from './api';

/** A separate activation instruction can target only an already published and verified paused build.
 * Receipts are scoped to this launch authorization; another campaign or an old launch cannot satisfy the gate. */
export async function assertPausedBuilds(db: SupabaseClient, state: CampaignState) {
  if (!state.launch || !state.brief?.channels.length)
    throw new ApiError(409, 'paused_build_required', 'Publish and verify the exact plan with delivery OFF before authorizing activation');
  const result = await db.from('campaign_execution_steps').select('channel,step,status,platform_ids,receipt')
    .eq('campaign_id', state.id).eq('launch_id', state.launch.id);
  if (result.error) throw dbError(result.error);
  for (const plan of state.brief.channels) {
    const build = result.data?.find(s => s.channel === plan.channel && s.step === 'build_paused' && s.status === 'succeeded');
    const verified = result.data?.find(s => s.channel === plan.channel && s.step === 'verify_paused' && s.status === 'succeeded');
    if (!build || !Object.keys(build.platform_ids || {}).length || verified?.receipt?.matches !== true)
      throw new ApiError(409, 'paused_build_required', `${plan.channel}: publish and verify the exact plan with delivery OFF before authorizing activation`);
  }
}
