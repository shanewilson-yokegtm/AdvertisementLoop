import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';
const { renditionDimensionsValid, metaSurfaceValid, metaEncodingValid } = load('src/lib/creative-requirements.ts');
const { metaPublicationProfileSchema } = load('src/lib/campaigns/publication-contracts.ts');
const { compileHosting } = load('src/lib/campaigns/hosting.ts');
const { compilePublication } = load('src/lib/campaigns/publication.ts');
const { preparation, profile } = await import('./publication.fixture.mjs');

test('production sizes reject tiny same-ratio files, wrong shapes and a 3:4 feed render', () => {
  for (const [format, width, height] of [['square', 1080, 1080], ['feed45', 1080, 1350], ['vertical', 1080, 1920]]) {
    assert.equal(renditionDimensionsValid(format, width, height), true);
    assert.equal(renditionDimensionsValid(format, width * 2, height * 2), true);
    assert.equal(renditionDimensionsValid(format, width / 2, height / 2), false);
    assert.equal(renditionDimensionsValid(format, width, height + 10), false);
  }
  assert.equal(renditionDimensionsValid('feed45', 1080, 1440), false);
  assert.equal(renditionDimensionsValid('unknown', 1080, 1080), false);
});

test('every supported surface has a native mapping; unknown surfaces and encodings fail closed', () => {
  for (const platform of ['facebook', 'instagram']) {
    assert.equal(metaSurfaceValid(platform, 'feed', 'feed45'), true);
    assert.equal(metaSurfaceValid(platform, 'feed', 'vertical'), false);
    for (const position of ['story', 'reels']) {
      assert.equal(metaSurfaceValid(platform, position, 'vertical'), true);
      assert.equal(metaSurfaceValid(platform, position, 'feed45'), false);
    }
  }
  assert.equal(metaSurfaceValid('threads', 'stream', 'square'), false);
  assert.equal(metaSurfaceValid('facebook', 'unknown', 'square'), false);
  assert.equal(metaEncodingValid('static', 'image/webp'), false);
  assert.equal(metaEncodingValid('motion', 'video/quicktime'), false);
  assert.equal(metaEncodingValid('static', 'image/png'), true);
  assert.equal(metaEncodingValid('motion', 'video/mp4'), true);
});

test('placement coverage cannot be reduced through the editable requiredFormats field', () => {
  const b = preparation(); b.requiredFormats = ['feed45'];
  b.ads[0].renditions = b.ads[0].renditions.filter(r => r.format === 'feed45');
  const facts = b.ads.flatMap(ad => ad.renditions.map(r => ({ ...r, archived: false, kind: ad.kind, fileReady: true,
    width: 1080, height: r.format === 'feed45' ? 1350 : 1920, approved: true, qaFailed: false,
    contentType: ad.kind === 'static' ? 'image/png' : 'video/mp4' })));
  const state = { id: 'fixture_campaign', title: 'Fixture', revision: 1, status: 'draft', preparation: b, publicationProfile: profile };
  const result = compilePublication(state, compileHosting(state, b, facts));
  assert.equal(result.ready, false);
  assert.match(result.blockers.join(' '), /vertical rendition/);
  assert.equal(metaPublicationProfileSchema.safeParse({ ...profile, placements: [{ platform: 'facebook', position: 'search', format: 'square' }] }).success, false);
});
