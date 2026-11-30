import type { CampaignState } from './contracts';
import { hostingHash, type HostingPacket } from './hosting';
import { measurementSchema, metaPublicationProfileSchema, type MetaPublicationProfile } from './publication-contracts';
import { CREATIVE_REQUIREMENTS_VERSION, metaEncodingValid, renditionDimensionsValid } from '../creative-requirements';

export const PUBLICATION_VERSION = 'meta-paused-v5';
export const providerPosition = (p: MetaPublicationProfile['placements'][number]) =>
  p.platform === 'instagram' && p.position === 'feed' ? 'stream' : p.platform === 'facebook' && p.position === 'reels' ? 'facebook_reels' : p.position;
export function targeting(profile: MetaPublicationProfile, countries: string[]) {
  const a = profile.audience;
  return { geo_locations: { countries: [...countries].sort(), ...(a.geoLocationTypes ? { location_types: a.geoLocationTypes } : {}) }, age_min: a.ageMin, age_max: a.ageMax,
    ...(a.advantageAudience ? { age_range: a.suggestedAgeRange ?? [a.ageMin, a.ageMax] } : {}),
    ...(a.locales ? { locales: a.locales } : {}),
    targeting_automation: { advantage_audience: a.advantageAudience ? 1 : 0,
      ...(a.individualSettings ? { individual_setting: a.individualSettings } : {}) },
    ...(a.userAgeUnknown !== null ? { user_age_unknown: a.userAgeUnknown } : {}),
    ...(a.brandSafetyContentFilterLevels ? { brand_safety_content_filter_levels: a.brandSafetyContentFilterLevels } : {}),
    ...(profile.placementMode === 'explicit' ? {publisher_platforms: [...new Set(profile.placements.map(p => p.platform))].sort()} : {}),
    ...Object.fromEntries((profile.placementMode === 'explicit' ? ['facebook', 'instagram'] : []).flatMap(platform => {
      const positions = profile.placements.filter(p => p.platform === platform).map(providerPosition).sort();
      return positions.length ? [[platform + '_positions', positions]] : [];
    })),
    ...(a.customAudienceIds.length ? { custom_audiences: a.customAudienceIds.map(id => ({ id })) } : {}),
    ...(a.excludedAudienceIds.length ? { excluded_custom_audiences: a.excludedAudienceIds.map(id => ({ id })) } : {}),
    ...(a.interestIds.length ? { flexible_spec: [{ interests: a.interestIds.map(id => ({ id })) }] } : {}),
  };
}
export const automaticMediaPolicy = (profile: MetaPublicationProfile, kind: string) =>
  profile.automaticPlacements?.[kind === 'static' ? 'static' : 'motion'] ?? null;
export function mediaFormats(profile: MetaPublicationProfile, kind: string) {
  const policy = automaticMediaPolicy(profile, kind);
  return profile.placementMode === 'automatic' ? policy ? [...new Set([policy.defaultFormat, ...policy.overrides.map(r => r.format)])] : []
    : [...new Set(profile.placements.map(p => p.format))];
}
export function previewFormats(profile: MetaPublicationProfile, kind: string) {
  const formats = {facebook:{feed:'MOBILE_FEED_STANDARD',story:'FACEBOOK_STORY_MOBILE',reels:'FACEBOOK_REELS_MOBILE'},
    instagram:{feed:'INSTAGRAM_STANDARD',story:'INSTAGRAM_STORY',reels:'INSTAGRAM_REELS'}};
  return profile.placementMode === 'automatic' ? automaticMediaPolicy(profile,kind)?.previewFormats ?? []
    : profile.placements.map(p => formats[p.platform][p.position]);
}
const ctas: Record<string, string> = { 'learn more': 'LEARN_MORE', 'sign up': 'SIGN_UP', 'get started': 'GET_STARTED', 'apply now': 'APPLY_NOW', 'contact us': 'CONTACT_US' };
export const providerCta = (cta: string) => ctas[cta.toLowerCase().replaceAll('_', ' ')];

/** The packet's labels, destinations, copy and exact rendition joins are the execution input.
 * No legacy brief, alternate naming algorithm or hand-written UTM reconstruction is involved. */
