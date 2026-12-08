import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../campaigns/load.mjs';
import { database, creator, teammate, viewer, admin, env, NOW, AD, FOLDER, WINNERS, meta, signups, library, pages, readers } from './fixture.mjs';

const { handleWeeklyReview } = load('src/lib/server/weekly-review.ts');
const { aggregateSignups, checkPages } = load('src/lib/server/weekly-review-sources.ts');
const { reviewWeek, reviewId } = load('src/lib/weekly-review/model.ts');
const { registerWeeklyReviewTools, WEEKLY_REVIEW_TOOL_NAMES } = load('src/lib/weekly-review/mcp.ts');
const { TOOL_NAMES } = load('src/lib/server/mcp-tools.ts');

const q = new URLSearchParams();
const deps = (o = {}, now = NOW) => ({ env, now: () => now, readers: readers(o), appUrl: 'https://studio.example' });
const call = (db, actor, method, path, body, d = deps()) => handleWeeklyReview(db, actor, method, path, body, q, d);
const refresh = (db, actor = creator, d = deps()) => call(db, actor, 'POST', ['refresh'], {}, d);
const save = (db, actor, body, d = deps()) => call(db, actor, 'POST', ['decisions'], body, d);
const rows = async (raw, table) => (await raw.query(`select count(*)::int n from ${table}`)).rows[0].n;
const cand = (review, id) => review.candidates.find(c => c.key === id);
const rejects = (p, code) => assert.rejects(p, e => (assert.equal(e.code, code, e.message), true));
const WINNERS_PLAN = { label: 'Dec 7 flight', groups: [
  { key: 'winners', name: 'Winners', role: 'winners', campaignId: WINNERS, adSetId: '600000000000010', budget: { level: 'adset', type: 'lifetime', amountMinor: 90000, currency: 'CAD' } },
  { key: 'experiments', name: 'Experiments', role: 'experiments', campaignId: null, adSetId: null, budget: null }] };
const pick = (adId, action, rationale, groupKey = null, extra = {}) => ({ adId, action, rationale, groupKey, ...extra });

test('the review week is the last completed Monday to Sunday in the account timezone', () => {
  assert.deepEqual(reviewWeek(NOW, 'America/Vancouver'), { weekStart: '2026-11-30', weekEnd: '2026-12-06' });
  // Late Sunday in Vancouver is already Monday UTC; the week that just ended there is not complete yet.
  assert.deepEqual(reviewWeek(new Date('2026-12-07T06:30:00Z'), 'America/Vancouver'), { weekStart: '2026-11-23', weekEnd: '2026-11-29' });
  assert.throws(() => reviewWeek(NOW, 'America/Vancouver', '2026-12-01'), /Monday/);
});

test('one saved review per account, week and scope; identical refreshes write nothing', async () => {
  const { raw, db } = await database();
  const empty = await call(db, creator, 'GET', [], null);
  assert.equal(empty.review, null); assert.match(empty.reviewId, /^wr_[a-f0-9]{24}$/);
  const first = await refresh(db);
  assert.equal(first.review.revision, 1); assert.equal(first.unchanged, false); assert.equal(first.review.id, empty.reviewId);
  assert.equal(first.review.key.timezone, 'America/Vancouver'); assert.equal(first.review.cutoff, NOW.toISOString());
  assert.deepEqual(first.review.sources.map(s => [s.key, s.mode, s.status]), [['meta', 'live', 'ok'], ['signups', 'live', 'ok'], ['library', 'live', 'ok'], ['pages', 'live', 'ok']]);
  // A later look with the same inputs: same review, same revision, no new history.
  const later = new Date(NOW.getTime() + 3600_000);
  const second = await refresh(db, teammate, deps({ meta: () => Promise.resolve(meta({ asOf: later.toISOString() })) }, later));
  const third = await refresh(db, creator, deps({}, later));
  assert.equal(second.unchanged, true); assert.equal(third.review.revision, 1);
  assert.equal(await rows(raw, 'weekly_reviews'), 1); assert.equal(await rows(raw, 'weekly_review_events'), 1);
  assert.equal((await call(db, viewer, 'GET', [], null)).review.revision, 1);
});

