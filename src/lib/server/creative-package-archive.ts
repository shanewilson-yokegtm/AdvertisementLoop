import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, dbError, type Actor } from './api';

/** Remove/restore only the folder grouping; the database enforces ownership and readiness. */
export async function handleCreativePackageArchive(db: SupabaseClient, actor: Actor, id: string, body: unknown) {
  const input = z.object({ archived: z.boolean() }).strict().safeParse(body);
  if (!z.string().uuid().safeParse(id).success || !input.success)
    throw new ApiError(400, 'invalid', 'An exact folder ID and archived true or false are required.');
  const { data, error } = await db.rpc('archive_creative_package', {
    p_id: id, p_archived: input.data.archived, p_actor: actor.user_id,
  });
  if (error) throw dbError(error);
  return { folder: data };
}
