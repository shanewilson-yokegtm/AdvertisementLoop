import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';
const { assertAssetsReady } = load('src/lib/server/campaign-assets.ts');

function fixture(count = 1) {
  const creatives = Array.from({ length: count }, (_, i) => ({ assetId: `asset_${i}`, versionId: `asset_${i}_v1`, width: 1080, height: 1350 }));
  const tables = {
    assets: creatives.map(c => ({ id: c.assetId, archived: false })),
    versions: creatives.map(c => ({ id: c.versionId, asset_id: c.assetId, file_path: c.assetId + '.png', render: { state: 'ready' }, qa: [], width: c.width, height: c.height })),
    reviews: creatives.map(c => ({ version_id: c.versionId, status: 'approved' })),
  };
  const calls = []; let errorTable;
  const db = { from: table => {
    const filters = []; const b = {
      select: () => b, eq: (k, v) => { filters.push(r => r[k] === v); return b; },
      in: (k, vs) => { filters.push(r => vs.includes(r[k])); return b; },
      then: resolve => { calls.push(table); return Promise.resolve({ data: tables[table].filter(r => filters.every(f => f(r))), error: table === errorTable ? { message: 'read unavailable' } : null }).then(resolve); },
      maybeSingle: async () => { const r = await b; return { ...r, data: r.data[0] || null }; },
    }; return b;
  } };
  return { db, tables, calls, state: { brief: { channels: [{ channel: 'meta', creatives }] } }, fail: t => { errorTable = t; } };
}

test('approval and execution reject an archived asset even when its exact version remains approved', async () => {
  const f = fixture(); f.tables.assets[0].archived = true;
  await assert.rejects(assertAssetsReady(f.db, f.state), /approved, ready/);
});

test('missing assets, wrong joins, dimensions, failed QA and revoked approval all block readiness', async () => {
  const mutations = [
    f => { f.tables.assets = []; }, f => { f.tables.versions[0].asset_id = 'another_asset'; },
    f => { f.tables.versions[0].width = 500; }, f => { f.tables.versions[0].qa = [{ status: 'fail' }]; },
    f => { f.tables.reviews[0].status = 'changes'; }, f => { f.tables.versions[0].file_path = null; },
    f => { f.tables.versions[0].render.state = 'pending'; },
  ];
  for (const mutate of mutations) { const f = fixture(); mutate(f); await assert.rejects(assertAssetsReady(f.db, f.state), /approved, ready/); }
});

test('newer unapproved versions and missing editable sources never replace or invalidate usable pinned media', async () => {
  const f = fixture();
  f.tables.versions.push({ ...f.tables.versions[0], id: 'asset_0_v2' });
  f.tables.reviews.push({ version_id: 'asset_0_v2', status: 'needs_review' });
  f.tables.assets[0].latest_version = 2;
  await assert.doesNotReject(assertAssetsReady(f.db, f.state));
  assert.equal(f.state.brief.channels[0].creatives[0].versionId, 'asset_0_v1');
});

test('readiness database calls stay constant as the exact selection grows from one to forty renditions', async () => {
  for (const n of [1, 40]) {
    const f = fixture(n); await assertAssetsReady(f.db, f.state);
    assert.equal(f.calls.length, 3, `${n} renditions must use three bounded table reads`);
  }
});

test('an unavailable Library read fails closed instead of using assumed readiness', async () => {
  const f = fixture(); f.fail('reviews');
  await assert.rejects(assertAssetsReady(f.db, f.state), /read unavailable/);
});
