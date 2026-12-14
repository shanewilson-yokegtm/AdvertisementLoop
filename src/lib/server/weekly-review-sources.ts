/** Read-only inputs for Weekly Review. Each reader returns a normalized snapshot or throws; the caller keeps the last
 * successful snapshot when a read fails. No reader has a mutation method, and no contact detail leaves the tracker reader. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { SignJWT, importPKCS8 } from 'jose';
import { graphReader, enrichCreativeImages, resolveYokeFormFill, MetaReportingError, type Config } from './meta-reporting';
import { destination, numeric, safeMediaUrl, type Ad, type AdSet, type Insight } from '../performance/model';
import type { LibraryInput, MetaAd, MetaAdSet, MetaInput, PagesInput, ReviewKey, SignupCount, SignupInput } from '../weekly-review/model';

const minor = (v?: string) => v == null || v === '' ? null : Math.round(Number(v));
function audienceOf(t: any): string {
  if (!t || typeof t !== 'object') return 'Unknown';
  const list = (v: any): any[] => Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [];
  const custom = list(t.custom_audiences).map(c => c?.name || c?.id).filter(Boolean);
  const geo = list(t.geo_locations?.countries).join(' + ');
  const kind = custom.length ? custom.join(', ') : t.targeting_automation?.advantage_audience ? 'Advantage+ audience' : list(t.flexible_spec).length ? 'Interest targeting' : 'Broad';
  return [kind, geo, t.age_min ? `${t.age_min}–${t.age_max || 65}` : ''].filter(Boolean).join(' · ');
}

/** Five batched Graph reads for the whole scope, however many ads spent. Paused, expired and ended ads stay in. */
export async function readMetaWeek(config: Config, key: ReviewKey, now: Date, fetcher: typeof fetch = fetch): Promise<MetaInput> {
  if (config.accountId !== key.accountId) throw new MetaReportingError('configuration', 'The reporting credential is configured for a different ad account.', 503);
  const graph = graphReader(config, fetcher); const account = `act_${config.accountId}`; const ids = key.scope.map(s => s.id);
  const filtering = JSON.stringify([{ field: 'campaign.id', operator: 'IN', value: ids }]);
  const [info, insights, ads, adSets, campaigns, custom] = await Promise.all([
    graph.get<{ id: string; name: string; currency: string; timezone_name: string }>(account, { fields: 'id,name,currency,timezone_name' }),
    graph.pages<Insight>(`${account}/insights`, { level: 'ad', filtering, time_range: JSON.stringify({ since: key.weekStart, until: key.weekEnd }),
      fields: 'ad_id,ad_name,adset_id,campaign_id,spend,impressions,inline_link_clicks,actions,conversions', use_unified_attribution_setting: 'true', action_report_time: 'impression' }),
    graph.pages<Ad & { created_time?: string }>(`${account}/ads`, { filtering, fields: 'id,name,campaign_id,adset_id,effective_status,created_time,creative{id,thumbnail_url,image_url,image_hash,video_id,url_tags,object_story_spec,asset_feed_spec}' }),
    graph.pages<AdSet & { budget_remaining?: string }>(`${account}/adsets`, { filtering, fields: 'id,name,campaign_id,effective_status,daily_budget,lifetime_budget,budget_remaining,optimization_goal,start_time,end_time,targeting,promoted_object' }),
    graph.pages<{ id: string; name: string; effective_status?: string }>(`${account}/campaigns`, { filtering: JSON.stringify([{ field: 'id', operator: 'IN', value: ids }]), fields: 'id,name,effective_status' }),
    graph.pages<{ id: string; name: string }>(`${account}/customconversions`, { fields: 'id,name' }).catch(() => []),
  ]);
  try { await enrichCreativeImages(ads, account, graph); } catch { /* Thumbnails remain; a preview gap never hides a row. */ }
  const videoIds = [...new Set(ads.map(a => a.creative?.video_id || a.creative?.asset_feed_spec?.videos?.[0]?.video_id).filter((v): v is string => !!v))].slice(0, 50);
  let videos: Record<string, { source?: string; picture?: string }> = {};
  if (videoIds.length) try { videos = await graph.get(``, { ids: videoIds.join(','), fields: 'source,picture' }); } catch { /* Playable source is optional. */ }
  const formfill = resolveYokeFormFill(custom, adSets, insights, config.yokeFormFillConversionId) || null;
  const rows = new Map(insights.map(r => [r.ad_id!, r]));
  const known = new Set(ads.map(a => a.id));
  for (const r of insights) if (r.ad_id && !known.has(r.ad_id)) { ads.push({ id: r.ad_id, name: r.ad_name || r.ad_id, campaign_id: r.campaign_id!, adset_id: r.adset_id!, effective_status: 'ARCHIVED' }); known.add(r.ad_id); }
  const eventOf = (s: AdSet) => { const p = s.promoted_object as any; if (!p) return null; try { return p.custom_event_str || JSON.parse(p.pixel_rule || '{}')?.and?.[0]?.event?.eq || p.custom_event_type || null; } catch { return p.custom_event_type || null; } };
  return { asOf: now.toISOString(), mode: 'live', account: { id: config.accountId, name: info.name, currency: info.currency, timezone: info.timezone_name }, formfill: formfill ? { name: formfill.name, actionType: formfill.actionType } : null,
    campaigns: campaigns.map(c => ({ id: c.id, name: c.name, status: c.effective_status || 'UNKNOWN' })),
    adSets: adSets.map((s): MetaAdSet => ({ adSetId: s.id, name: s.name, campaignId: s.campaign_id, status: s.effective_status || 'UNKNOWN',
      budgetType: numeric(s.lifetime_budget) > 0 ? 'lifetime' : numeric(s.daily_budget) > 0 ? 'daily' : null, budgetMinor: minor(numeric(s.lifetime_budget) > 0 ? s.lifetime_budget : s.daily_budget), remainingMinor: minor(s.budget_remaining),
      startTime: s.start_time ? new Date(s.start_time).toISOString() : null, endTime: s.end_time ? new Date(s.end_time).toISOString() : null, audience: audienceOf(s.targeting), optimization: s.optimization_goal || null, conversionEvent: eventOf(s) })),
    ads: ads.map((a): MetaAd => {
      const r = rows.get(a.id); const c = a.creative; const videoId = c?.video_id || c?.asset_feed_spec?.videos?.[0]?.video_id || null;
      const events = formfill && r ? (formfill.metric === 'conversions' ? r.conversions : r.actions)?.find(x => x.action_type === formfill.actionType) : null;
      return { adId: a.id, name: a.name, campaignId: a.campaign_id, adSetId: a.adset_id, creativeId: c?.id || null, status: a.effective_status || 'UNKNOWN', createdTime: a.created_time ? new Date(a.created_time).toISOString() : null,
        format: videoId ? 'video' : c?.image_hash || c?.image_url || c?.images?.length ? 'static' : 'unknown',
        thumbnailUrl: safeMediaUrl(videoId ? videos[videoId]?.picture || c?.thumbnail_url : c?.image_url || c?.thumbnail_url) || null, videoId, videoUrl: safeMediaUrl(videoId ? videos[videoId]?.source : undefined) || null,
        imageHash: c?.image_hash || c?.asset_feed_spec?.images?.[0]?.hash || null, landingUrl: destination(a),
        spend: numeric(r?.spend), impressions: numeric(r?.impressions), clicks: numeric(r?.inline_link_clicks), formfills: formfill ? numeric(events?.value) : null };
    }).sort((a, b) => a.adId.localeCompare(b.adId)) };
}

