import { providerPosition, providerCta, targeting, mediaFormats, type PublicationPlan } from '../campaigns/publication';
import { hostingHash } from '../campaigns/hosting';

export class MetaPublicationError extends Error {
  constructor(public code: string, message: string, public definite = false) { super(message); }
}
export type MetaWriteConfig = { token: string; accountId: string; pageId: string; version: string; enabled: boolean };
export function publicationConfig(env: NodeJS.ProcessEnv = process.env): MetaWriteConfig | null {
  if (!env.META_PUBLISH_ACCESS_TOKEN || !/^\d+$/.test(env.META_AD_ACCOUNT_ID || '')
    || !/^\d+$/.test(env.META_PUBLISH_PAGE_ID || '') || !/^v\d+\.\d+$/.test(env.META_API_VERSION || '')) return null;
  return { token: env.META_PUBLISH_ACCESS_TOKEN, accountId: env.META_AD_ACCOUNT_ID!, pageId: env.META_PUBLISH_PAGE_ID!,
    version: env.META_API_VERSION!, enabled: env.META_PUBLICATION_ENABLED === 'true' };
}
export function metaPublicationGraph(config: MetaWriteConfig, fetcher: typeof fetch = fetch) {
  if (!/^\d+$/.test(config.accountId) || !/^\d+$/.test(config.pageId) || !/^v\d+\.\d+$/.test(config.version)) throw new MetaPublicationError('configuration', 'Invalid fixed Meta account, Page or API version.', true);
  const account = `act_${config.accountId}`;
  async function request<T>(method: 'GET' | 'POST', path: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!/^(?:me\/permissions|(?:act_)?\d+(?:\/[a-z_]+)?)$/.test(path)) throw new MetaPublicationError('path', 'Invalid Meta resource path.', true);
    if (method === 'POST') {
      if (!config.enabled) throw new MetaPublicationError('disabled', 'Meta publication is disabled on this server.', true);
      if (!['campaigns', 'adsets', 'adcreatives', 'ads', 'adimages', 'advideos'].some(edge => path === account + '/' + edge))
        throw new MetaPublicationError('scope', 'Only new account-scoped paused publication objects may be created.', true);
      if (['campaigns', 'adsets', 'ads'].some(edge => path.endsWith('/' + edge)) && params.status !== 'PAUSED')
        throw new MetaPublicationError('delivery', 'Campaign, ad sets and ads must be created with delivery OFF.', true);
    }
    const url = new URL(`https://graph.facebook.com/${config.version}/${path}`);
    const values = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]));
    if (method === 'GET') Object.entries(values).forEach(([k, v]) => url.searchParams.set(k, v));
    let response: Response;
    try { response = await fetcher(url, { method, headers: { Authorization: `Bearer ${config.token}` },
      ...(method === 'POST' ? { body: new URLSearchParams(values) } : {}), cache: 'no-store', signal: AbortSignal.timeout(25_000) }); }
    catch { throw new MetaPublicationError('network', 'Meta response was not received; an external effect may exist. Reconcile before retrying.'); }
    let body: any;
    try { body = await response.json(); } catch { throw new MetaPublicationError('response', 'Meta returned an unreadable response; reconcile any write.'); }
    if (!response.ok || body.error) {
      const code = body.error?.code;
      // Never expose provider messages, which can echo tokens, file URLs or copy. Known validation/access
      // rejections with a complete Graph error are definitive; all ambiguous/transient failures remain unknown.
      const definite = !!body.error && [10, 100, 190, 200, 294, 2635].includes(code) && !body.error.is_transient;
      const subcode = body.error?.error_subcode;
      const errorText = JSON.stringify(body.error || {});
      // Expose only numeric codes and known public field identifiers, never provider
      // messages, credentials, media URLs or ad copy.
      const fields = ['standard_enhancements','creative_features_spec','object_story_spec','asset_feed_spec','asset_customization_rules',
        'facebook_positions','instagram_positions','threads_positions','optimization_type','image_hash','video_id','instagram_user_id']
        .filter(field => errorText.includes(field));
      throw new MetaPublicationError(`graph_${Number.isInteger(code) ? code : 'error'}`,
        `Meta rejected or could not confirm this request (code ${Number.isInteger(code) ? code : 'unknown'}${Number.isInteger(subcode) ? ', subcode '+subcode : ''}${fields.length ? '; fields '+fields.join(', ') : ''}). Check account access and the pinned API fields.`, definite);
    }
    return body as T;
  }
  const get = <T>(path: string, params: Record<string, unknown> = {}) => request<T>('GET', path, params);
  return { config, get, create: <T>(edge: string, params: Record<string, unknown>) => request<T>('POST', account + '/' + edge, params),
    async pages<T>(path: string, params: Record<string, unknown> = {}) {
      const rows: T[] = []; const seen = new Set<string>(); let after = '';
      for (let i = 0; i < 20; i++) {
        const page = await get<{ data: T[]; paging?: { next?: string; cursors?: { after?: string } } }>(path, { ...params, limit: 100, ...(after ? { after } : {}) });
        if (!Array.isArray(page.data)) throw new MetaPublicationError('response', 'Incomplete Meta collection.');
        rows.push(...page.data); if (!page.paging?.next) return rows;
        const next = page.paging.cursors?.after;
        if (!next || seen.has(next)) throw new MetaPublicationError('pagination', 'Meta pagination could not be completed.');
        seen.add(next); after = next;
      }
      throw new MetaPublicationError('pagination', 'Meta collection exceeded the bounded read.');
    } };
}
export type MetaPublicationGraph = ReturnType<typeof metaPublicationGraph>;

