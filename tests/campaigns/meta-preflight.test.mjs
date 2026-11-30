import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';
const { metaPublicationGraph, metaPublicationPreflight } = load('src/lib/server/meta-publication.ts');

const accountId = '123456789', pageId = '987654321', instagramUserId = '222222222';
const plan = {
  profile: { accountId, pageId, instagramUserId },
  budget: { currency: 'CAD' }, schedule: { timezone: 'America/Vancouver' },
};
function connection({ page = { id: pageId }, instagramAccounts = [{ id: instagramUserId }], instagramError = false } = {}) {
  const calls = [];
  const graph = metaPublicationGraph({ token: 'fixture-only', accountId, pageId, version: 'v26.0', enabled: false }, async (url, options) => {
    const path = new URL(url).pathname.replace('/v26.0/', '');
    calls.push({ path, method: options.method });
    assert.equal(options.method, 'GET', 'preflight must never write');
    if (path === `act_${accountId}`) return Response.json({ id: `act_${accountId}`, currency: 'CAD', timezone_name: 'America/Vancouver', account_status: 1, user_tasks: ['ADVERTISE'] });
    if (path === 'me/permissions') return Response.json({ data: [{ permission: 'ads_management', status: 'granted' }] });
    if (path === pageId) return Response.json(page);
    if (path === `act_${accountId}/instagram_accounts`) return instagramError
      ? Response.json({ error: { code: 200 } }, { status: 403 }) : Response.json({ data: instagramAccounts });
    assert.fail('Unexpected preflight request: ' + path);
  });
  return { graph, calls };
}

test('Instagram assigned to the fixed ad account passes when the Page business link is absent', async () => {
  const { graph, calls } = connection();
  const result = await metaPublicationPreflight(graph, plan);
  assert.equal(result.ready, true);
  assert.equal(result.evidence.instagramUserId, instagramUserId);
  assert.equal(result.evidence.instagramEvidenceSource, 'ad_account');
  assert.equal(calls.filter(x => x.path.endsWith('/instagram_accounts')).length, 1);
});

test('another Page-linked Instagram account never replaces the reviewed advertiser', async () => {
  const { graph } = connection({ page: { id: pageId, instagram_business_account: { id: '333333333' } } });
  const result = await metaPublicationPreflight(graph, plan);
  assert.equal(result.ready, true);
  assert.equal(result.evidence.instagramUserId, instagramUserId);
  assert.equal(result.evidence.instagramEvidenceSource, 'ad_account');
});

test('an unassigned Instagram identity blocks even when another identity is available', async () => {
  const { graph } = connection({ instagramAccounts: [{ id: '333333333' }] });
  const result = await metaPublicationPreflight(graph, plan);
  assert.equal(result.ready, false);
  assert.match(result.blockers.join(' '), /Instagram identity/);
  assert.equal(result.evidence.instagramEvidenceSource, null);
});

test('unverifiable account Instagram permissions fail closed', async () => {
  const { graph } = connection({ instagramError: true });
  await assert.rejects(metaPublicationPreflight(graph, plan), error => error.code === 'graph_200');
});

test('a matching Page link remains sufficient without another lookup', async () => {
  const { graph, calls } = connection({ page: { id: pageId, instagram_business_account: { id: instagramUserId } } });
  const result = await metaPublicationPreflight(graph, plan);
  assert.equal(result.ready, true);
  assert.equal(result.evidence.instagramEvidenceSource, 'page_link');
  assert.equal(calls.some(x => x.path.endsWith('/instagram_accounts')), false);
});

test('account Instagram access cannot override a mismatched Facebook Page', async () => {
  const { graph } = connection({ page: { id: '111111111' } });
  const result = await metaPublicationPreflight(graph, plan);
  assert.equal(result.ready, false);
  assert.match(result.blockers.join(' '), /Facebook Page/);
});

test('a Facebook-only plan does not request Instagram permissions', async () => {
  const { graph, calls } = connection();
  const result = await metaPublicationPreflight(graph, { ...plan, profile: { ...plan.profile, instagramUserId: null } });
  assert.equal(result.ready, true);
  assert.equal(result.evidence.instagramEvidenceSource, null);
  assert.equal(calls.some(x => x.path.endsWith('/instagram_accounts')), false);
});