/** Recorded role and enrichment only. Not buyer quality: that is who gets through to the platform, not reported yet. */
export const FIT_RULE = 'Role and enrichment as recorded · not buyer quality';
const IN_HOUSE = ['gtm engineer / revops', 'founder / small team', 'sales leader'];
/** Aggregate tracker rows by recorded Meta ad ID. Names, emails and notes are read only to be discarded here. */
export function aggregateSignups(values: string[][], key: ReviewKey, asOf: string, sourceRef: string, lastSync: string | null, mode: SignupInput['mode'] = 'live'): SignupInput {
  const header = (values[0] || []).map(h => String(h).trim().toLowerCase()); const col = (name: string) => header.findIndex(h => h.startsWith(name));
  const at = { date: col('signup date (pt)'), ad: col('ad'), role: col('signup role'), enrichment: col('enrichment'), counted: col('counted'), hubspot: col('hubspot id'), adId: col('meta ad id'), crm: col('crm relationship'), fit: col('buyer fit') };
  for (const need of ['date', 'counted', 'adId', 'crm'] as const) if (at[need] < 0) throw new Error(`Signup tracker is missing its "${need}" column.`);
  const zero = (): SignupCount => ({ signups: 0, newContacts: 0, identifiableNew: 0, fit: 0, notFit: 0, unknownFit: 0 });
  const byAd: SignupInput['byAd'] = {}; const unmatched = { ...zero(), reasons: {} as Record<string, number> }; const seen = new Set<string>(); let excluded = 0;
  for (const row of values.slice(1)) {
    const day = String(row[at.date] || '').slice(0, 10); if (day < key.weekStart || day > key.weekEnd) continue;
    if (!/^yes/i.test(String(row[at.counted] || ''))) { excluded++; continue; }
    const person = String(row[at.hubspot] || '') || `row-${seen.size}`; if (seen.has(person)) continue; seen.add(person);
    const adId = String(row[at.adId] || '').trim(); const enrichment = String(row[at.enrichment] || '').toLowerCase(); const role = String(row[at.role] || '').toLowerCase();
    const explicit = at.fit >= 0 ? String(row[at.fit] || '').toLowerCase() : '';
    const fit = explicit ? (/^(yes|fit)/.test(explicit) ? 'fit' : /^(no|not)/.test(explicit) ? 'notFit' : 'unknownFit')
      : ['verified', 'likely'].includes(enrichment) && IN_HOUSE.includes(role) ? 'fit' : ['verified', 'likely', 'company only'].includes(enrichment) && role === 'agency' ? 'notFit' : 'unknownFit';
    const isNew = /^new contact/i.test(String(row[at.crm] || '')); const identifiable = isNew && ['verified', 'likely', 'company only'].includes(enrichment);
    const label = String(row[at.ad] || '');
    const bucket: SignupCount = /^\d{6,}$/.test(adId) ? (byAd[adId] ||= { ...zero(), label }) : unmatched;
    if (bucket === unmatched) unmatched.reasons[label || 'No ad recorded'] = (unmatched.reasons[label || 'No ad recorded'] || 0) + 1;
    bucket.signups++; if (isNew) bucket.newContacts++; if (identifiable) bucket.identifiableNew++; bucket[fit]++;
  }
  return { asOf, mode, sourceRef, lastSync, fitRule: at.fit >= 0 ? 'Tracker "Buyer fit" column' : FIT_RULE, timezone: 'America/Los_Angeles', byAd, unmatched, excluded };
}

