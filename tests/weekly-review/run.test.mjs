import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../campaigns/load.mjs';
import { database, creator, teammate, viewer, admin, env, NOW, AD, readers } from './fixture.mjs';

const { handleWeeklyReview } = load('src/lib/server/weekly-review.ts');
const { registerWeeklyReviewTools } = load('src/lib/weekly-review/mcp.ts');
const WINNERS_SET = '600000000000010';
const deps = (now = NOW) => ({ env, now: () => now, readers: readers(), appUrl: 'https://studio.example' });
const call = (db, actor, method, path, body, d = deps()) => handleWeeklyReview(db, actor, method, path, body, new URLSearchParams(), d);
const rejects = (p, code) => assert.rejects(p, e => (assert.equal(e.code, code, e.message), true));
let n = 0; const key = () => `req-${String(++n).padStart(6, '0')}`;
const P = {
  on: { kind: 'activate_ad', verb: 'Turn on', target: '500 free contacts · Static', why: 'C$72 per fit buyer, best of the week.', expect: 'Shares the Winners budget; moves spend to it.', check: 'Dec 11 · under C$100 per fit buyer.', checkOn: '2026-12-11', adIds: [AD.staticCopy] },
  hold: { kind: 'check_in', verb: 'Hold · decide Dec 10', target: 'Foil video', why: '9 of 10 signups unknown.', expect: 'Nothing changes now.', check: 'Dec 10 · 3+ fit keep, 1 or fewer pause.', checkOn: '2026-12-10', adIds: [AD.foilCopy] },
  keep: { kind: 'no_change', verb: 'Leave running', target: 'C07 motion', why: '3 fit buyers at C$100.', expect: 'Keeps its share.', check: 'Dec 14 · compare at flight end.', adIds: [AD.c07Motion] },
};
async function ready() {
  const { raw, db } = await database(); const r = await call(db, creator, 'POST', ['refresh'], {});
  const brief = await call(db, creator, 'POST', ['brief'], { expectedRevision: r.review.revision, requestKey: key(), analysis: ['Para one.', 'Para two.'], proposals: [P.on, P.hold, P.keep] });
  return { raw, db, brief };
}
const align = (db, rev, body, actor = creator) => call(db, actor, 'POST', ['align'], { expectedRevision: rev, requestKey: key(), ...body }, deps());

test('a brief names exact objects and explains itself, or it is refused', async () => {
  const { db, brief } = await ready();
  assert.deepEqual(brief.brief.proposals.map(p => [p.id, p.kind, p.live]), [['p1', 'activate_ad', true], ['p2', 'check_in', false], ['p3', 'no_change', false]]);
  const rev = brief.revision;
  const bad = (p, code) => rejects(call(db, creator, 'POST', ['brief'], { expectedRevision: rev, requestKey: key(), analysis: ['x'], proposals: [p] }), code);
  await bad({ ...P.on, adIds: ['799999999999999'] }, 'unknown_ad');
  await bad({ ...P.on, adIds: [AD.doesItAll] }, 'ad_set_ended');      // its ad set ended Dec 7: turning it on would not deliver
  await bad({ ...P.on, adIds: [] }, 'target_required');
  await bad({ ...P.hold, checkOn: null }, 'check_date');
  await bad({ ...P.keep, why: '' }, 'invalid');
  await rejects(call(db, viewer, 'POST', ['brief'], { expectedRevision: rev, requestKey: key(), analysis: ['x'], proposals: [P.keep] }), 'forbidden');
  await rejects(call(db, creator, 'POST', ['brief'], { expectedRevision: rev - 1, requestKey: key(), analysis: ['x'], proposals: [P.keep] }), 'conflict');
});

test('a chat change needs approving again; lock needs every proposal decided and makes work orders', async () => {
  const { db, brief } = await ready(); let rev = brief.revision;
  let r = await align(db, rev, { choices: [{ id: 'p1', choice: 'approve' }, { id: 'p2', choice: 'approve' }] }); rev = r.revision;
  r = await align(db, rev, { changes: [{ id: 'p2', checkOn: '2026-12-09', verb: 'Hold · decide Dec 9' }] }); rev = r.revision;
  const p2 = r.brief.proposals.find(p => p.id === 'p2'); assert.equal(p2.choice, null); assert.equal(p2.changed, true); assert.equal(p2.checkOn, '2026-12-09');
  await rejects(align(db, rev, { lock: true }), 'undecided');
  // A teammate's session sees the same proposals and saves against the same revision.
  r = await align(db, rev, { choices: [{ id: 'p2', choice: 'approve' }, { id: 'p3', choice: 'skip' }], lock: true }, teammate); rev = r.revision;
  assert.ok(r.brief.proposals.every(p => p.lockedAt));
  assert.deepEqual(r.workOrders.map(w => [w.agent, w.kind, w.status, w.dueOn]).sort(), [
    ['check_in', 'check_in', 'scheduled', '2026-12-09'], ['check_in', 'check_in', 'scheduled', '2026-12-11'], ['meta', 'activate_ad', 'needs_authorization', null]].sort());
  await rejects(align(db, rev, { changes: [{ id: 'p1', verb: 'Pause' }] }), 'locked');
  await rejects(call(db, creator, 'POST', ['brief'], { expectedRevision: rev, requestKey: key(), analysis: ['x'], proposals: [P.keep] }), 'locked');
});