test('ads that spent are candidates even after their ad set ended; unspent copies stay inventory', async () => {
  const { db } = await database(); const { review } = await refresh(db);
  assert.equal(review.candidates.length, 6);
  assert.equal(cand(review, AD.foilVideo).budget.ended, true); assert.equal(cand(review, AD.foilVideo).delivering, false);
  assert.equal(cand(review, AD.busy).delivering, true);
  assert.deepEqual(review.inventory.map(i => i.adId).sort(), [AD.foilCopy, AD.staticCopy]);
  // A promoted copy keeps its link to the original through identical Meta media, never through the shared name.
  assert.deepEqual(cand(review, AD.foilVideo).copies.map(c => [c.adId, c.evidence]), [[AD.foilCopy, 'Same Meta media']]);
  assert.deepEqual(cand(review, AD.freeStatic).copies.map(c => c.adId), [AD.staticCopy]);
});

test('performance and buyer quality share a row, with a labelled denominator for every cost', async () => {
  const { db } = await database(); const { review } = await refresh(db); const foil = cand(review, AD.foilVideo);
  assert.deepEqual([foil.metrics.spend, foil.metrics.formfills, foil.metrics.signups, foil.metrics.identifiableNew, foil.metrics.fit, foil.metrics.unknownFit], [200, 12, 9, 7, 4, 4]);
  assert.deepEqual(foil.costs.map(c => [c.label, c.denominator, c.value]), [['Per formfill', 'Meta-attributed YokeFormfill events', 16.67], ['Per signup', 'Deduplicated tracker signups', 22.22],
    ['Per new contact', 'New identifiable contacts', 28.57], ['Per fit buyer', 'In-house buyer fit', 50]]);
  assert.equal(foil.metrics.activation, null); assert.equal(review.activation.counted, false);
  assert.deepEqual([review.unmatched.signups, review.unmatched.unknownFit], [3, 3]);
  assert.equal(cand(review, AD.busy).costs[1].value, null);
});

test('same name, different ads: both shown apart, and a name can never select either', async () => {
  const { db } = await database(); const { review } = await refresh(db);
  const video = cand(review, AD.foilVideo), still = cand(review, AD.freeStatic);
  assert.equal(video.format, 'video'); assert.equal(still.format, 'static');
  assert.notEqual(video.ids.creativeId, still.ids.creativeId); assert.notEqual(video.metrics.spend, still.metrics.spend);
  // The Library has a motion and a static folder with the same words. Names suggest; they never verify.
  for (const c of [video, still]) { assert.equal(c.identity.status, 'unresolved'); assert.equal(c.identity.versions.length, 0); assert.match(c.identity.task, new RegExp(c.key)); }
  assert.deepEqual(video.identity.suggestions.map(s => s.folderId), [FOLDER.foil]); assert.deepEqual(still.identity.suggestions.map(s => s.folderId), [FOLDER.freeStatic]);
  await rejects(save(db, creator, { expectedRevision: 1, requestKey: 'name-attempt-1', decisions: [pick('500 free contacts', 'promote', 'By name', 'winners')] }), 'invalid');
  // Accepting a promotion before identification saves the choice but keeps it out of staging.
  const held = await save(db, creator, { expectedRevision: 1, requestKey: 'promote-unidentified', plan: WINNERS_PLAN, decisions: [pick(AD.foilVideo, 'promote', 'Best cost per signup', 'winners')] });
  const blocked = cand(held.review, AD.foilVideo);
  assert.equal(blocked.eligibleForStaging, false); assert.deepEqual(blocked.blockers.filter(b => b.severity === 'blocker').map(b => b.kind), ['identity']);
  // The audience difference shows because this row is headed into the Winners ad set; it is a note, not a blocker.
  assert.deepEqual(blocked.blockers.filter(b => b.severity === 'note').map(b => [b.label, b.detail]), [['Audience differs', 'Interest · GTM engineering → Lookalike 1% · customers']]);
  assert.deepEqual(held.review.actions.filter(a => a.adId === AD.foilVideo).map(a => [a.type, a.eligible]), [['add_to_group', false]]);
  // The video cannot be pinned to the static folder that shares its name, nor to an unapproved folder.
  await rejects(save(db, creator, { expectedRevision: 2, requestKey: 'wrong-format-1', identities: [{ adId: AD.foilVideo, folderId: FOLDER.freeStatic, note: 'Same name' }] }), 'format_mismatch');
  await rejects(save(db, creator, { expectedRevision: 2, requestKey: 'unapproved-1', identities: [{ adId: AD.doesItAll, folderId: FOLDER.draft, note: 'Looks right' }] }), 'not_approved');
  const fixed = await save(db, creator, { expectedRevision: 2, requestKey: 'identify-foil-1', identities: [{ adId: AD.foilVideo, folderId: FOLDER.foil, note: 'Watched both; foil packet video' }] });
  const ready = cand(fixed.review, AD.foilVideo);
  assert.equal(ready.identity.status, 'verified'); assert.equal(ready.identity.versions.length, 4); assert.equal(ready.eligibleForStaging, true);
  assert.equal(cand(fixed.review, AD.freeStatic).identity.status, 'unresolved');
});