export type TrackerConfig = { sheetId: string; serviceAccount: { client_email: string; private_key: string } };
export function trackerConfig(env: Record<string, string | undefined>): TrackerConfig | null {
  if (!env.SIGNUP_TRACKER_SHEET_ID || !env.GOOGLE_SERVICE_ACCOUNT_JSON) return null;
  try { const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON); return sa.client_email && sa.private_key ? { sheetId: env.SIGNUP_TRACKER_SHEET_ID, serviceAccount: sa } : null; } catch { return null; }
}
/** The authorized equivalent of opening the tracker: a read-only service account shared on that one sheet. */
export async function readSignupTracker(config: TrackerConfig, key: ReviewKey, now: Date, fetcher: typeof fetch = fetch): Promise<SignupInput> {
  const iat = Math.floor(now.getTime() / 1000);
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' }).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(config.serviceAccount.client_email).setAudience('https://oauth2.googleapis.com/token').setIssuedAt(iat).setExpirationTime(iat + 300).sign(await importPKCS8(config.serviceAccount.private_key, 'RS256'));
  const tokenResponse = await fetcher('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(15_000) });
  if (!tokenResponse.ok) throw new Error('The signup tracker credential was refused.');
  const { access_token } = await tokenResponse.json() as { access_token: string };
  const read = async (range: string) => {
    const r = await fetcher(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.sheetId)}/values/${encodeURIComponent(range)}`, { headers: { Authorization: `Bearer ${access_token}` }, cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(r.status === 403 || r.status === 404 ? 'The signup tracker is not shared with the reporting service account.' : 'The signup tracker did not respond.');
    return ((await r.json()) as { values?: string[][] }).values || [];
  };
  const [rows, sync] = await Promise.all([read('Signups!A1:T5000'), read("'Sync checks'!A12:B12").catch(() => [])]);
  return aggregateSignups(rows, key, now.toISOString(), `Google Sheet ${config.sheetId} · Signups`, sync[0]?.[1] || null);
}

/** Folders with their exact pinned renditions, plus Meta ads this app published itself (a durable receipt, not a name match). */
export async function readLibrary(db: SupabaseClient, now: Date): Promise<LibraryInput> {
  const need = <T>(r: { data: T | null; error: any }): T => { if (r.error) throw new Error('Library read failed.'); return r.data as T; };
  const [folders, renditions, published] = await Promise.all([
    db.from('creative_packages').select('id,name,kind,state,archived_at').limit(1000), db.from('creative_package_renditions').select('package_id,format,version_id').limit(5000),
    db.from('campaign_publication_operations').select('campaign_id,operation_key,provider_id,payload,status,kind').eq('kind', 'ad').eq('status', 'succeeded').limit(1000),
  ]);
  const pins = need<any[]>(renditions);
  const ops = (published.error ? [] : published.data || []).filter((o: any) => o.provider_id);
  // A published ad's exact versions are the renditions saved on its campaign preparation under the same ad key.
  const campaignIds = [...new Set(ops.map((o: any) => String(o.campaign_id)))];
  const records = campaignIds.length ? await db.from('campaign_records').select('id,state').in('id', campaignIds) : { data: [], error: null };
  const prepared = new Map((records.error ? [] : records.data || []).map((r: any) => [r.id, r.state?.preparation?.ads || []]));
  return { asOf: now.toISOString(), mode: 'live',
    folders: need<any[]>(folders).filter(f => !f.archived_at).map(f => ({ id: f.id, name: f.name, kind: f.kind, state: f.state,
      renditions: pins.filter(p => p.package_id === f.id).map(p => ({ format: p.format, versionId: p.version_id, assetId: String(p.version_id).replace(/_v\d+$/, '') })).sort((a, b) => a.format.localeCompare(b.format)) })).sort((a, b) => a.id.localeCompare(b.id)),
    published: ops.map((o: any) => {
      const ad = (prepared.get(String(o.campaign_id)) || []).find((x: any) => o.operation_key === `ad:${x.key}` || String(o.operation_key).startsWith(`ad:${x.key}:retry:`));
      const versions = (ad?.renditions || []).map((v: any) => ({ format: String(v.format), assetId: String(v.assetId), versionId: String(v.versionId) }));
      const folder = pins.find(p => versions.some((v: any) => v.versionId === p.version_id));
      return { adId: String(o.provider_id), campaignId: String(o.campaign_id), folderId: folder?.package_id || null, versions };
    }).filter((p: any) => p.versions.length).sort((a: any, b: any) => a.adId.localeCompare(b.adId)) };
}

/** One GET per distinct landing URL on an allowlisted host. Redirects are followed only by the platform fetch, never to private hosts we choose. */
export async function checkPages(urls: string[], hosts: string[], now: Date, fetcher: typeof fetch = fetch): Promise<PagesInput> {
  const checks: PagesInput['checks'] = {};
  await Promise.all([...new Set(urls)].sort().slice(0, 40).map(async raw => {
    let url: URL; try { url = new URL(raw); } catch { checks[raw] = { status: null, ok: false, note: 'Invalid URL' }; return; }
    if (url.protocol !== 'https:' || !hosts.some(h => url.hostname === h || url.hostname.endsWith('.' + h))) { checks[raw] = { status: null, ok: true, note: 'Not checked · host not allowlisted' }; return; }
    try { const r = await fetcher(url, { method: 'GET', redirect: 'follow', cache: 'no-store', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'YokeAdStudio-WeeklyReview/1.0' } }); checks[raw] = { status: r.status, ok: r.status >= 200 && r.status < 400, note: null }; }
    catch { checks[raw] = { status: null, ok: false, note: 'No response' }; }
  }));
  return { asOf: now.toISOString(), mode: 'live', checks };
}
