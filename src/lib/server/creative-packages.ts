import * as z from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, atLeast, dbError, type Actor } from './api';
import { inspectStoredCreative } from './publication-media-gate';
import { mediaRuntimeSelfcheck } from './media-selfcheck';
import { handleCreativePackageArchive } from './creative-package-archive';
import { renditionLabels } from '../library-review';

const uuid = z.string().uuid();
const format = z.enum(['square', 'feed45', 'stories', 'reels', 'vertical']);
const approvalVersions = z.partialRecord(z.enum(['square', 'feed45', 'vertical', 'reels']), z.string().min(3).max(120));
const unwrap = <T>(r: { data: T; error: any }): T => { if (r.error) throw dbError(r.error); return r.data; };

/** Shared browser/API/MCP operations; callers never submit inspection attestations. */
export async function handleCreativePackages(db: SupabaseClient, actor: Actor, method: string, path: string[], body: unknown) {
  const [id, action] = path;
  if (method === 'GET' && id === 'runtime' && !action) return mediaRuntimeSelfcheck();
  if (method === 'GET' && !id) return {
    items: unwrap(await db.from('creative_package_readiness').select('*').order('created_at', { ascending: false }).limit(200)),
    renditions: unwrap(await db.from('creative_package_renditions').select('*').limit(800)),
    members: unwrap(await db.from('creative_package_assets').select('*').limit(2000)),
  };
  if (method === 'POST' && !id) {
    const input = z.object({ name: z.string().trim().min(1).max(160), kind: z.enum(['static', 'motion']), versionId: z.string().min(3).max(120) }).strict().parse(body);
    return unwrap(await db.rpc('submit_creative_concept', { p_name: input.name, p_kind: input.kind, p_version: input.versionId, p_actor: actor.user_id }));
  }
  if (method === 'POST' && id === 'from-approved-asset' && !action) {
    if (!atLeast(actor, 'approver')) throw new ApiError(403, 'forbidden', 'An approver must approve the exact concept asset.');
    const parsed = z.object({ assetId: z.string().min(3).max(120), versionId: z.string().min(3).max(120) }).strict().safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'invalid', 'The exact assetId and versionId are required.');
    const input = parsed.data;
    const result = unwrap(await db.rpc('approve_asset_for_production', { p_asset: input.assetId, p_version: input.versionId, p_actor: actor.user_id }));
    const missing: string[] = result.missingFormats;
    const title = `${result.folder.name} — campaign assets`;
    const handoff = `${title}\n\nName this chat ${JSON.stringify(title)} and retain the exact ad name in its title. Use /yoke-ad-builder-v2 with the Ad Studio connector. Continue approved concept folder ${result.folder.id}, source asset ${result.source.assetId}, exact source version ${result.source.versionId}. `
      + 'Read get_asset_folder for that exact folder and get_ad for that exact asset. Retrieve the approved version and its downloadable editable source through the connector; verify the original source and dependencies. If source is missing, report or recover that exact original source instead of rebuilding from a preview. '
      + 'Preserve the approved concept, copy and existing exact folder renditions. '
      + (missing.length ? `Prepare only the missing native formats locally: ${missing.join(', ')} (square 1080×1080, feed45 1080×1350, stories and reels each 1080×1920). Check the current folder first so completed work is reused. ` : 'All native formats are already attached. Review the exact complete set; do not generate duplicate assets. ')
      + 'Show the completed files for review and ask exactly "Ready to upload to the ad library?" Wait for the person’s yes before any Library record, upload or save, including revised checkpoints. Approval of the concept and this continuation are not upload permission. After that confirmation, save only the confirmed files into this same approved-concept folder using its folder_id, attach their exact versions with set_folder_rendition, and request human review of the complete folder. Nothing is published or finally folder-approved by this handoff.';
    // Claude Desktop pre-fills the Cowork composer; the person still presses Send.
    // IDs are bounded above; cap prompt text to the documented 14,000-character limit.
    const launchUrl = 'claude://cowork/new?q=' + encodeURIComponent(handoff.slice(0,14_000));
    return { ...result, link: '/#concept-' + result.folder.id, production: {
      status: missing.length ? 'awaiting_production' : 'ready_for_review', automatic: false, handoff, launchUrl,
    } };
  }
  uuid.parse(id);
  if (method === 'GET' && !action) return {
    folder: unwrap(await db.from('creative_package_readiness').select('*').eq('id', id).maybeSingle()),
    renditions: unwrap(await db.from('creative_package_renditions').select('*').eq('package_id', id)),
    members: unwrap(await db.from('creative_package_assets').select('*').eq('package_id', id)),
  };
  if (method !== 'POST') throw new ApiError(404, 'not_found', 'Unknown asset folder operation.');
  if (action === 'archive') return handleCreativePackageArchive(db,actor,id,body);
  if (action === 'set-concept') {
    const input = z.object({ versionId: z.string().min(3).max(120) }).strict().parse(body);
    return unwrap(await db.rpc('set_creative_concept', { p_id: id, p_version: input.versionId, p_actor: actor.user_id }));
  }
  if (action === 'assets') {
    const input = z.object({ assetId: z.string().min(3).max(120) }).strict().parse(body);
    return unwrap(await db.rpc('link_creative_package_asset', { p_id: id, p_asset: input.assetId, p_actor: actor.user_id }));
  }
  if (action === 'approve-concept') {
    z.object({}).strict().parse(body ?? {});
    return unwrap(await db.rpc('approve_creative_concept', { p_id: id, p_actor: actor.user_id }));
  }
  if (action === 'renditions') {
    const input = z.object({ format, versionId: z.string().min(3).max(120) }).strict().parse(body);
    return unwrap(await db.rpc('set_creative_rendition', { p_id: id, p_format: input.format, p_version: input.versionId, p_actor: actor.user_id }));
  }
  if (action !== 'approve' && action !== 'inspect') throw new ApiError(404, 'not_found', 'Unknown asset folder operation.');
  const input = z.object({ versions: approvalVersions.optional() }).strict().safeParse(body ?? {});
  if (!input.success || (action === 'inspect' && input.data.versions)) throw new ApiError(400, 'invalid', 'Invalid folder review selection.');
  if (action === 'approve' && !atLeast(actor, 'approver')) throw new ApiError(403, 'forbidden', 'An approver must review the finished asset folder.');
  const folder = unwrap(await db.from('creative_packages').select('*').eq('id', id).maybeSingle());
  if (!folder) throw new ApiError(404, 'not_found', 'Asset folder not found.');
  if (action === 'inspect' && !atLeast(actor,'approver') && !(folder.owner_id === actor.user_id && atLeast(actor,'creator')))
    throw new ApiError(403,'forbidden','The folder owner or an approver must check its saved files.');
  const renditions = unwrap(await db.from('creative_package_renditions').select('*').eq('package_id', id));
  const versions = Object.fromEntries((renditions || []).map(r => [r.format, r.version_id]));
  const required = ['square', 'feed45', 'vertical', ...(folder.requires_reels === false ? [] : ['reels'])];
  const changed = input.data.versions && Object.keys(renditionLabels).filter(f => versions[f] !== input.data.versions?.[f as keyof typeof renditionLabels]);
  if (changed?.length) {
    const labels = changed.map(f => renditionLabels[f as keyof typeof renditionLabels]).join(', ');
    throw new ApiError(409, 'folder_changed', `${labels} changed. Open the folder again to review the current files.`);
  }
  if (!renditions?.length || (action === 'approve' && !required.every(f => versions[f])))
    throw new ApiError(409, 'folder_incomplete', action === 'inspect' ? 'This folder has no saved renditions to check yet.' : 'Attach every required campaign asset before approving the folder.');
  const inspectedVersionIds: string[] = [], recoveredVersionIds: string[] = [];
  for (const r of renditions) {
    const label = renditionLabels[r.format as keyof typeof renditionLabels] || r.format;
    const v = unwrap(await db.from('versions').select('*').eq('id', r.version_id).maybeSingle());
    if (!v) throw new ApiError(409, 'media_missing', `${label}: the saved file is missing.`);
    try {
      const actual = await inspectStoredCreative(db, { assetId: v.asset_id, versionId: v.id, format: r.format === 'reels' ? 'vertical' : r.format,
        width: v.width, height: v.height, contentType: v.content_type, sha256: v.sha256 }, folder.kind, folder.name, {recoverMissing:true});
      unwrap(await db.rpc('creative_package_record_inspection', { p_version: v.id, p_sha256: actual.sha256,
        p_width: actual.width, p_height: actual.height, p_content_type: actual.contentType }));
      inspectedVersionIds.push(v.id); if (actual.recovered) recoveredVersionIds.push(v.id);
    } catch (e) { throw new ApiError(409, 'media_gate_failed', `${label}: ${e instanceof Error ? e.message : 'Actual file inspection failed.'}`); }
  }
  if (action === 'inspect') return {folder:unwrap(await db.from('creative_package_readiness').select('*').eq('id',id).single()),inspectedVersionIds,recoveredVersionIds};
  return unwrap(await db.rpc('approve_creative_package_renditions', { p_id: id, p_versions: versions, p_actor: actor.user_id }));
}