async function replay(db) {
  await refresh(db);
  const ids = await save(db, creator, { expectedRevision: 1, requestKey: 'replay-identities', plan: WINNERS_PLAN, identities: [
    { adId: AD.foilVideo, folderId: FOLDER.foil, note: 'Foil packet video' }, { adId: AD.c07Motion, folderId: FOLDER.c07, note: 'Newer C07 motion' }, { adId: AD.outputVideo, folderId: FOLDER.output, note: 'Nov 23 Output video' }] });
  return save(db, creator, { expectedRevision: ids.review.revision, requestKey: 'replay-dec-7-picks', decisions: [
    pick(AD.foilVideo, 'promote', 'Lowest cost per signup with four fit buyers', 'winners', { variable: 'Offer framing', revisitOn: '2026-12-14' }),
    pick(AD.c07Motion, 'promote', 'Newer motion beat the Nov 23 cut', 'winners', { revisitOn: '2026-12-14' }),
    pick(AD.outputVideo, 'promote', 'Steady signups at median cost', 'winners', { revisitOn: '2026-12-14' }),
    pick(AD.doesItAll, 'keep_benchmark', 'Returning benchmark for the next flight', 'experiments'),
    pick(AD.freeStatic, 'let_expire', 'Static trails the video on the same offer'),
    pick(AD.busy, 'pause', 'One formfill and no signups')] });
}

test('Dec 7 replay: three winners share one ad-set budget, the benchmark returns under Experiments', async () => {
  const { db } = await database(); const { review } = await replay(db);
  const winners = review.groups.find(g => g.key === 'winners'), experiments = review.groups.find(g => g.key === 'experiments');
  assert.deepEqual(winners.adIds.sort(), [AD.c07Motion, AD.foilVideo, AD.outputVideo].sort()); assert.deepEqual(experiments.adIds, [AD.doesItAll]);
  assert.deepEqual(winners.budget, { level: 'adset', type: 'lifetime', amountMinor: 90000, currency: 'CAD' }); assert.equal(experiments.budget, null);
  // C$900 appears once, on the group. No ad row carries its own copy of it.
  const budgets = review.actions.filter(a => a.type === 'set_group_budget');
  assert.equal(budgets.length, 1); assert.equal(budgets[0].adId, null); assert.match(budgets[0].note, /C\$900\.00 lifetime · ad set · shared by 3/);
  assert.equal(/amountMinor|budget/.test(JSON.stringify(review.decisions)), false);
  const foil = review.decisions.find(d => d.adId === AD.foilVideo);
  assert.equal(foil.objects.libraryFolderId, FOLDER.foil); assert.equal(foil.objects.libraryVersions.length, 4); assert.equal(foil.objects.creativeId, cand(review, AD.foilVideo).ids.creativeId);
  assert.deepEqual([foil.evidence.spend, foil.evidence.signups, foil.decidedBy.name], [200, 9, 'One']);
  // The benchmark is saved, but its Library folder is not approved or verified, so it cannot be staged yet.
  assert.equal(cand(review, AD.doesItAll).eligibleForStaging, false);
});

