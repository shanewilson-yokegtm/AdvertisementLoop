import * as z from 'zod';
import { metaSurfaceValid } from '../creative-requirements';

const text = z.string().trim().min(1).max(2000);
const numericId = z.string().regex(/^\d{3,40}$/);
const instant = z.string().datetime({ offset: true });
const zone = z.string().refine(s => { try { new Intl.DateTimeFormat('en', { timeZone: s }); return true; } catch { return false; } });
const evaluationWindowSchema = z.union([
  z.object({ startsAt: instant, endsAt: instant, timezone: zone }).strict()
    .refine(w=>Date.parse(w.startsAt)<Date.parse(w.endsAt),'Evaluation start must precede end'),
  z.object({ anchor: z.literal('first_delivery'), durationDays: z.number().int().positive().max(365), timezone: zone }).strict(),
]);
export const measurementSchema = z.object({
  primaryMeasure: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
  target: z.union([z.number().nonnegative(), text]).nullable(),
  qualificationRule: text,
  evaluationWindow: evaluationWindowSchema,
  secondaryMeasures: z.array(text).max(10),
}).strict();
export type Measurement = z.infer<typeof measurementSchema>;

export const metaPlacementSchema = z.object({
  platform: z.enum(['facebook', 'instagram']), position: z.enum(['feed', 'story', 'reels']),
  format: z.enum(['square', 'feed45', 'vertical']),
}).strict().refine(p => metaSurfaceValid(p.platform, p.position, p.format), 'Feed needs square/feed45; stories and reels need vertical');
const formatSchema = z.enum(['square', 'feed45', 'vertical']);
const automaticMediaPolicySchema = z.object({
  defaultFormat: formatSchema,
  overrides: z.array(z.object({
    platform: z.enum(['facebook', 'instagram', 'threads', 'messenger', 'audience_network']),
    positions: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).min(1).max(30),
    format: formatSchema,
  }).strict()).max(20),
  previewFormats: z.array(z.enum(['MOBILE_FEED_STANDARD', 'DESKTOP_FEED_STANDARD', 'FACEBOOK_STORY_MOBILE', 'FACEBOOK_REELS_MOBILE',
    'INSTAGRAM_STANDARD', 'INSTAGRAM_STORY', 'INSTAGRAM_REELS', 'INSTAGRAM_EXPLORE_CONTEXTUAL', 'INSTAGRAM_PROFILE_FEED',
    'MARKETPLACE_MOBILE', 'FACEBOOK_PROFILE_FEED_MOBILE', 'MESSENGER_MOBILE_INBOX_MEDIA', 'MOBILE_NATIVE'])).min(1).max(13),
}).strict().superRefine((p, c) => {
  const positions = p.overrides.flatMap(r => r.positions.map(position => r.platform + ':' + position));
  if (new Set(positions).size !== positions.length || new Set(p.previewFormats).size !== p.previewFormats.length)
    c.addIssue({ code: 'custom', message: 'Automatic media overrides and preview formats must be unique' });
});
export const metaPublicationProfileSchema = z.object({
  accountId: numericId, pageId: numericId, instagramUserId: numericId.nullable(),
  budgetLevel: z.enum(['adset', 'campaign']).default('adset'),
  objective: z.enum(['OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_SALES']),
  optimizationGoal: z.enum(['OFFSITE_CONVERSIONS', 'LANDING_PAGE_VIEWS']),
  pixelId: numericId.nullable(), customConversionId: numericId.nullable(),
  customEventType: z.enum(['LEAD', 'COMPLETE_REGISTRATION', 'CONTENT_VIEW', 'OTHER']).nullable(),
  customEventName: text.nullable().default(null),
  smartPseEnabled: z.boolean().nullable().default(null),
  conversionEvidenceRef: text.nullable(),
  attribution: z.array(z.object({ event_type: z.enum(['CLICK_THROUGH', 'VIEW_THROUGH', 'ENGAGED_VIDEO_VIEW']), window_days: z.union([z.literal(1), z.literal(7)]) }).strict()).min(1).max(3),
  audience: z.object({
    ageMin: z.number().int().min(18).max(65), ageMax: z.number().int().min(18).max(65),
    suggestedAgeRange: z.tuple([z.number().int().min(18).max(65), z.number().int().min(18).max(65)]).nullable().default(null),
    locales: z.array(z.number().int().positive()).min(1).max(50).nullable().default(null),
    customAudienceIds: z.array(numericId).max(50), excludedAudienceIds: z.array(numericId).max(50),
    interestIds: z.array(numericId).max(50),
    advantageAudience: z.boolean().default(false),
    geoLocationTypes: z.array(z.enum(['home', 'recent', 'frequently_in'])).min(1).max(3).nullable().default(null),
    individualSettings: z.object({age: z.union([z.literal(0), z.literal(1)]), gender: z.union([z.literal(0), z.literal(1)])}).strict().nullable().default(null),
    userAgeUnknown: z.boolean().nullable().default(null),
    brandSafetyContentFilterLevels: z.array(z.literal('FACEBOOK_RELAXED')).min(1).max(1).nullable().default(null),
  }).strict().refine(a => a.ageMin <= a.ageMax, 'Audience age range is invalid'),
  placementMode: z.enum(['explicit', 'automatic']).default('explicit'),
  placements: z.array(metaPlacementSchema).max(6),
  automaticPlacements: z.object({
    static: automaticMediaPolicySchema.nullable(), motion: automaticMediaPolicySchema.nullable(),
    acceptProviderCropping: z.literal(true), renderingReviewRef: text,
  }).strict().nullable().default(null),
}).strict().superRefine((p, c) => {
  if (p.placementMode === 'automatic')
    c.addIssue({ code: 'custom', message: 'Automatic placements are blocked: complete coverage of every eligible surface cannot be verified. Select supported explicit placements and their native renditions. Cropping acceptance cannot waive this gate.' });
  if (p.placementMode === 'automatic' ? (!p.automaticPlacements || !!p.placements.length) : (!!p.automaticPlacements || !p.placements.length))
    c.addIssue({ code: 'custom', message: 'Choose explicit placements or an automatic placement media policy, without mixing them' });
  if (p.audience.individualSettings && !p.audience.advantageAudience)
    c.addIssue({ code: 'custom', message: 'Individual Advantage audience settings require Advantage audience' });
  const suggested = p.audience.suggestedAgeRange;
  if (suggested && (!p.audience.advantageAudience || suggested[0] < p.audience.ageMin || suggested[1] > p.audience.ageMax || suggested[0] > suggested[1]))
    c.addIssue({ code: 'custom', message: 'Suggested ages require Advantage audience and must be within the hard age limits' });
  if (p.audience.locales && new Set(p.audience.locales).size !== p.audience.locales.length)
    c.addIssue({ code: 'custom', message: 'Audience locales must be unique' });
  if (p.customConversionId && (p.customEventType || p.customEventName))
    c.addIssue({ code: 'custom', message: 'Choose either a custom conversion or a pixel event; neither may override the other' });
  if (p.customEventType === 'OTHER' ? !p.customEventName : !!p.customEventName)
    c.addIssue({ code: 'custom', message: 'A named custom event requires OTHER and its exact event name' });
  if (new Set(p.attribution.map(x => x.event_type)).size !== p.attribution.length
    || p.attribution.some(x => x.event_type !== 'CLICK_THROUGH' && x.window_days !== 1))
    c.addIssue({ code: 'custom', message: 'Attribution must use unique event types and one-day view windows' });
  if (p.audience.geoLocationTypes && new Set(p.audience.geoLocationTypes).size !== p.audience.geoLocationTypes.length)
    c.addIssue({ code: 'custom', message: 'Location types must be unique' });
  if (new Set(p.placements.map(x => x.platform + ':' + x.position)).size !== p.placements.length)
    c.addIssue({ code: 'custom', message: 'Each placement must have exactly one rendition assignment' });
  if ((p.placementMode === 'automatic' || p.placements.some(x => x.platform === 'instagram')) && !p.instagramUserId)
    c.addIssue({ code: 'custom', message: 'Instagram placements require the exact Instagram identity' });
  if (p.optimizationGoal === 'OFFSITE_CONVERSIONS' && (!p.pixelId || !p.conversionEvidenceRef || (!p.customConversionId && !p.customEventType)))
    c.addIssue({ code: 'custom', message: 'Conversion optimization requires verified pixel/event semantics' });
  if (p.optimizationGoal === 'LANDING_PAGE_VIEWS' && p.objective !== 'OUTCOME_TRAFFIC')
    c.addIssue({ code: 'custom', message: 'Landing-page-view optimization requires the traffic objective' });
  if (['OUTCOME_LEADS', 'OUTCOME_SALES'].includes(p.objective) && p.optimizationGoal !== 'OFFSITE_CONVERSIONS')
    c.addIssue({ code: 'custom', message: 'The supported leads and sales paths optimize verified website conversions' });
});
export type MetaPublicationProfile = z.infer<typeof metaPublicationProfileSchema>;
export type PublicationAuthorization = {
  id: string; fingerprint: string; manifestHash: string; sourceRevision: number;
  actor: string; at: string; expiresAt: string; mode: 'publish_paused';
};