export function compilePublication(state: CampaignState, packet: HostingPacket) {
  const b = state.preparation, m = packet.manifest;
  const blockers: string[] = [];
  if (!b || m.campaignId !== state.id) throw new Error('Preparation identity mismatch');
  if (state.status !== 'draft') blockers.push('Publish only a saved draft preparation; legacy launch plans remain separate.');
  if (m.status !== 'ready_for_review') blockers.push(...m.issues.filter(i => i.stage === 'preparation').map(i => i.message));
  blockers.push(...m.issues.filter(i => i.id.endsWith('.approval')).map(i => i.message));
  const profile = metaPublicationProfileSchema.safeParse(state.publicationProfile);
  if (!profile.success) blockers.push(...profile.error.issues.map(i => i.message));
  const measurement = measurementSchema.safeParse(b.measurement);
  if (!measurement.success || b.measurement?.primaryMeasure !== b.primaryOutcome) blockers.push('Save the agreed primary measure, target, qualification rule and evaluation window in measurement.');
  if (b.channel !== 'meta') blockers.push('This publication path supports Meta only.');
  if (b.experiment?.allocation === 'native_experiment') blockers.push('Native randomized experiments require a dedicated verified implementation; they cannot be approximated by ordinary ad delivery.');
  if (!b.experiment) blockers.push('Resolve the experiment design.');
  if (b.budget?.type === 'lifetime' && (!b.startsAt || !b.spendEndsAt)) blockers.push('Meta lifetime budgets require an explicit start and end.');
  if (b.spendEndsAt && Date.parse(b.spendEndsAt) <= Date.now()) blockers.push('The saved spending window has ended.');
  if (profile.success) for (const ad of m.ads) {
    if (!providerCta(ad.cta || '')) blockers.push(`${ad.key}: choose a supported Meta CTA without changing the saved copy.`);
    if (profile.data.placementMode === 'automatic' && !automaticMediaPolicy(profile.data,ad.kind)) blockers.push(`${ad.key}: save the automatic placement media and preview policy for this ad kind.`);
    for (const format of mediaFormats(profile.data,ad.kind)) if (!ad.media.some(r => r.format === format)) blockers.push(`${ad.key}: the reviewed placement policy requires the exact ${format} rendition.`);
    for (const r of ad.media.filter(r => mediaFormats(profile.data,ad.kind).includes(r.format as 'square'|'feed45'|'vertical'))) {
      if (!renditionDimensionsValid(r.format, r.width!, r.height!)) blockers.push(`${ad.key}: ${r.format} fails the production dimensions gate.`);
      if (!metaEncodingValid(ad.kind, r.contentType)) blockers.push(`${ad.key}: ${r.format} requires ${ad.kind === 'static' ? 'PNG or JPEG' : 'MP4'} media.`);
    }
  }
  const plan = profile.success && measurement.success ? {
    schemaVersion: 1 as const, compilerVersion: PUBLICATION_VERSION, creativeRequirementsVersion: CREATIVE_REQUIREMENTS_VERSION, campaignId: state.id,
    preparationHash: hostingHash(b), inputHash: m.inputHash, campaignLabel: m.campaignLabel,
    profile: profile.data, measurement: measurement.data, experiment: b.experiment,
    countries: b.countries, audienceDefinition: b.audienceDefinition,
    budget: b.budget, schedule: m.schedule,
    ads: m.ads.map(ad => ({ key: ad.key, adKey: ad.adKey, label: ad.label, conceptKey: ad.conceptKey, variantKey: ad.variantKey,
      armKey: ad.armKey, kind: ad.kind, primaryText: ad.primaryText!, headline: ad.headline!,
      cta: ad.cta!, destination: ad.destination!, creativePackageId: null as string | null,
      media: ad.media.filter(r => mediaFormats(profile.data,ad.kind).includes(r.format as 'square'|'feed45'|'vertical')).map(r => ({ assetId: r.assetId, versionId: r.versionId,
        format: r.format, width: r.width!, height: r.height!, contentType: r.contentType!, sha256: r.sha256 })) })),
    intendedStatus: 'PAUSED' as const,
  } : null;
  return { ready: !blockers.length && !!plan, blockers: [...new Set(blockers)],
    fingerprint: plan ? hostingHash(plan) : null, manifestHash: m.manifestHash, sourceRevision: state.revision, plan,
    activationSupported: false as const,
    activationChecks: [...m.issues.filter(i => i.stage === 'launch' && !i.id.endsWith('.approval')),
      ...(profile.success && profile.data.placementMode === 'automatic' ? [{id:'automatic_placement_review',stage:'launch' as const,owner:'publisher' as const,
        message:'Review automatic placement rendering in Ads Manager before activation, including placements outside the saved preview sample. Meta may add eligible placements; the sample is not exhaustive.'}] : [])],
    note: 'Publication creates real Meta objects with campaign, ad sets and ads OFF. It does not create unpublished Ads Manager drafts or activate delivery.' };
}
export type PublicationPlan = NonNullable<ReturnType<typeof compilePublication>['plan']>;