test('a second session reopens the same picks and rationale, in the app and in the Claude packet', async () => {
  const { raw, db } = await database(); const saved = (await replay(db)).review;
  const reopened = (await call(db, teammate, 'GET', [], null)).review;
  assert.deepEqual(reopened.decisions, saved.decisions); assert.deepEqual(reopened.groups, saved.groups); assert.equal(reopened.revision, saved.revision);
  const packet = await call(db, teammate, 'POST', ['open'], {});
  assert.equal(packet.revision, saved.revision); assert.equal(packet.remaining.length, 0); assert.equal(packet.refreshed, false);
  assert.deepEqual(packet.decided.map(d => [d.adId, d.decision.action, d.decision.rationale]).sort(), saved.decisions.map(d => [d.adId, d.action, d.rationale]).sort());
  assert.equal(packet.plan.groups[0].budget.amountMinor, 90000); assert.equal(packet.appUrl, 'https://studio.example/review?week=2026-11-30');
  assert.ok(JSON.stringify(packet).length < 16000, 'the Claude packet stays compact');
  // Two more refreshes with identical inputs: one review, the same actions, nothing duplicated.
  const before = saved.actions.map(a => a.id).sort(); const events = await rows(raw, 'weekly_review_events');
  await refresh(db, teammate); const again = await refresh(db, creator);
  assert.equal(again.unchanged, true); assert.deepEqual(again.review.actions.map(a => a.id).sort(), before); assert.equal(new Set(before).size, before.length);
  assert.equal(await rows(raw, 'weekly_reviews'), 1); assert.equal(await rows(raw, 'weekly_review_events'), events);
});

test('an expired ad set produces zero pause actions; a delivering ad produces exactly one', async () => {
  const { db } = await database(); await replay(db);
  const current = (await call(db, creator, 'GET', [], null)).review;
  const next = await save(db, creator, { expectedRevision: current.revision, requestKey: 'pause-expired-1', decisions: [pick(AD.freeStatic, 'pause', 'Stop the static')] });
  assert.equal(cand(next.review, AD.freeStatic).budget.ended, true);
  assert.deepEqual(next.review.actions.filter(a => a.type === 'pause_ad').map(a => a.adId), [AD.busy]);
});

test('a landing page 404 becomes a launch blocker with the exact URL, and flags the saved decision', async () => {
  const { db } = await database(); await replay(db); const url = 'https://yokegtm.com/lp2/clay-unlimited-enrichment';
  const later = new Date(NOW.getTime() + 7200_000);
  const { review } = await refresh(db, creator, deps({ pages: pages({ [url]: 404 }) }, later));
  const c07 = cand(review, AD.c07Motion);
  assert.deepEqual(c07.blockers.filter(b => b.severity === 'blocker').map(b => [b.kind, b.label, b.detail]), [['landing_page', 'Landing page 404', url]]);
  assert.equal(c07.eligibleForStaging, false); assert.deepEqual(c07.newEvidence, ['Status or page changed']);
  assert.equal(review.decisions.find(d => d.adId === AD.c07Motion).action, 'promote', 'the saved choice is kept, not silently replaced');
  assert.deepEqual(review.changes.map(c => [c.adId, c.items]), [[AD.c07Motion, ['Page 200 → 404']]]);
  // The blocker is shown only where it affects an action: the expiring static on a healthy page has none, nor does the paused ad.
  assert.equal(cand(review, AD.foilVideo).blockers.filter(b => b.severity === 'blocker').length, 0); assert.equal(cand(review, AD.freeStatic).blockers.length, 0); assert.equal(cand(review, AD.busy).blockers.length, 0);
});

test('new numbers flag a decided row without changing the decision', async () => {
  const { db } = await database(); await replay(db);
  const more = meta(); more.ads[0] = { ...more.ads[0], spend: 240, formfills: 14 };
  const { review } = await refresh(db, creator, deps({ meta: () => Promise.resolve(more) }, new Date(NOW.getTime() + 3600_000)));
  assert.deepEqual(cand(review, AD.foilVideo).newEvidence, ['Spend C$200.00 → C$240.00', 'Formfills 12 → 14']);
  assert.equal(review.decisions.find(d => d.adId === AD.foilVideo).evidence.spend, 200);
  assert.deepEqual(review.changes.find(c => c.adId === AD.foilVideo).items, ['Spend +C$40.00', 'Formfills 12 → 14']);
  assert.equal(review.changesSince, NOW.toISOString());
});

test('a failed pull keeps the last successful snapshot and says how old it is', async () => {
  const { db } = await database(); await replay(db); const later = new Date(NOW.getTime() + 86400_000);
  const { review } = await refresh(db, creator, deps({ meta: () => Promise.reject(new Error('Meta did not respond.')), signups: null }, later));
  const [m, s] = review.sources;
  assert.deepEqual([m.status, m.asOf, m.detail, m.error], ['failed', NOW.toISOString(), 'Showing last successful snapshot', 'Meta did not respond.']);
  assert.deepEqual([s.status, s.asOf], ['not_connected', NOW.toISOString()]);
  assert.equal(review.candidates.length, 6); assert.equal(review.decisions.length, 6); assert.equal(cand(review, AD.foilVideo).metrics.signups, 9);
});

