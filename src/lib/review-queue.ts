import { assetVersionPath } from '@/lib/creative-loop';
import { assetLibraryPath, type LibraryRange } from '@/lib/library-review';

type Ref = { assetId: string; versionId: string };
export type ReviewQueue = { items: Ref[]; returnPath: string };
const storageKey = 'yoke-review-queue';

export function startReviewQueue(items: Ref[], query: string, range: LibraryRange = 'week') {
  sessionStorage.setItem(storageKey, JSON.stringify({ items, returnPath: reviewLibraryPath(query, range) }));
}
export function reviewLibraryPath(query = '', range: LibraryRange = 'week') {
  return assetLibraryPath('review', range, query);
}
export const reviewPath = (r: Ref) => assetVersionPath(r.assetId, r.versionId) + '&review=1';
export function readReviewQueue(): ReviewQueue | null {
  try {
    const q = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (!Array.isArray(q?.items) || q.items.length > 1000 || !q.items.every((r: Ref) => typeof r.assetId === 'string' && typeof r.versionId === 'string')) return null;
    const u = new URL(q.returnPath, 'https://local.invalid');
    if (u.origin !== 'https://local.invalid' || u.pathname !== '/' || u.searchParams.get('view') !== 'review') return null;
    return { items: q.items, returnPath: u.pathname + u.search };
  } catch { return null; }
}

type Facts = { assets: { id: string; archived: boolean; latest_version: number }[];
  versions: { id: string; asset_id: string; version: number }[]; reviews: { version_id: string }[] };
/** Check current shared decisions before moving. A saved queue never authorizes a stale review. */
export async function nextReviewPath(queue: ReviewQueue, current: Ref, read: (refs: Ref[]) => Promise<Facts>) {
  const index = queue.items.findIndex(r => r.assetId === current.assetId && r.versionId === current.versionId);
  if (index < 0) return queue.returnPath;
  const remaining = queue.items.slice(index + 1);
  for (let offset = 0; offset < remaining.length; offset += 50) {
    const batch = remaining.slice(offset, offset + 50);
    const facts = await read(batch);
    const next = batch.find(r => {
      const a = facts.assets.find(a => a.id === r.assetId);
      const v = facts.versions.find(v => v.id === r.versionId && v.asset_id === r.assetId);
      return a && !a.archived && v && a.latest_version === v.version && !facts.reviews.some(d => d.version_id === r.versionId);
    });
    if (next) return reviewPath(next);
  }
  return queue.returnPath;
}
