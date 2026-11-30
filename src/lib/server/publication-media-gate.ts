import type { SupabaseClient } from '@supabase/supabase-js';
import type { PublicationPlan } from '../campaigns/publication';
import { renditionDimensionsValid, metaEncodingValid } from '../creative-requirements';
import { readStoredMedia } from './stored-media';

/** Run on authorization and every execution/resume, before the first provider mutation.
 * The caller cannot supply a probe or a successful inspection receipt. */
export async function assertPublicationMedia(db: SupabaseClient, plan: PublicationPlan) {
  const checked = new Set<string>();
  for (const ad of plan.ads) for (const r of ad.media) {
    const identity = `${ad.kind}:${r.format}:${r.versionId}`;
    if (checked.has(identity)) continue;
    await inspectStoredCreative(db, r, ad.kind, ad.key);
    checked.add(identity);
  }
}

export async function inspectStoredCreative(db: SupabaseClient, r: PublicationPlan['ads'][number]['media'][number], kind: string, label: string, options: { recoverMissing?: boolean } = {}) {
    const result = await db.from('versions').select('id,asset_id,file_path,sha256,size_bytes,content_type,width,height').eq('id', r.versionId).maybeSingle();
    const v = result.data;
    const missing = !!v && [v.sha256,v.width,v.height,v.content_type,v.size_bytes].some(value => value == null);
    if (result.error || !v || v.asset_id !== r.assetId || !v.file_path
      || (v.sha256 != null && !/^[a-f0-9]{64}$/.test(v.sha256))
      || (!options.recoverMissing && (!/^[a-f0-9]{64}$/.test(v.sha256 || '') || v.sha256 !== r.sha256 || v.content_type !== r.contentType || v.width !== r.width || v.height !== r.height))
      || (options.recoverMissing && ((v.sha256 != null && r.sha256 != null && v.sha256 !== r.sha256)
        || (v.content_type != null && r.contentType != null && v.content_type !== r.contentType)
        || (v.width != null && r.width != null && v.width !== r.width) || (v.height != null && r.height != null && v.height !== r.height))))
      throw new Error(`${label} / ${r.format}: exact saved media metadata or checksum is missing or changed.`);
    let facts: Awaited<ReturnType<typeof readStoredMedia>>;
    try { facts = await readStoredMedia(db,v.file_path,v.content_type || r.contentType || null,true,v.sha256 || r.sha256); }
    catch (error) { throw new Error(`${label} / ${r.format}: ${error instanceof Error ? error.message : 'media could not be verified.'}`); }
    if ((v.sha256 != null && facts.sha256 !== v.sha256) || (r.sha256 != null && facts.sha256 !== r.sha256))
      throw new Error(`${label} / ${r.format}: actual bytes differ from the pinned file.`);
    if (v.size_bytes != null && Number(v.size_bytes) !== facts.sizeBytes) throw new Error(`${label} / ${r.format}: actual bytes differ from the saved storage size.`);
    if ((v.width != null && v.width !== facts.width) || (v.height != null && v.height !== facts.height)
      || (r.width != null && r.width !== facts.width) || (r.height != null && r.height !== facts.height)
      || (r.contentType != null && r.contentType !== facts.contentType)
      || !renditionDimensionsValid(r.format, facts.width!, facts.height!) || !metaEncodingValid(kind, facts.contentType))
      throw new Error(`${label} / ${r.format}: actual encoding or dimensions do not match its placement rendition.`);
    if (missing && options.recoverMissing) {
      const recovered = await db.rpc('recover_version_media_metadata',{p_version:v.id,p_file_path:v.file_path,p_sha256:facts.sha256,
        p_width:facts.width,p_height:facts.height,p_content_type:facts.contentType,p_size_bytes:facts.sizeBytes});
      if (recovered.error || !recovered.data || recovered.data.file_path !== v.file_path || recovered.data.sha256 !== facts.sha256
        || recovered.data.width !== facts.width || recovered.data.height !== facts.height || recovered.data.content_type !== facts.contentType
        || Number(recovered.data.size_bytes) !== facts.sizeBytes)
        throw new Error(`${label} / ${r.format}: verified missing media metadata could not be recorded safely.`);
    }
    return {width:facts.width!,height:facts.height!,contentType:facts.contentType,durationSec:facts.durationSec,
      sha256:facts.sha256,sizeBytes:facts.sizeBytes,recovered:missing && !!options.recoverMissing};
}