export async function metaPublicationPreflight(graph: MetaPublicationGraph, plan: PublicationPlan) {
  const p = plan.profile;
  if (p.accountId !== graph.config.accountId || p.pageId !== graph.config.pageId)
    throw new MetaPublicationError('account_mismatch', 'The reviewed account/Page does not match the fixed server connection.', true);
  const [account, permissions, page] = await Promise.all([
    graph.get<any>(`act_${p.accountId}`, { fields: 'id,currency,timezone_name,account_status,user_tasks' }),
    graph.pages<any>('me/permissions'),
    graph.get<any>(p.pageId, { fields: 'id,instagram_business_account{id}' }),
  ]);
  const blockers: string[] = [];
  if (account.id !== `act_${p.accountId}` || account.account_status !== 1) blockers.push('The intended ad account is not active or could not be verified.');
  if (account.currency !== plan.budget?.currency) blockers.push('Account currency differs from the saved campaign budget.');
  if (plan.schedule.timezone && account.timezone_name !== plan.schedule.timezone) blockers.push('Account timezone differs from the saved preparation.');
  if (!permissions.some(x => x.permission === 'ads_management' && x.status === 'granted')) blockers.push('The publication credential lacks a verified ads_management grant.');
  if (!Array.isArray(account.user_tasks) || !account.user_tasks.some((t: string) => ['ADVERTISE', 'MANAGE'].includes(t))) blockers.push('The publication identity has no verified account advertising task.');
  if (page.id !== p.pageId) blockers.push('The Facebook Page identity could not be verified.');
  let instagramEvidenceSource: 'page_link' | 'ad_account' | null = null;
  if (p.instagramUserId) {
    if (page.instagram_business_account?.id === p.instagramUserId) instagramEvidenceSource = 'page_link';
    else {
      // An Instagram advertiser can be assigned to this ad account without being the
      // Page's linked professional account. Verify the exact reviewed ID on the fixed
      // account rather than substituting the Page's other Instagram identity.
      const instagramAccounts = await graph.pages<any>(`act_${p.accountId}/instagram_accounts`, { fields: 'id' });
      if (instagramAccounts.some(x => x.id === p.instagramUserId)) instagramEvidenceSource = 'ad_account';
      else blockers.push('The selected Instagram identity is not verified through the selected Page or ad account.');
    }
  }
  if (p.pixelId) {
    const pixels = await graph.pages<any>(`act_${p.accountId}/adspixels`, { fields: 'id' });
    if (!pixels.some(x => x.id === p.pixelId)) blockers.push('The optimization pixel is not available to this account.');
  }
  if (p.customConversionId) {
    const conversions = await graph.pages<any>(`act_${p.accountId}/customconversions`, { fields: 'id' });
    if (!conversions.some(x => x.id === p.customConversionId)) blockers.push('The selected custom conversion is not available to this account.');
  }
  return { ready: !blockers.length, blockers, evidence: { accountId: p.accountId, pageId: p.pageId,
    currency: account.currency, timezone: account.timezone_name, managementPermission: permissions.some(x => x.permission === 'ads_management' && x.status === 'granted'),
    instagramUserId: p.instagramUserId, instagramEvidenceSource,
    observedAt: new Date().toISOString() } };
}