test('saves are version-checked and replay-safe; viewers read only', async () => {
  const { raw, db } = await database(); await refresh(db);
  const body = { expectedRevision: 1, requestKey: 'hold-output-1', decisions: [pick(AD.outputVideo, 'hold', 'Wait for another week')] };
  const one = await save(db, creator, body); const events = await rows(raw, 'weekly_review_events');
  const two = await save(db, creator, body);
  assert.equal(one.repeated, false); assert.equal(two.repeated, true); assert.equal(two.review.revision, 2); assert.equal(await rows(raw, 'weekly_review_events'), events);
  await rejects(save(db, teammate, { ...body, requestKey: 'stale-save-1' }), 'conflict');
  await rejects(save(db, creator, { ...body, expectedRevision: 2, requestKey: 'hold-output-1', decisions: [pick(AD.outputVideo, 'pause', 'Different')] }), 'conflict');
  await rejects(save(db, viewer, { ...body, expectedRevision: 2, requestKey: 'viewer-save-1' }), 'forbidden');
  await rejects(save(db, creator, { expectedRevision: 2, requestKey: 'no-reason-1', decisions: [pick(AD.busy, 'pause', '')] }), 'rationale_required');
  await rejects(save(db, creator, { expectedRevision: 2, requestKey: 'no-group-1', decisions: [pick(AD.foilVideo, 'promote', 'Good')] }), 'group_required');
  const cleared = await save(db, teammate, { expectedRevision: 2, requestKey: 'clear-output-1', decisions: [{ adId: AD.outputVideo, action: null }] });
  assert.equal(cleared.review.decisions.length, 0);
  // A viewer opening a week nobody has saved yet creates nothing.
  const { raw: raw2, db: db2 } = await database(); await refresh(db2, viewer); assert.equal(await rows(raw2, 'weekly_reviews'), 0);
});

test('where no live read exists, a saved snapshot is used and every such row says so', async () => {
  const { db } = await database(); const id = reviewId({ accountId: '100200300', weekStart: '2026-11-30', scope: env.WEEKLY_REVIEW_SCOPE.split(',').map(s => ({ id: s.split(':')[0], role: s.split(':')[1] })) });
  await rejects(call(db, creator, 'POST', ['fixtures'], { source: 'meta', note: 'Saved from the Ads connector', data: meta() }), 'forbidden');
  const stored = await call(db, admin, 'POST', ['fixtures'], { source: 'meta', note: 'Saved from the Ads connector', data: meta() });
  assert.equal(stored.reviewId, id);
  const { review } = await refresh(db, creator, deps({ meta: null, signups: null }));
  assert.deepEqual(review.sources.slice(0, 2).map(s => [s.mode, s.status, s.detail]), [['fixture', 'ok', 'Saved from the Ads connector'], [null, 'not_connected', 'No live read or saved snapshot']]);
  assert.ok(review.candidates.every(c => c.rowSources.delivery === 'fixture' && c.rowSources.quality === null && c.metrics.signups === null));
  // Without buyer data the proposal falls back to formfills, and says which denominator it used.
  assert.match(cand(review, AD.foilVideo).proposal.evidence.join(' '), /per formfill/);
});

test('a new week carries verified identities forward and shows last week\'s decisions', async () => {
  const { db } = await database(); await replay(db); const nextWeek = new Date('2026-12-15T18:00:00Z');
  const { review } = await refresh(db, creator, deps({}, nextWeek));
  assert.equal(review.key.weekStart, '2026-12-07'); assert.equal(review.previous.weekStart, '2026-11-30'); assert.equal(review.previous.decisions.length, 6);
  assert.equal(review.decisions.length, 0); assert.equal(cand(review, AD.foilVideo).identity.status, 'verified');
});

