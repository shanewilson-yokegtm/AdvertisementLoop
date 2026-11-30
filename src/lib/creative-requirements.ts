/** Our production floor, not a claim about the minimum Meta will accept.
 * Unknown placements never inherit another surface's rendition. */
export const CREATIVE_REQUIREMENTS_VERSION = 'meta-assets-v1';
export const CREATIVE_FORMATS = {
  square: [1080, 1080], feed45: [1080, 1350], vertical: [1080, 1920], landscape: [1200, 628],
} as const;
export type CreativeFormat = keyof typeof CREATIVE_FORMATS;
export const META_SURFACES = {
  'facebook:feed': { formats: ['square', 'feed45'], preview: 'MOBILE_FEED_STANDARD' },
  'facebook:story': { formats: ['vertical'], preview: 'FACEBOOK_STORY_MOBILE' },
  'facebook:reels': { formats: ['vertical'], preview: 'FACEBOOK_REELS_MOBILE' },
  'instagram:feed': { formats: ['square', 'feed45'], preview: 'INSTAGRAM_STANDARD' },
  'instagram:story': { formats: ['vertical'], preview: 'INSTAGRAM_STORY' },
  'instagram:reels': { formats: ['vertical'], preview: 'INSTAGRAM_REELS' },
} as const;
export function renditionDimensionsValid(format: string, width: number, height: number) {
  const size = CREATIVE_FORMATS[format as CreativeFormat];
  return !!size && Number.isSafeInteger(width) && Number.isSafeInteger(height)
    && width >= size[0] && height >= size[1]
    && Math.abs(width / height / (size[0] / size[1]) - 1) <= 0.001;
}
export function metaSurfaceValid(platform: string, position: string, format: string) {
  const surface = META_SURFACES[`${platform}:${position}` as keyof typeof META_SURFACES];
  return !!surface && (surface.formats as readonly string[]).includes(format);
}
export function metaEncodingValid(kind: string, mime: string | null) {
  return kind === 'static' ? mime === 'image/png' || mime === 'image/jpeg'
    : (kind === 'motion' || kind === 'video') && mime === 'video/mp4';
}