test('only a person with approval rights authorizes a live change; agents cannot run it before', async () => {
  const { db, brief } = await ready(); let rev = brief.revision;
  let r = await align(db, rev, { choices: [{ id: 'p1', choice: 'approve' }, { id: 'p2', choice: 'skip' }, { id: 'p3', choice: 'approve' }], lock: true }); rev = r.revision;
  const live = r.workOrders.find(w => w.live); const week = '2026-11-30';
  await rejects(call(db, creator, 'POST', ['work'], { step: 'claim', week, workOrderId: live.id, runId: 'run-a', requestKey: key() }), 'not_ready');
  await rejects(call(db, creator, 'POST', ['authorize'], { expectedRevision: rev, requestKey: key(), workOrderIds: [live.id] }), 'forbidden');
  // The Claude connector has no authorize tool at all.
  const tools = new Map(); registerWeeklyReviewTools({ registerTool: (name) => tools.set(name, true) }, db, admin, deps());
  assert.ok(![...tools.keys()].some(t => /authori/.test(t)));
  r = await call(db, admin, 'POST', ['authorize'], { expectedRevision: rev, requestKey: key(), workOrderIds: [live.id] }); rev = r.revision;
  assert.equal(r.workOrders.find(w => w.id === live.id).status, 'queued');
  await rejects(call(db, admin, 'POST', ['authorize'], { expectedRevision: rev, requestKey: key(), workOrderIds: [live.id] }), 'not_waiting');
});

test('agents claim once, report done only with a read-back that matches, and stop on unknown', async () => {
  const { db, brief } = await ready(); const week = '2026-11-30';
  let r = await align(db, brief.revision, { choices: [{ id: 'p1', choice: 'approve' }, { id: 'p2', choice: 'approve' }, { id: 'p3', choice: 'skip' }], lock: true });
  const live = r.workOrders.find(w => w.live);
  r = await call(db, admin, 'POST', ['authorize'], { expectedRevision: r.revision, requestKey: key(), workOrderIds: [live.id] });
  const list = await call(db, creator, 'GET', ['work'], null);
  assert.deepEqual(list.workOrders.filter(w => w.due).map(w => w.id), [live.id]); // check-ins are not due on Dec 8
  const step = (b, actor = creator) => call(db, actor, 'POST', ['work'], { week, workOrderId: live.id, requestKey: key(), ...b });
  const claimKey = key(); const claimed = await call(db, creator, 'POST', ['work'], { step: 'claim', week, workOrderId: live.id, runId: 'run-a', requestKey: claimKey });
  assert.equal(claimed.workOrders.find(w => w.id === live.id).status, 'running');
  const again = await call(db, creator, 'POST', ['work'], { step: 'claim', week, workOrderId: live.id, runId: 'run-a', requestKey: claimKey });
  assert.equal(again.repeated, true);
  await rejects(step({ step: 'claim', runId: 'run-b' }, teammate), 'claimed');
  const at = '2026-12-08T18:05:00Z';
  await rejects(step({ step: 'report', runId: 'run-a', outcome: 'done', after: [{ id: AD.staticCopy, status: 'PAUSED', readAt: at }], result: 'Turned on' }), 'not_verified');
  await rejects(step({ step: 'report', runId: 'run-b', outcome: 'unknown', result: 'x' }), 'not_claimed');
  r = await step({ step: 'report', runId: 'run-a', outcome: 'unknown', result: 'Meta timed out after the update call.' });
  assert.equal(r.workOrders.find(w => w.id === live.id).status, 'unknown');
  await rejects(step({ step: 'claim', runId: 'run-a' }), 'not_ready'); // unknown is never retried by an agent
  await rejects(step({ step: 'reconcile_done', note: 'Checked Ads Manager', observed: [{ id: AD.staticCopy, status: 'ACTIVE', readAt: at }] }), 'forbidden');
  r = await step({ step: 'reconcile_done', note: 'Checked Ads Manager', observed: [{ id: AD.staticCopy, status: 'ACTIVE', readAt: at }] }, admin);
  assert.equal(r.workOrders.find(w => w.id === live.id).status, 'done');
});

test('a due check-in that trips its rule comes back as a proposal, not an action', async () => {
  const { db, brief } = await ready(); const week = '2026-11-30'; const thu = new Date('2026-12-10T17:00:00Z');
  let r = await align(db, brief.revision, { choices: [{ id: 'p1', choice: 'skip' }, { id: 'p2', choice: 'approve' }, { id: 'p3', choice: 'skip' }], lock: true });
  const ci = r.workOrders.find(w => w.agent === 'check_in');
  await rejects(call(db, creator, 'POST', ['work'], { step: 'claim', week, workOrderId: ci.id, runId: 'run-c', requestKey: key() }), 'not_ready');
  const list = await call(db, creator, 'GET', ['work'], null, deps(thu)); assert.equal(list.workOrders.find(w => w.id === ci.id).due, true);
  await call(db, creator, 'POST', ['work'], { step: 'claim', week, workOrderId: ci.id, runId: 'run-c', requestKey: key() }, deps(thu));
  r = await call(db, creator, 'POST', ['work'], { step: 'report', week, workOrderId: ci.id, runId: 'run-c', requestKey: key(), outcome: 'done', result: '1 of 10 fit after enrichment.',
    followUp: { kind: 'pause_ad', verb: 'Pause', target: 'Foil video', why: 'Only 1 of 10 signups is a fit buyer after enrichment.', expect: 'Its budget shifts to the static.', check: 'Dec 14 · cost per fit buyer across Winners.', adIds: [AD.foilCopy] } }, deps(thu));
  const follow = r.brief.proposals.at(-1);
  assert.deepEqual([follow.kind, follow.source, follow.choice, follow.lockedAt], ['pause_ad', 'check_in', null, null]);
  assert.equal(r.workOrders.filter(w => w.kind === 'pause_ad').length, 0);
});