export function campaignPayload(plan: PublicationPlan, marker: string) {
  return { name: plan.campaignLabel, objective: plan.profile.objective, status: 'PAUSED',
    special_ad_categories: [], ...(plan.budget?.ceilingMinor ? { spend_cap: String(plan.budget.ceilingMinor) } : {}),
    ...(plan.profile.budgetLevel === 'campaign' && plan.budget ? {
      [plan.budget.type === 'daily' ? 'daily_budget' : 'lifetime_budget']: String(plan.budget.amountMinor),
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    } : {}),
    // The recovery marker lives in the journal/child names. The canonical campaign name remains exact.
    is_adset_budget_sharing_enabled: false };
}
export function adsetPayload(plan: PublicationPlan, campaignId: string, marker: string) {
  const p = plan.profile;
  return { name: `${plan.campaignLabel}__delivery__${marker}`, campaign_id: campaignId, status: 'PAUSED',
    billing_event: 'IMPRESSIONS', optimization_goal: p.optimizationGoal,
    ...(p.budgetLevel !== 'campaign' ? { bid_strategy: 'LOWEST_COST_WITHOUT_CAP' } : {}),
    destination_type: 'WEBSITE', targeting: targeting(p, plan.countries), attribution_spec: p.attribution,
    ...(plan.budget && p.budgetLevel !== 'campaign' ? { [plan.budget.type === 'daily' ? 'daily_budget' : 'lifetime_budget']: String(plan.budget.amountMinor) } : {}),
    ...(plan.schedule.startsAt ? { start_time: plan.schedule.startsAt } : {}),
    ...(plan.schedule.spendEndsAt ? { end_time: plan.schedule.spendEndsAt } : {}),
    ...(p.pixelId ? { promoted_object: { pixel_id: p.pixelId,
      ...(p.customConversionId ? { custom_conversion_id: p.customConversionId } : { custom_event_type: p.customEventType,
        ...(p.customEventType === 'OTHER' ? { custom_event_str: p.customEventName } : {}) }),
      ...(p.smartPseEnabled !== null ? { smart_pse_enabled: p.smartPseEnabled } : {}),
    } } : {}),
  };
}
export function creativePayload(plan: PublicationPlan, ad: PublicationPlan['ads'][number], media: Record<string, string>, marker: string) {
  if (plan.profile.placementMode !== 'explicit') throw new MetaPublicationError('media_policy', 'Automatic placement coverage is not verified; choose supported explicit placements.', true);
  const labels = (format: string) => [{ name: 'rendition_' + format }];
  const selected = ad.media.filter(r => mediaFormats(plan.profile,ad.kind).includes(r.format as 'square'|'feed45'|'vertical'));
  if (selected.some(r => !media[r.versionId]))
    throw new MetaPublicationError('media_missing', 'Every selected rendition needs its confirmed uploaded media identity before creative creation.', true);
  const assets = selected.map(r => ad.kind === 'static'
    ? { hash: media[r.versionId], adlabels: labels(r.format) }
    : { video_id: media[r.versionId], adlabels: labels(r.format) });
  const rules = plan.profile.placements.map((p, i) => ({
    customization_spec: { publisher_platforms: [p.platform], [p.platform + '_positions']: [providerPosition(p)] },
    [ad.kind === 'static' ? 'image_label' : 'video_label']: { name: 'rendition_' + p.format }, priority: i + 1,
  }));
  return { name: `${ad.label}__creative__${marker}`,
    object_story_spec: { page_id: plan.profile.pageId, ...(plan.profile.instagramUserId ? { instagram_user_id: plan.profile.instagramUserId } : {}) },
    asset_feed_spec: { ad_formats: [ad.kind === 'static' ? 'SINGLE_IMAGE' : 'SINGLE_VIDEO'], optimization_type: 'PLACEMENT',
      bodies: [{ text: ad.primaryText }], titles: [{ text: ad.headline }],
      call_to_action_types: [providerCta(ad.cta)], link_urls: [{ website_url: ad.destination }],
      [ad.kind === 'static' ? 'images' : 'videos']: assets, asset_customization_rules: rules },
    degrees_of_freedom_spec: { creative_features_spec: Object.fromEntries([
      'advantage_plus_creative','image_background_gen','image_templates','image_touchups','image_uncrop','enhance_cta',
      'text_optimizations','text_translation','image_animation','video_auto_crop','video_uncrop','video_filtering','video_highlights',
      'video_to_image','multi_photo_to_video','carousel_to_video','creative_stickers','cv_transformation','inline_comment',
      'site_extensions','product_metadata_automation','ads_with_benefits','product_browsing','pac_relaxation',
    ].map(feature => [feature, { enroll_status: 'OPT_OUT' }])) },
  };
}
export const publicationOperationKey = (authorizationId: string, key: string) => `yp_${hostingHash({ authorizationId, key }).slice(0, 32)}`;