test('the connector weekly tools: open, save, brief, align, work · no authorize', async () => {
  const { db } = await database(); const tools = new Map();
  registerWeeklyReviewTools({ registerTool: (name, config, cb) => tools.set(name, { config, cb }) }, db, creator, deps());
  assert.deepEqual([...tools.keys()], ['weekly_review', 'weekly_review_save', 'weekly_review_brief', 'weekly_review_align', 'weekly_review_work']); assert.deepEqual([...WEEKLY_REVIEW_TOOL_NAMES], [...tools.keys()]);
  assert.deepEqual(TOOL_NAMES.filter(n => /weekly/.test(n)), [...tools.keys()]);
  const opened = JSON.parse((await tools.get('weekly_review').cb({})).content[0].text);
  assert.equal(opened.revision, 1); assert.equal(opened.remaining.length, 6); assert.equal(opened.saved, true);
  const saved = JSON.parse((await tools.get('weekly_review_save').cb({ expectedRevision: 1, requestKey: 'claude-save-0001', decisions: [pick(AD.busy, 'pause', 'No signups')] })).content[0].text);
  assert.equal(saved.revision, 2); assert.deepEqual(saved.decided.map(d => d.adId), [AD.busy]); assert.deepEqual(saved.plannedActions.map(a => a.type), ['pause_ad']);
  const stale = await tools.get('weekly_review_save').cb({ expectedRevision: 1, requestKey: 'claude-save-0002', decisions: [pick(AD.busy, 'hold', 'Wait')] });
  assert.equal(stale.isError, true); assert.equal(JSON.parse(stale.content[0].text).error, 'conflict');
  // The app reads what Claude saved.
  assert.equal((await call(db, teammate, 'GET', [], null)).review.decisions[0].rationale, 'No signups');
});

test('tracker rows become per-ad counts: deduplicated, unmatched kept visible, no personal data retained', () => {
  const key = { accountId: '1', timezone: 'America/Vancouver', scope: [], weekStart: '2026-11-30', weekEnd: '2026-12-06' };
  const head = ['Email', 'Signup date (PT)', 'Ad', 'Signup role', 'Enrichment', 'Counted', 'HubSpot ID', 'Meta ad ID', 'CRM relationship'];
  const out = aggregateSignups([head,
    ['a@example.com', '2026-12-01', 'Foil', 'GTM Engineer / RevOps', 'Verified', 'Yes', 'h1', AD.foilVideo, 'New contact'],
    ['a@example.com', '2026-12-02', 'Foil', 'GTM Engineer / RevOps', 'Verified', 'Yes', 'h1', AD.foilVideo, 'New contact'],
    ['b@example.com', '2026-12-02', 'Foil', 'Agency', 'Likely', 'Yes', 'h2', AD.foilVideo, 'Existing contact'],
    ['c@example.com', '2026-12-03', 'Foil', '', 'Not found', 'Yes', 'h3', AD.foilVideo, 'New contact'],
    ['d@example.com', '2026-12-03', '', 'Founder / small team', 'Likely', 'Yes', 'h4', '', 'New contact'],
    ['e@example.com', '2026-12-03', 'Foil', 'Founder / small team', 'Likely', 'No - internal', 'h5', AD.foilVideo, 'New contact'],
    ['f@example.com', '2026-11-29', 'Foil', 'Founder / small team', 'Likely', 'Yes', 'h6', AD.foilVideo, 'New contact']], key, NOW.toISOString(), 'Synthetic', null);
  assert.deepEqual(out.byAd[AD.foilVideo], { signups: 3, newContacts: 2, identifiableNew: 1, fit: 1, notFit: 1, unknownFit: 1, label: 'Foil' });
  assert.deepEqual([out.unmatched.signups, out.unmatched.reasons, out.excluded], [1, { 'No ad recorded': 1 }, 1]);
  assert.equal(/example\.com|h[1-6]"/.test(JSON.stringify(out)), false);
});

test('page checks stay on allowlisted https hosts', async () => {
  const seen = []; const fetcher = async url => { seen.push(String(url)); return { status: String(url).includes('gone') ? 404 : 200, ok: !String(url).includes('gone') }; };
  const out = await checkPages(['https://yokegtm.com/lp2/ok', 'https://yokegtm.com/lp2/gone', 'http://yokegtm.com/x', 'https://internal.example/x'], ['yokegtm.com'], NOW, fetcher);
  assert.deepEqual([out.checks['https://yokegtm.com/lp2/ok'].ok, out.checks['https://yokegtm.com/lp2/gone'].status], [true, 404]);
  assert.ok(seen.every(u => u.startsWith('https://yokegtm.com/'))); assert.match(out.checks['https://internal.example/x'].note, /Not checked/); assert.equal(out.checks['https://internal.example/x'].status, null);
});
