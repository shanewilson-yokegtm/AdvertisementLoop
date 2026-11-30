import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { inspectCreativeMedia } from './media-inspection';

export class StoredMediaError extends Error {
  constructor(public kind: 'invalid' | 'unavailable', message: string) { super(message); }
}
export type StoredMediaFacts = { sha256: string; sizeBytes: number; contentType: string; width: number | null; height: number | null; durationSec: number | null };

/** Facts come from the final uploaded bytes, including any embedded content credentials. */
export async function readStoredMedia(db: SupabaseClient, path: string, declaredType: string | null, nativeOnly = false, expectedSha256?: string | null): Promise<StoredMediaFacts> {
  const bucket = db.storage.from('ad-assets');
  const slash = path.lastIndexOf('/');
  const listed = await bucket.list(slash < 0 ? '' : path.slice(0, slash), { search: path.slice(slash + 1), limit: 5 });
  if (listed.error) throw new StoredMediaError('unavailable', 'The stored media could not be read for verification.');
  const object = listed.data?.find(x => x.name === path.slice(slash + 1));
  const metadata = object?.metadata as { size?: unknown; mimetype?: string } | undefined;
  const size = Number(metadata?.size), contentType = metadata?.mimetype || declaredType;
  const limit = contentType?.startsWith('image/') ? 30 * 1024 * 1024 : 200 * 1024 * 1024;
  if (!object || !Number.isSafeInteger(size) || size <= 0 || size > limit || !contentType)
    throw new StoredMediaError('invalid', 'The stored media size or type is missing or outside supported limits.');
  if (declaredType && declaredType !== contentType) throw new StoredMediaError('invalid', 'The stored media type differs from the saved or declared type.');
  const downloaded = await bucket.download(path);
  if (downloaded.error || !downloaded.data) throw new StoredMediaError('unavailable', 'The stored media could not be downloaded for verification.');
  const bytes = Buffer.from(await downloaded.data.arrayBuffer());
  if (bytes.length !== size) throw new StoredMediaError('invalid', 'The actual media bytes differ from the stored size.');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 && sha256 !== expectedSha256) throw new StoredMediaError('invalid', 'actual bytes differ from the pinned file.');
  const native = ['image/png', 'image/jpeg', 'video/mp4'].includes(contentType);
  if (nativeOnly && !native) throw new StoredMediaError('invalid', 'Creative media must use PNG, JPEG or H.264 MP4 encoding.');
  const geometry = native ? await inspectCreativeMedia(bytes, contentType) : null;
  return { sha256, sizeBytes: bytes.length, contentType,
    width: geometry?.width ?? null, height: geometry?.height ?? null, durationSec: geometry?.durationSec ?? null };
}
