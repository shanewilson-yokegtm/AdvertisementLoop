import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './api';

/** Rechecks current reviews and media state, including after package approval. */
export async function assertCreativePackageReady(db: SupabaseClient, versionIds: string[], actorId?: string): Promise<string> {
  const { data, error } = await db.rpc('creative_package_for_versions', { p_versions: versionIds, p_actor: actorId ?? null });
  if (error || typeof data !== 'string' || !data) {
    throw new ApiError(409, 'asset_package_not_ready', error?.message || 'All ad renditions must belong to one complete approved asset folder.');
  }
  return data;
}
