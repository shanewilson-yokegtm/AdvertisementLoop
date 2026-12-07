import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://studio.example/create/chat' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });
const React = require('react'); const { act } = React; const { createRoot } = require('react-dom/client');
const rootDir = path.resolve(import.meta.dirname, '../..');

// Execute the real components/routes. Only external services and unrelated media are substituted.
function source(file, mocks = {}) {
  const code = ts.transpileModule(readFileSync(path.join(rootDir, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const module = { exports: {} };
  const localRequire = id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('@/')) { const f = 'src/' + id.slice(2); return source(existsSync(path.join(rootDir, f + '.ts')) ? f + '.ts' : f + '.tsx', mocks); }
    return require(id);
  };
  new Function('require', 'module', 'exports', code)(localRequire, module, module.exports);
  return module.exports;
}
const rules = source('src/lib/creative-loop.ts');
const approvalImagePath = path.resolve(rootDir, '../outputs/designer-briefs/C02-reference.png');
const approvalPreviewImage = process.env.APPROVAL_PREVIEW_DIR && existsSync(approvalImagePath)
  ? `data:image/png;base64,${readFileSync(approvalImagePath).toString('base64')}` : undefined;
function captureApprovalPreview(name) {
  if (!process.env.APPROVAL_PREVIEW_DIR) return;
  mkdirSync(process.env.APPROVAL_PREVIEW_DIR, { recursive: true });
  const css = readFileSync(path.join(rootDir, 'src/app/globals.css'), 'utf8');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Approve to folder · ${name}</title><style>${css}</style></head><body><main class="wrap">${document.getElementById('root').innerHTML}</main></body></html>`;
  writeFileSync(path.join(process.env.APPROVAL_PREVIEW_DIR, name + '.html'), html);
}
let root;
async function mount(Component) {
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(React.createElement(Component)));
}
async function finish() { await act(async () => root?.unmount()); sessionStorage.clear(); window.history.replaceState(null, '', '/'); }
const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text);
const buttonStarting = text => [...document.querySelectorAll('button')].find(b => b.textContent.startsWith(text));
const v1 = { id: 'asset_v1', asset_id: 'asset', version: 1, file_path: 'one.png', poster_path: null, render: { state: 'ready' }, content_type: 'image/png', qa: [], copy: {}, source: {} };
const v2 = { ...v1, id: 'asset_v2', version: 2, file_path: 'two.png' };
const asset = { id: 'asset', concept_name: 'Test ad', kind: 'static', format: 'square', latest_version: 1, owner_id: 'shane' };
let member = { user_id: 'shane', role: 'admin' };

function reviewFixture(initial = [v1], query = '') {
  const writes = []; const pushed = []; const rows = { assets: [asset], versions: initial, reviews: [], comments: [], shares: [], revision_jobs: [], processing: [], higgsfield_jobs: [] };
  const replaced = []; const queue = { saveError: null, readError: null, assets: [], versions: [], reviews: [] };
  let Page;
  const render = () => root.render(React.createElement(Page));
  const mocks = {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    'next/navigation': { useParams: () => ({ id: 'asset' }), useSearchParams: () => new URLSearchParams(query), useRouter: () => ({ replace: url => { replaced.push(url); query = url.split('?')[1] || ''; render(); }, push: url => { pushed.push(url); } }) },
    '@/lib/data': { useRows: table => ({ rows: rows[table], ready: true, reload: () => {} }), useSigned: () => ({}), useMembers: () => () => 'Shane', can: () => true, canManage: (m, a) => m.role === 'admin' || a?.owner_id === m.user_id, fmtDate: () => '', fmtSec: () => '', fmtBytes: () => '', isVideo: () => false, FORMATS: {}, KIND_LABEL: {}, frameLabel: (v, f) => f },
    '@/components/Process': { __esModule: true, default: () => React.createElement('button', { id: 'process-panel', type: 'button' }, 'Process feedback'), activeProcessing: p => (p && ['approved', 'executing'].includes(p.status) ? p : null) },
    '@/components/ChangeLog': { __esModule: true, default: () => null },
    '@/components/Higgsfield': { useHiggsfieldPoll: () => {} },
    '@/lib/supabase/browser': { sb: () => ({ from: table => ({
      select: () => ({in: async () => ({data:queue[table],error:queue.readError})}),
      insert: async row => { writes.push({ table, ...row }); return { error: null }; },
      upsert: async row => { writes.push({ table, ...row }); return { error: queue.saveError }; },
      update: row => ({ eq: async (k, val) => { writes.push({ table, ...row, [k]: val }); return { error: queue.saveError }; } }) }) }) },
    '@/components/Shell': { useApp: () => ({ member, toast: () => {} }) },
    '@/components/Media': { Player: ({ v }) => React.createElement('div', { id: 'selected-media' }, v.id), Thumb: ({ v }) => React.createElement('img', { 'data-version': v.id, src: approvalPreviewImage, alt: '' }) },
    '@/components/Chips': { statusChip: () => null, renderChip: () => null },
    '@/components/Upload': { __esModule: true, default: () => null },
    '@/components/Share': { __esModule: true, default: () => null },
    '@/components/VoiceNote': { useRecorder: () => ({ state: 'idle', sec: 0, take: null, supported: false, start: async () => {}, stop: () => {}, clear: () => {} }), saveVoiceComment: async () => 'c1', RecordControl: () => null },
  };
  Page = source('src/app/a/[id]/page.tsx', mocks).default;
  return { Page, rows, writes, render, pushed, replaced, queue };
}

test('review queue advances only after a saved decision, skips reviewed/archived/stale entries, and returns to the filtered queue', async () => {
  const {startReviewQueue,reviewPath} = source('src/lib/review-queue.ts');
  const refs = ['asset','decided','archived','stale','next'].map(id => ({assetId:id,versionId:id+'_v1'}));
  const f = reviewFixture([v1], 'v=asset_v1&review=1');
  startReviewQueue(refs, 'Clay');
  f.queue.assets = refs.map(r=>({id:r.assetId,archived:r.assetId==='archived',latest_version:r.assetId==='stale'?2:1}));
  f.queue.versions = refs.map(r=>({id:r.versionId,asset_id:r.assetId,version:1}));
  f.queue.reviews = [{version_id:'decided_v1'}];
  await mount(f.Page);
  f.queue.saveError = {message:'Save failed'};
  await act(async()=>button('Approve v1').click());
  assert.equal(f.replaced.length,0, 'failed save keeps the current review open');
  f.queue.saveError = null;
  await act(async()=>button('Approve v1').click());
  assert.equal(f.replaced.length, 0, 'saved approval pauses for the folder choice');
  assert.ok(document.querySelector('[role=dialog]'));
  await act(async () => button('Not now').click());
  assert.equal(f.replaced.at(-1),reviewPath(refs.at(-1)));
  await finish();

  const last = reviewFixture([v1], 'v=asset_v1&review=1');
  startReviewQueue([refs[0]], 'Clay');
  await mount(last.Page);
  await act(async()=>button('Reject ad').click());
  assert.equal(last.replaced.at(-1),'/?view=review&q=Clay');
  assert.deepEqual(last.pushed,[]);
  await finish();
});

test('review queue navigation retries never repeat the saved approval', async () => {
  const {startReviewQueue} = source('src/lib/review-queue.ts');
  const f = reviewFixture([v1], 'v=asset_v1&review=1');
  startReviewQueue([{assetId:'asset',versionId:'asset_v1'},{assetId:'next',versionId:'next_v1'}], '');
  f.queue.readError = {message:'Offline'};
  await mount(f.Page);
  await act(async()=>button('Approve v1').click());
  await act(async()=>button('Not now').click());
  assert.equal(f.replaced.length,0);
  assert.ok(button('Next ad'));
  f.queue.readError = null;
  await act(async()=>button('Next ad').click());
  assert.equal(f.writes.length,1);
  assert.equal(f.replaced.at(-1),'/?view=review');
  await finish();
});

test('realtime upload does not move the media or approval target; explicit selection does', async () => {
  const f = reviewFixture(); await mount(f.Page);
  f.rows.versions = [v1, v2]; await act(f.render);
  assert.equal(document.getElementById('selected-media').textContent, v1.id);
  assert.match(document.body.textContent, /newer version is available/);
  await act(async () => button('Approve v1').click());
  assert.equal(f.writes[0].version_id, v1.id);
  await act(async () => button('Not now').click());
  assert.equal(document.querySelectorAll('[role="radio"]').length, 0, 'no always-visible version strip');
  assert.match(document.getElementById('viewing').textContent, /Viewing v1 · older, latest is v2/);
  const hist = document.getElementById('history'); assert.equal(hist.open, false);
  assert.equal(hist.querySelector('[aria-current="true"]').textContent, 'v1');
  await act(async () => { hist.open = true; });
  await act(async () => [...hist.querySelectorAll('button')].find(b => b.textContent === 'v2').click());
  assert.equal(document.getElementById('selected-media').textContent, v2.id);
  await finish();
});

test('approval opens a seeded folder confirmation; creation retries keep the exact approved version', async () => {
  const realFetch = globalThis.fetch;
  const requests = [];
  let fail = true;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { ok: !fail, json: async () => fail ? { message: 'Folder service unavailable' } : {
      folder: { id: 'folder_exact', name: 'Test ad' },
      renditions: [{ format: 'square', version_id: v1.id }], missingFormats: ['feed45', 'vertical'],
      production: { status: 'awaiting_production', automatic: false, handoff: 'Continue the exact approved concept in folder_exact, asset asset, version asset_v1.', launchUrl: 'claude://cowork/new?q=Continue%20the%20exact%20approved%20concept' },
    } };
  };
  const f = reviewFixture([v1, v2], 'v=asset_v1');
  try {
    await mount(f.Page);
    await act(async () => button('Approve v1').click());
    const modal = document.querySelector('[role=dialog]');
    assert.ok(modal);
    assert.equal(modal.getAttribute('aria-modal'), 'true');
    assert.match(modal.textContent, /Do you want to create the folder based off this asset\?/);
    assert.match(modal.textContent, /Test ad/);
    assert.match(modal.textContent, /Approved v1/);
    assert.equal(modal.querySelector('[data-version]').getAttribute('data-version'), v1.id);
    assert.equal(modal.querySelectorAll('input, select').length, 0, 'the approved file carries its name, media type and source');
    assert.deepEqual(requests, [], 'approval does not itself create a folder');
    assert.equal(document.activeElement.textContent, 'Create campaign folder');
    await act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })));
    assert.equal(document.activeElement.textContent, 'Not now', 'keyboard focus stays within the confirmation');
    captureApprovalPreview('approval-question');
    // A shared update cannot change the exact version this confirmation is based on.
    f.rows.versions = [v1, v2, { ...v2, id: 'asset_v3', version: 3 }];
    await act(f.render);
    await act(async () => [...modal.querySelectorAll('button')].find(b => b.textContent === 'Create campaign folder').click());
    assert.deepEqual(requests, [{ url: '/api/creative-packages/from-approved-asset', body: { assetId: 'asset', versionId: v1.id } }]);
    assert.match(document.querySelector('[role=alert]').textContent, /Folder service unavailable.*approval is saved/);
    assert.equal(f.writes.length, 1, 'folder failure does not repeat approval');
    fail = false;
    await act(async () => [...modal.querySelectorAll('button')].find(b => b.textContent === 'Create campaign folder').click());
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0], 'retry uses the same exact asset/version');
    assert.match(modal.textContent, /Campaign folder ready/);
    assert.match(modal.textContent, /1\/4 renditions attached/);
    assert.doesNotMatch(modal.textContent, /Generating|Rendering|Queued/);
    const launch = [...modal.querySelectorAll('a')].find(a => a.textContent === 'Prepare assets in Claude');
    assert.equal(launch.getAttribute('href'), 'claude://cowork/new?q=Continue%20the%20exact%20approved%20concept');
    assert.equal(document.activeElement, launch, 'success focuses the prepared Claude request');
    const fallbackSummary = modal.querySelector('.folder-handoff summary');
    fallbackSummary.focus();
    await act(async () => fallbackSummary.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
    assert.equal(document.activeElement, launch, 'collapsed fallback fields do not let focus escape the dialog');
    assert.match(modal.textContent, /Send the prepared request in Claude to begin/);
    assert.equal(f.writes.length, 1);
    captureApprovalPreview('folder-created');
    await act(async () => button('Done').click());
    assert.equal(document.querySelector('[role=dialog]'), null);
    assert.equal(document.body.style.overflow, '');
  } finally { globalThis.fetch = realFetch; await finish(); }
});

test('approving an existing production rendition reuses its folder without a new-folder prompt', async () => {
  const realFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (...args) => { requests.push(args); throw new Error('Unexpected folder creation'); };
  const f = reviewFixture([v1], 'v=asset_v1&review=1');
  f.rows.creative_package_assets = [{ package_id: 'production_folder', asset_id: 'asset' }];
  f.rows.creative_package_readiness = [{ id: 'production_folder', name: 'Existing concept', state: 'production', concept_version_id: 'different_seed_v1' }];
  try {
    await mount(f.Page);
    await act(async () => button('Approve v1').click());
    assert.equal(document.querySelector('[role=dialog]'), null, 'rendition approval is a file review, not a new concept');
    assert.deepEqual(requests, []);
    assert.equal(f.writes.length, 1);
    assert.equal(f.replaced.at(-1), '/?view=review');
    assert.ok([...document.querySelectorAll('a')].some(a => a.textContent === 'View campaign folder'));
    assert.equal(button('Create campaign folder'), undefined);
  } finally { globalThis.fetch = realFetch; await finish(); }
});

test('failed approval never opens the folder prompt; declining it creates no folder', async () => {
  const realFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (...args) => { requests.push(args); throw new Error('Unexpected folder write'); };
  const f = reviewFixture([v1]);
  try {
    await mount(f.Page);
    f.queue.saveError = { message: 'Approval not saved' };
    await act(async () => button('Approve v1').click());
    assert.equal(document.querySelector('[role=dialog]'), null);
    f.queue.saveError = null;
    await act(async () => button('Approve v1').click());
    const modal = document.querySelector('[role=dialog]');
    assert.ok(modal);
    await act(async () => modal.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(document.querySelector('[role=dialog]'), null, 'Escape has the same effect as Not now');
    assert.deepEqual(requests, []);
    assert.equal(document.querySelector('.asset').hasAttribute('inert'), false);
  } finally { globalThis.fetch = realFetch; await finish(); }
});

test('a shared link opens its exact version and an unknown version never falls back to latest', async () => {
  let f = reviewFixture([v1, v2], 'v=asset_v1'); await mount(f.Page);
  assert.equal(document.getElementById('selected-media').textContent, v1.id); await finish();
  f = reviewFixture([v1, v2], 'v=missing'); await mount(f.Page);
  assert.match(document.body.textContent, /Version not found/); assert.equal(button('Approve v1'), undefined); await finish();
});

test('pending media cannot be approved in the UI', async () => {
  const f = reviewFixture([{ ...v1, file_path: null, render: { state: 'pending' } }]); await mount(f.Page);
  assert.equal(button('Approve v1').disabled, true); await act(async () => button('Approve v1').click());
  assert.equal(f.writes.length, 0); await finish();
});

test('one feedback box: needs text, then saves feedback on the version being viewed', async () => {
  const f = reviewFixture(); await mount(f.Page);
  assert.equal(button('Request changes'), undefined, 'no separate request-changes flow');
  assert.equal(button('Add feedback').disabled, true);
  const box = document.getElementById('cmt');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => { setter.call(box, 'Make the logo bigger'); box.dispatchEvent(new window.Event('input', { bubbles: true })); });
  assert.equal(button('Add feedback').disabled, false);
  await act(async () => { box.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); }); await act(async () => {});
  assert.deepEqual(f.writes.map(w => [w.table, w.version_id, w.body]), [['comments', v1.id, 'Make the logo bigger']]);
  await finish();
});

test('two action rows: Process feedback, Approve, Reject ad; then Share, Download; More only when it has items', async () => {
  let f = reviewFixture(); await mount(f.Page);
  const rows = [...document.querySelectorAll('.actions')];
  assert.equal(rows.length, 2);
  const labels = r => [...r.children].filter(e => e.tagName === 'BUTTON').map(b => b.textContent);
  assert.deepEqual(labels(rows[0]), ['Process feedback', 'Approve v1', 'Reject ad']);
  assert.deepEqual(labels(rows[1]), ['Share', 'Download']);
  assert.ok(!rows[1].querySelector('summary[aria-label="More actions"]'), 'no empty More menu');
  assert.equal([...document.querySelectorAll('button')].filter(b => b.textContent === 'Process feedback').length, 1, 'one process action, at the top');
  assert.equal([...document.querySelectorAll('button')].filter(b => b.textContent.startsWith('Reject ad')).length, 1, 'one Reject ad, not duplicated in a menu');
  for (const label of ['Iterate with Claude', 'Upload new version', 'Suggest a change', 'Share for review', 'Regenerate ad', 'Continue in Claude']) assert.equal(button(label), undefined, label + ' gone');
  await finish();
  f = reviewFixture(); f.rows.assets = [{ ...asset, archived: true }]; await mount(f.Page);
  assert.ok(!buttonStarting('Reject ad'), 'archived ads have no Reject');
  const more = document.querySelector('summary[aria-label="More actions"]');
  assert.ok(more && more.parentElement.querySelector('.menu').contains(button('Restore to Library')), 'Restore stays reachable under More');
  await finish();
});
test('reject removes the ad from the Library', async () => {
  const f = reviewFixture(); await mount(f.Page);
  await act(async () => buttonStarting('Reject ad').click());
  assert.deepEqual(f.writes.map(w => [w.table, w.id, w.archived]), [['assets', 'asset', true]]);
  assert.deepEqual(f.pushed, ['/']);
  await finish();
});

test('a member who does not own the ad can comment but cannot revise, reject or process it', async () => {
  member = { user_id: 'teng', role: 'creator' };
  const f = reviewFixture([v1, v2], 'v=asset_v1'); await mount(f.Page);
  for (const label of ['Share', 'Download']) assert.ok(button(label), label + ' shown');
  assert.ok(!buttonStarting('Reject ad'), 'Reject ad hidden'); assert.ok(!button('Revert to v1'), 'Revert hidden');
  assert.equal(document.querySelectorAll('.incl').length, 0, 'no include controls on someone else’s ad');
  assert.equal(document.getElementById('process-panel'), null); assert.ok(!button('Process feedback'));
  assert.ok(document.getElementById('cmt'), 'comment box available');
  await finish(); member = { user_id: 'shane', role: 'admin' };
});

test('the owner always has Process feedback at the top, and can revert an older version', async () => {
  member = { user_id: 'shane', role: 'creator' };
  const f = reviewFixture([v1, v2], 'v=asset_v1'); f.rows.comments = [{ id: 'c1', asset_id: 'asset', version_id: v1.id, author: 'teng', body: 'Bigger logo', status: 'open', created_at: '' }]; await mount(f.Page);
  assert.ok(document.querySelector('.actions').contains(document.getElementById('process-panel')));
  assert.ok(button('Revert to v1'));
  await finish(); member = { user_id: 'shane', role: 'admin' };
});

// ---------- Feedback: one running list (Include per item) + one Process feedback action at the top (real components) ----------
const cA = { id: 'c-a', asset_id: 'asset', version_id: 'asset_v2', author: 'teng', body: 'Shorter headline', status: 'open', created_at: '' };
const cB = { id: 'c-b', asset_id: 'asset', version_id: 'asset_v1', author: 'henry', body: 'Coral CTA', status: 'open', created_at: '', decision: 'approved' };
const cC = { id: 'c-c', asset_id: 'asset', version_id: 'asset_v1', author: 'henry', body: 'Louder', status: 'dismissed', created_at: '', resolution_note: 'Sound is fine' };
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
function threadFixture(comments, manage = true, inFlight = [], runs = [], viewedVersionId) {
  const calls = [];
  const mod = source('src/components/FeedbackThread.tsx', {
    '@/lib/supabase/browser': { sb: () => ({ rpc: async (fn, args) => { calls.push({ fn, args }); return { data: {}, error: null }; } }) },
    '@/lib/data': { fmtDate: () => '', fmtSec: s => String(s) },
  });
  const props = { comments, vs: [v1, v2], manage, inFlight: new Set(inFlight), nextVersion: 3, latestVersion: 2, viewedVersionId, who: id => id || 'Claude', audioUrls: {}, toast: () => {}, reload: () => {} };
  const Thread = () => React.createElement(React.Fragment, null, React.createElement(mod.default, props),
    React.createElement(mod.PreviousRuns, { ...props, runs, shares: [], onOpen: () => {} }));
  return { Thread, calls };
}
function regenFixture(proc, comments, { engine = 'creative/clay/engine.js', me = 'shane' } = {}) {
  const calls = [];
  const Bar = source('src/components/Process.tsx', {
    '@/lib/supabase/browser': { sb: () => ({ rpc: async (fn, args) => { calls.push({ fn, args }); return { data: {}, error: null }; } }) },
    '@/lib/data': { fmtDate: () => '' },
  }).default;
  const props = { a: asset, vs: [v1, { ...v2, source: engine ? { engine, tool: 'Claude' } : { tool: 'Claude Design' } }], comments, proc, reload: () => {}, toast: () => {}, onOpen: () => {}, me, who: id => ({ teng: 'Teng He', shane: 'Shane' })[id] || 'Someone' };
  return { Bar: () => React.createElement(Bar, props), calls };
}
const includes = () => [...document.querySelectorAll('.incl input')];
const rejectFb = () => [...document.querySelectorAll('button')].filter(b => b.textContent === 'Reject feedback');

test('owner: Include ticks save as approved/undecided right away; Reject feedback is a small separate action', async () => {
  const f = threadFixture([cA, cB]); await mount(f.Thread);
  assert.equal(f.calls.length, 0, 'opening the ad changes nothing');
  assert.equal(document.querySelectorAll('.decide').length, 0, 'no Approve/Reject pair on each comment');
  const byBody = body => [...document.querySelectorAll('li.fb')].find(li => li.textContent.includes(body));
  const incA = byBody('Shorter headline').querySelector('.incl input'), incB = byBody('Coral CTA').querySelector('.incl input');
  assert.equal(incA.checked, false); assert.equal(incB.checked, true);
  assert.match(incA.getAttribute('aria-label'), /Include teng’s feedback in the next version/);
  await act(async () => incA.click()); await flush();
  await act(async () => byBody('Shorter headline').querySelector('.linkish').click()); await flush();
  await act(async () => incB.click()); await flush();
  assert.deepEqual(f.calls.map(c => [c.fn, c.args.p_comment, c.args.p_decision]), [['feedback_decide', 'c-a', 'approved'], ['feedback_decide', 'c-a', 'rejected'], ['feedback_decide', 'c-b', 'undecided']]);
  await finish();
});
test('one thread: decided items are kept as history, rejected ones can be undone by the owner', async () => {
  const f = threadFixture([cA, cB, cC], true, ['c-b']); await mount(f.Thread);
  assert.equal(includes().length, 1, 'only open, not-processing items get an Include control');
  const t = document.body.textContent;
  assert.match(t, /Processing into v3/); assert.match(t, /Reason: Sound is fine/);
  const hist = document.getElementById('history');
  assert.ok(hist.contains([...document.querySelectorAll('li')].find(li => /Louder/.test(li.textContent))), 'rejected feedback lives in the history drawer');
  assert.ok(hist.contains(button('Undo')));
  await act(async () => button('Undo').click()); await flush();
  assert.deepEqual(f.calls.map(c => [c.args.p_comment, c.args.p_decision]), [['c-c', 'undecided']]);
  await finish();
});

test('teammates read the full attributed thread without decision controls', async () => {
  const f = threadFixture([cA, cB, cC], false); await mount(f.Thread);
  assert.equal(includes().length, 0); assert.equal(rejectFb().length, 0); assert.ok(!button('Undo'));
  const t = document.body.textContent;
  assert.match(t, /teng/); assert.match(t, /Shorter headline/); assert.match(t, /Waiting for owner/); assert.match(t, /Included by owner/);
  await finish();
});

test('one running list holds every open and processing comment, any version; done items only in the closed history', async () => {
  const applied = { ...cA, id: 'c-ap', body: 'Old applied note', status: 'applied', applied_in: 'asset_v2', version_id: 'asset_v1' };
  const going = { ...cA, id: 'c-go', body: 'Going now', decision: 'approved' };
  const old = { ...cA, id: 'c-old', version_id: 'asset_v1', body: 'From the first cut' };
  const orphan = { ...cA, id: 'c-orph', body: 'Applied somewhere unknown', status: 'applied', applied_in: null };
  const runs = [{ id: 'r1', status: 'done', reviewed_version_id: 'asset_v1', result_version_id: 'asset_v2', comment_ids: ['c-ap'], instructions: null, message: null, processor: null, started_by: null, updated_at: '', created_at: '' },
    { id: 'r2', status: 'failed', reviewed_version_id: 'asset_v2', result_version_id: null, comment_ids: ['c-b'], instructions: null, message: 'render broke', processor: null, started_by: null, updated_at: '', created_at: '' }];
  const f = threadFixture([old, cA, cB, cC, applied, going, orphan], true, ['c-go'], runs); await mount(f.Thread);
  const pend = document.querySelector('[aria-labelledby="fpH"]'), hist = document.getElementById('history');
  assert.equal(pend.querySelectorAll('ul').length, 1, 'one list'); assert.equal(pend.querySelectorAll('h3, details').length, 0, 'no subgroup headings or folders');
  assert.equal(document.querySelector('[aria-labelledby="ipH"]'), null, 'no separate In progress section');
  assert.equal(document.getElementById('earlier'), null, 'no Earlier feedback folder');
  const items = [...pend.querySelectorAll('li')].map(li => li.textContent);
  assert.equal(items.length, 4); assert.match(items[0], /Going now.*Processing into v3/, 'processing items lead, marked inline');
  const oldLi = items.find(t => t.includes('From the first cut'));
  assert.match(oldLi, /v1/); assert.match(oldLi, /Still unprocessed · from v1/); assert.doesNotMatch(oldLi, /Applied/);
  assert.match(pend.querySelector('.sechead').textContent, /3 open · 1 included · 1 processing/);
  for (const done of ['Old applied note', 'Louder', 'Applied somewhere unknown']) { assert.ok(!pend.textContent.includes(done)); assert.ok(hist.textContent.includes(done)); }
  assert.equal(hist.tagName, 'DETAILS'); assert.equal(hist.open, false, 'history is closed by default');
  assert.match(hist.textContent, /Made from 1 approved item/); assert.match(hist.textContent, /Failed .* render broke/);
  const orph = [...hist.querySelectorAll('.hist')].find(d => /Applied, version not recorded · 1/.test(d.textContent));
  assert.ok(orph && /Applied somewhere unknown/.test(orph.textContent), 'applied items with no matching version stay in history');
  assert.ok(pend.compareDocumentPosition(hist) & 4, 'history comes after the list');
  await finish();
});
test('long feedback shows a preview with an accessible expand control', async () => {
  const long = { ...cA, id: 'c-long', body: 'x'.repeat(400) + ' END', source: 'slack', source_link: 'https://slack/p1', at_sec: 4 };
  const f = threadFixture([long]); await mount(f.Thread);
  const li = document.querySelector('li.fb'); const more = button('Show all');
  assert.ok(!li.textContent.includes('END')); assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.match(li.textContent, /teng/); assert.match(li.textContent, /v2 · at 4/); assert.ok(li.querySelector('a[href="https://slack/p1"]'));
  await act(async () => more.click());
  assert.ok(li.textContent.includes('END')); assert.equal(button('Show less').getAttribute('aria-expanded'), 'true');
  await finish();
});

test('page order: Give feedback composer first, then feedback to process, then closed history', async () => {
  const f = reviewFixture([v1, v2], 'v=asset_v1');
  f.rows.comments = [{ ...cA, version_id: v1.id }];
  await mount(f.Page);
  const comp = document.getElementById('cmt'), pend = document.querySelector('[aria-labelledby="fpH"]'), hist = document.getElementById('history');
  assert.ok(comp && pend && hist);
  assert.ok(comp.compareDocumentPosition(pend) & 4, 'composer before feedback'); assert.ok(pend.compareDocumentPosition(hist) & 4, 'feedback before history');
  assert.equal(hist.open, false);
  const after = [...document.querySelectorAll('button')].filter(b => pend.compareDocumentPosition(b) & 4 || pend.contains(b)).map(b => b.textContent);
  for (const l of ['Process feedback', 'Regenerate ad', 'Continue in Claude', 'Regenerate in Higgsfield']) assert.ok(!after.includes(l), l + ' not under the list');
  assert.doesNotMatch(document.body.textContent, /Approve feedback to make|Add a note for Claude/);
  assert.match(comp.closest('section').textContent, /Give feedback.*on v1 · older version, latest is v2/);
  assert.equal(document.getElementById('selected-media').textContent, v1.id, 'still pinned to the opened version');
  assert.equal([...document.querySelectorAll('summary')].filter(s => /^History/.test(s.textContent)).length, 0, 'no second history drawer');
  await finish();
});

test('a failed run is a compact, actionable note beside Process feedback; a finished one leaves nothing behind', async () => {
  const base = { id: 'p1', asset_id: 'asset', reviewed_version_id: 'asset_v2', comment_ids: ['c-b'], decisions: [], rev: 1, history: [], updated_at: '' };
  let f = regenFixture({ ...base, status: 'failed', message: 'worker crashed' }, [cA, cB]); await mount(f.Bar);
  const alert = document.querySelector('[role="alert"]');
  assert.match(alert.textContent, /Last run failed/); assert.match(alert.textContent, /worker crashed/); assert.match(alert.textContent, /still open/);
  assert.equal(button('Process feedback').disabled, false, 'can try again'); await finish();
  f = regenFixture({ ...base, status: 'done', result_version_id: 'asset_v2' }, [cA]); await mount(f.Bar);
  assert.equal(document.querySelector('[role="alert"]'), null); assert.equal(document.querySelector('[role="status"]'), null); await finish();
});
test('Process feedback (worker ad) sends everything included (server collects it), not a snapshot', async () => {
  let f = regenFixture(null, [cA]); await mount(f.Bar);
  assert.equal(button('Process feedback').disabled, true, 'nothing included yet');
  assert.equal(button('Process feedback').title, 'Include feedback below to process it'); await finish();
  f = regenFixture(null, [cA, cB]); await mount(f.Bar);
  assert.equal(button('Process feedback').title, 'Make v3 from 1 included item');
  await act(async () => button('Process feedback').click()); await flush();
  assert.deepEqual(f.calls.map(c => [c.fn, c.args.p_asset]), [['feedback_process', 'asset']]);
  assert.equal(document.querySelector('[role="dialog"], [role="alertdialog"]'), null, 'worker ads need no extra step');
  await finish();
});
test('while queued: compact status, Process feedback locked (no second run), cancel before Claude starts', async () => {
  const proc = { id: 'p1', asset_id: 'asset', reviewed_version_id: 'asset_v2', comment_ids: ['c-b'], status: 'approved', decisions: [{ comment_id: 'c-b', decision: 'apply' }], rev: 4, history: [] };
  const f = regenFixture(proc, [cA, cB]); await mount(f.Bar);
  const st = document.querySelector('[role="status"]').textContent;
  assert.match(st, /Queued for v3/); assert.match(st, /1 item marked below/); assert.match(st, /Claude starts within the hour/);
  assert.equal(button('Process feedback').disabled, true, 'no second request while one is queued');
  await act(async () => button('Cancel').click()); await flush();
  assert.equal(f.calls[0].fn, 'processing_set_status'); assert.equal(f.calls[0].args.p_status, 'cancelled');
  await finish();
});
test('the change log shows what changed, accepted and ignored feedback', async () => {
  const log = [{ kind: 'version', at: '', version_id: 'asset_v2', version: 2, from_version: 1, made_by: 'Claude', what_changed: 'Shorter headline',
    round: { reviewed_version: 1, decided_by: 'Shane', note: 'Keep the visual', accepted: [{ author: 'Teng', body: 'Shorter headline', at_sec: 3, source: 'slack', source_link: 'https://slack/p1' }], ignored: [{ author: 'Henry', body: 'Coral CTA', at_sec: null, source: 'app', source_link: null, reason: 'Off brief' }] } }];
  const CL = source('src/components/ChangeLog.tsx', { '@/lib/supabase/browser': { sb: () => ({ rpc: async () => ({ data: log, error: null }) }) }, '@/lib/data': { fmtDate: () => 'Oct 29', fmtSec: s => '0:0' + s } }).default;
  await mount(() => React.createElement(CL, { assetId: 'asset', refreshKey: '1', onOpen: () => {} })); await flush();
  const t = document.body.textContent;
  assert.match(t, /Shorter headline/); assert.match(t, /Accepted · 1/); assert.match(t, /Teng at 0:03/); assert.match(t, /Ignored · 1/); assert.match(t, /Off brief/); assert.match(t, /Note from Shane: Keep the visual/);
  await finish();
});

test('copyable review message includes the version in its URL', () => {
  const share = source('src/components/Share.tsx', { '@/lib/data': { FORMATS: {}, KIND_LABEL: {} }, '@/lib/supabase/browser': {}, './Shell': {} });
  assert.match(share.shareText(asset, v1, ''), /\/a\/asset\?v=asset_v1/);
  assert.notEqual(rules.assetVersionPath('asset', v1.id), rules.assetVersionPath('asset', v2.id));
});

function chatFixture(messages = []) {
  const inserts = []; const rows = { chats: [{ id: 'chat', title: 'Test', create_type: 'static' }], chat_messages: messages, assets: [], versions: [] };
  const mocks = {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    'next/navigation': { useRouter: () => ({}) },
    '@/lib/data': { useRows: table => ({ rows: rows[table], ready: true }), useSigned: () => ({}), useMembers: () => () => 'Shane', can: () => true, fmtDate: () => '', FORMATS: {}, KIND_LABEL: {} },
    '@/lib/supabase/browser': { sb: () => ({ from: table => ({ insert: async row => { inserts.push({ table, ...row }); return { error: null }; } }) }) },
    '@/lib/render': {}, './Media': {}, './Shell': { useApp: () => ({ member, toast: () => {} }) },
    './Higgsfield': { useHiggsfieldOn: () => false, HiggsfieldForm: () => null },
  };
  const Chat = source('src/components/Create.tsx', mocks).ChatView;
  return { Page: () => React.createElement(Chat, { id: 'chat' }), inserts };
}

test('lost connection releases chat controls and retry does not insert the user message twice', async () => {
  const originalFetch = globalThis.fetch; let requests = 0;
  globalThis.fetch = async url => {
    if (url === '/api/health') return { json: async () => ({ configured: { claude: true } }) };
    if (++requests === 1) throw Error('Offline');
    return { ok: true, status: 200, json: async () => ({ stop: 'end_turn' }) };
  };
  try {
    sessionStorage.setItem('pending:chat', JSON.stringify({ body: 'Make the ad', t: 'static' }));
    const f = chatFixture(); await mount(f.Page);
    assert.equal(button('Retry saved request').disabled, false); assert.doesNotMatch(document.body.textContent, /Thinking…/);
    await act(async () => button('Retry saved request').click());
    assert.equal(f.inserts.length, 1); assert.equal(requests, 2); assert.equal(button('Send').disabled, false);
    await finish();
  } finally { globalThis.fetch = originalFetch; }
});

test('the conversation limit offers a new chat and stops accepting more messages', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ configured: { claude: false } }) });
  try {
    const f = chatFixture(Array.from({ length: rules.CHAT_MESSAGE_LIMIT }, (_, i) => ({ id: String(i), role: 'user', body: 'Message' })));
    await mount(f.Page); assert.equal(button('Send').disabled, true);
    assert.equal(button('Start a new chat').disabled, false); assert.match(document.body.textContent, /Library versions are saved/);
    await finish();
  } finally { globalThis.fetch = originalFetch; }
});

test('the API refuses oversized history before calling Anthropic', async () => {
  const previousKey = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'unit-test-only';
  let called = false; const previousFetch = globalThis.fetch; globalThis.fetch = async () => { called = true; throw Error('Unexpected API call'); };
  const client = { from: table => {
    const query = { select: () => query, eq: () => query, order: () => query, maybeSingle: async () => ({ data: table === 'chats' ? { id: 'chat' } : {} }), limit: () => query, throwOnError: async () => ({ data: Array(61).fill({ role: 'user', body: 'Message' }) }), then: fn => Promise.resolve({ data: [] }).then(fn) };
    return query;
  } };
  try {
    const route = source('src/app/api/claude/route.ts', { 'next/server': { NextResponse: { json: (data, init = {}) => ({ data, status: init.status || 200 }) } }, '@/lib/supabase/server': { currentMember: async () => ({ ...member, client }) }, '@/lib/server/prompt': {} });
    const response = await route.POST({ json: async () => ({ chatId: 'chat', type: 'static' }) });
    assert.equal(response.status, 409); assert.equal(response.data.error, 'chat_limit_reached'); assert.equal(called, false);
  } finally { globalThis.fetch = previousFetch; if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = previousKey; }
});

test('media links renew on return to an old tab and do not re-sign healthy links', async () => {
  const realNow = Date.now; let now = 0, calls = 0;
  Date.now = () => now;
  const data = source('src/lib/data.ts', { './supabase/browser': { sb: () => ({ storage: { from: () => ({ createSignedUrls: async paths => ({ data: paths.map(p => ({ path: p, signedUrl: 'url-' + ++calls })) }) }) } }) } });
  const Page = () => React.createElement('div', { id: 'url' }, data.useSigned(['movie.mp4'])['movie.mp4']);
  try {
    await mount(Page); assert.equal(document.getElementById('url').textContent, 'url-1');
    await act(async () => window.dispatchEvent(new window.Event('focus'))); assert.equal(calls, 1);
    now = 56 * 60_000;
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.equal(document.getElementById('url').textContent, 'url-2'); await finish();
  } finally { Date.now = realNow; }
});

test('renewing the same video URL preserves its playhead and playback intent', async () => {
  const proto = dom.window.HTMLMediaElement.prototype;
  const load = proto.load, play = proto.play; let plays = 0;
  proto.load = function () { this.currentTime = 0; };
  proto.play = async () => { plays++; };
  let url = 'https://media.example/first';
  const { Player } = source('src/components/Media.tsx', { '@/lib/data': { isVideo: () => true, fmtSec: () => '' } });
  try {
    const Page = () => React.createElement(Player, { v: v1, urls: { 'one.png': url } });
    await mount(Page); const video = document.getElementById('pv');
    video.dispatchEvent(new window.Event('loadedmetadata'));
    video.currentTime = 7; Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'duration', { configurable: true, value: 60 });
    url = 'https://media.example/renewed'; await act(async () => root.render(React.createElement(Page)));
    video.dispatchEvent(new window.Event('loadedmetadata'));
    assert.equal(video.currentTime, 7); assert.equal(plays, 1); await finish();
  } finally { proto.load = load; proto.play = play; }
});

test('Higgsfield form: 9 s default, 4-12 s, 720p, sound toggle, one request per press', async () => {
  const pushed = []; const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url === '/api/higgsfield/usage') return new Response(JSON.stringify({ seconds_this_month: 14, generations_this_month: 1, monthly_cap_seconds: null }));
    return new Response(JSON.stringify({ asset_id: 'ast_x', version_id: 'ast_x_v1', job_id: 'j', status: 'submitted' }));
  };
  if (!globalThis.crypto?.randomUUID) globalThis.crypto = require('node:crypto').webcrypto;
  const { HiggsfieldForm } = source('src/components/Higgsfield.tsx', { 'next/navigation': { useRouter: () => ({ push: u => pushed.push(u) }) } });
  await mount(() => React.createElement(HiggsfieldForm, { toast: () => {} }));
  await act(async () => {});
  const range = document.querySelector('input[type=range]');
  assert.equal(range.value, '9'); assert.equal(range.min, '4'); assert.equal(range.max, '12');
  assert.match(document.body.textContent, /720p/); assert.match(document.body.textContent, /14s made this month/);
  assert.ok(document.querySelector('input[role=switch]'));
  assert.equal(button('Generate 9s video').disabled, true, 'needs a prompt');
  const ta = document.querySelector('textarea');
  const setVal = (el, v) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v); el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  await act(async () => setVal(ta, 'A rep closes the laptop'));
  await act(async () => { document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  const gen = calls.filter(c => c.url === '/api/higgsfield/generate');
  assert.equal(gen.length, 1);
  assert.equal(gen[0].body.duration, 9); assert.equal(gen[0].body.format, 'vertical'); assert.equal(gen[0].body.audio, true); assert.ok(gen[0].body.idempotency_key);
  assert.deepEqual(pushed, ['/a/ast_x?v=ast_x_v1']);
  globalThis.fetch = realFetch; await finish();
});

test('Library: explicit folder members stay inside their folder; unrelated same-title assets stay separate', async () => {
  window.history.replaceState(null, '', '/?view=all&date=all');
  const mk = (id, name, format, owner, status, archived = false) => ({ a: { id, concept_name: name, kind: 'motion', format, archived, owner_id: owner }, v: { ...v1, id: id + '_v2', asset_id: id, version: 2, file_path: id + '/v2.mp4', poster_path: null, content_type: 'video/mp4', created_at: '2026-10-29T10:00:00Z' }, status });
  // Same title, different owners, and same owner twice: all independent ads.
  const list = [mk('a0', 'Clay: Credit math', 'square', 'shane', 'approved'), mk('a1', 'Clay: Credit math', 'feed45', 'shane', 'approved'), mk('a2', 'Clay: Credit math', 'vertical', 'shane', 'approved'),
    mk('b1', 'Clay: Credit math', 'vertical', 'teng', 'changes'), mk('b2', 'Other', 'feed45', 'teng', null), mk('c1', 'Old one', 'square', 'shane', null, true)];
  const rows = { assets: list.map(x => x.a), versions: list.map(x => x.v), reviews: list.filter(x => x.status).map(x => ({ version_id: x.v.id, status: x.status })), comments: [],
    creative_package_readiness: [{id:'folder',name:'Clay: Credit math',owner_id:'shane',kind:'motion',state:'approved',ready:true,blockers:[],approved_at:'2026-11-13'},
      {id:'incomplete',name:'Incomplete concept',owner_id:'shane',kind:'motion',state:'production',ready:false,blockers:['vertical: missing asset']}],
    creative_package_assets: [],
    creative_package_renditions: [['square','a0'],['feed45','a1'],['vertical','a2']].map(([format,id])=>({package_id:'folder',format,version_id:id+'_v2'})) };
  const signedFor = [];
  const Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: t => ({ rows: rows[t], ready: true, reload: () => {} }), useSigned: () => ({}), useMembers: () => id => ({ shane: 'Shane', teng: 'Teng' })[id] || 'Teammate',
      useInbox: (scope, on = true) => ({ rows: scope === 'all' && on ? [{ asset_id: 'b1', pending: 2 }] : [] }), can: () => true,
      FORMATS: { feed45: { label: '4:5' }, vertical: { label: '9:16' }, square: { label: '1:1' } }, KIND_LABEL: {}, frameLabel: (v, f) => ({ feed45: '4:5', vertical: '9:16', square: '1:1' })[f] },
    '@/lib/supabase/browser': { sb: () => ({ storage: { from: () => ({ createSignedUrl: async (p, _s, o) => { signedFor.push([p, o.download]); return { data: { signedUrl: 'about:blank#' + p } }; } }) } }) },
    '@/components/Media': { Thumb: () => null }, '@/components/Shell': { useApp: () => ({ member }) },
    '@/components/Upload': { __esModule: true, default: () => null }, '@/components/Chips': { statusChip: s => React.createElement('span', null, s), renderChip: () => null },
  }).default;
  await mount(Page);
  const cards = () => [...document.querySelectorAll('section[aria-label="Individual submissions"] .card')];
  const hrefs = () => cards().map(c => {
    const url = new URL(c.querySelector('a').href);
    url.searchParams.delete('library');
    return url.pathname + url.search + url.hash;
  }).sort();
  assert.deepEqual(hrefs(), ['/a/b1', '/a/b2'], 'explicit members occur once inside their folder; matching titles do not imply membership');
  assert.match(cards().find(c => c.querySelector('a').pathname === '/a/b1').querySelector('.sub').textContent, /Teng · 9:16/, 'owner and format on each card');
  const pick = label => [...document.querySelectorAll('[role=radio]')].find(b => b.textContent.startsWith(label));
  const views = [...document.querySelectorAll('[role=radiogroup][aria-label="Show"] [role=radio]')].map(b => b.textContent);
  assert.deepEqual(views, ['Needs review1', 'Feedback for you0', 'Approved1', 'All4'], 'Approved counts complete folders, not individual approved files');
  await act(async () => pick('Needs review').click());
  assert.deepEqual(hrefs(), ['/a/b2?v=b2_v2&review=1'], 'only live pending versions enter the review queue');
  await act(async()=>cards()[0].querySelector('a').dispatchEvent(new window.MouseEvent('click',{bubbles:true,cancelable:true})));
  assert.deepEqual(source('src/lib/review-queue.ts').readReviewQueue().items,[{assetId:'b2',versionId:'b2_v2'}]);
  await act(async () => pick('Approved').click());
  assert.deepEqual(hrefs(), [], 'Approved has no standalone asset cards');
  assert.match(document.body.textContent,/Approved asset folder/);
  assert.doesNotMatch(document.body.textContent,/Incomplete concept/);
  await act(async () => { [...document.querySelectorAll('button')].find(b => b.textContent === 'Download Stories · 9:16').click(); await new Promise(r => setTimeout(r, 0)); });
  assert.deepEqual(signedFor.map(x => x[0]), ['a2/v2.mp4'], 'downloads exactly that asset');
  assert.match(signedFor[0][1], /Clay Credit math_vertical\.mp4/);
  // Feedback is personal by default; an admin widens it deliberately. Counts belong to the one asset.
  await act(async () => pick('Feedback for you').click());
  assert.deepEqual(hrefs(), [], 'nothing waiting on Shane personally');
  await act(async () => pick('Everyone’s').click());
  assert.deepEqual(hrefs(), ['/a/b1#fpH'], 'only the asset with feedback, with a direct link to the thread');
  assert.equal(document.querySelector('.count').textContent, '2');
  await act(async () => pick('All').click());
  assert.ok(!pick('Everyone’s'), 'scope control only in the feedback view');
  const search = document.querySelector('input[type=search]'); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => { setter.call(search, 'teng'); search.dispatchEvent(new window.Event('input', { bubbles: true })); });
  assert.deepEqual(hrefs(), ['/a/b1', '/a/b2'], 'search matches owners too');
  await finish();
});

test('Library: concept review shows the pinned preview and moves incomplete exports out of the queue', async () => {
  window.history.replaceState(null, '', '/?view=all&date=all');
  const previewAsset = { ...asset, id: 'preview', concept_name: 'Setup', latest_version: 2, format: 'feed45', archived: false };
  const sibling = { ...asset, id: 'square', concept_name: 'Setup square', format: 'square', archived: false };
  const unrelated = { ...asset, id: 'other', concept_name: 'Setup', owner_id: 'teng', archived: false };
  const preview1 = { ...v1, id: 'preview_v1', asset_id: 'preview', width: 1080, height: 1350, created_at: '2026-11-15' };
  const preview2 = { ...preview1, id: 'preview_v2', version: 2, file_path: 'two.png' };
  const square = { ...v1, id: 'square_v1', asset_id: 'square', width: 1080, height: 1080, created_at: '2026-11-15' };
  const folder = { id: 'concept', name: 'Setup concept', owner_id: 'shane', kind: 'static', state: 'concept', ready: false, concept_version_id: 'preview_v1', blockers: ['square: missing asset'], approved_at: null };
  const rows = { assets: [previewAsset, sibling, unrelated], versions: [preview1, preview2, square, { ...v1, id: 'other_v1', asset_id: 'other' }], reviews: [],
    creative_package_readiness: [folder], creative_package_assets: [{ package_id: 'concept', asset_id: 'preview' }, { package_id: 'concept', asset_id: 'square' }], creative_package_renditions: [] };
  const calls = [];
  const Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: t => ({ rows: rows[t] || [], ready: true, reload: async () => {} }), useSigned: () => ({}), useMembers: () => id => id === 'shane' ? 'Shane' : 'Teng',
      useInbox: () => ({ rows: [{ asset_id: 'square', pending: 2 }] }), can: () => true,
      FORMATS: { feed45: { label: '4:5', w: 1080, h: 1350 }, vertical: { label: '9:16', w: 1080, h: 1920 }, square: { label: '1:1', w: 1080, h: 1080 } }, frameLabel: (_v, f) => f },
    '@/lib/supabase/browser': { sb: () => ({ rpc: async (name, args) => { calls.push({ name, args }); if (name === 'approve_creative_concept') folder.state = 'production'; return { error: null }; } }) },
    '@/components/Media': { Thumb: ({ v }) => React.createElement('img', { 'data-version': v.id, alt: 'Preview' }) },
    '@/components/Shell': { useApp: () => ({ member }) }, '@/components/Upload': { __esModule: true, default: () => null },
    '@/components/Chips': { statusChip: s => React.createElement('span', null, s), renderChip: () => null },
  }).default;
  await mount(Page);
  assert.equal(document.querySelectorAll('.concept-card').length, 1);
  assert.equal(document.querySelector('.concept-card img').getAttribute('data-version'), 'preview_v1', 'the concept approval preview is the pinned exact version');
  assert.equal(document.querySelectorAll('section[aria-label="Individual submissions"] .card').length, 1, 'explicit members have no repeated cards');
  assert.equal(document.querySelectorAll('.folder-rendition').length, 0, 'no production checklist before concept approval');
  assert.equal(button('Approve concept').disabled, false);
  assert.equal(buttonStarting('All').textContent, 'All2', 'counts represent one concept and one independent submission');
  await act(async () => button('Approve concept').click());
  assert.deepEqual(calls, [{ name: 'approve_creative_concept', args: { p_id: 'concept' } }]);
  assert.equal(document.querySelectorAll('.folder-rendition').length, 4, 'production requirements appear after concept approval');
  const manage = document.querySelector('.folder-manage');
  assert.ok(manage && !manage.open, 'manual rendition assignment is a secondary repair control');
  assert.equal(manage.querySelectorAll('select').length, 5, 'manual assignments and optional legacy association stay together');
  const productionLaunch = [...document.querySelectorAll('.concept-card a')].find(a => a.textContent === 'Prepare assets in Claude');
  assert.ok(productionLaunch, 'the normal next step is production, not choosing exports');
  const productionPrompt = new URL(productionLaunch.getAttribute('href')).searchParams.get('q');
  assert.equal(productionPrompt.split('\n')[0], 'Setup concept — campaign assets', 'the ad name leads the prepared Claude request');
  assert.match(productionPrompt, /Keep the exact ad name “Setup concept” in this chat’s title/);
  assert.equal(new URL(productionLaunch.getAttribute('href')).searchParams.has('title'), false, 'no undocumented URL title parameter');
  const pick = label => [...document.querySelectorAll('[role=radio]')].find(b => b.textContent.startsWith(label));
  await act(async () => pick('Needs review').click());
  assert.equal(document.querySelectorAll('.concept-card').length, 0, 'a partial package does not appear in the approval queue');
  assert.equal(document.querySelectorAll('section[aria-label="Individual submissions"] .card').length, 1, 'pending grouped renditions cannot leak into standalone review');
  await act(async () => pick('Feedback for you').click());
  assert.equal(document.querySelectorAll('.concept-card').length, 1, 'feedback reaches the containing folder');
  assert.equal(document.querySelectorAll('section[aria-label="Individual submissions"] .card').length, 0);
  assert.match(document.querySelector('.concept-card').textContent, /2 feedback/);
  await finish();
});

test('Library: an empty legacy folder cannot be approved and new submissions require a preview', async () => {
  window.history.replaceState(null, '', '/?view=all&date=all');
  const writes = [];
  const rows = { assets: [asset], versions: [v1], reviews: [], creative_package_assets: [{ package_id: 'with_membership', asset_id: asset.id }], creative_package_renditions: [],
    creative_package_readiness: ['empty', 'empty2', 'empty3', 'empty4', 'with_membership'].map(id => ({ id, name: id === 'with_membership' ? 'Legacy with linked asset' : 'Legacy empty', owner_id: 'shane', kind: 'static', state: 'concept', ready: false, blockers: [], concept_version_id: null })) };
  const Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: t => ({ rows: rows[t] || [], ready: true, reload: async () => {} }), useSigned: () => ({}), useMembers: () => () => 'Shane', useInbox: () => ({ rows: [] }), can: () => true, FORMATS: {}, frameLabel: () => 'square' },
    '@/lib/supabase/browser': { sb: () => ({ rpc: async (name, args) => { writes.push({ name, args }); return { error: null }; } }) },
    '@/components/Media': { Thumb: () => null }, '@/components/Shell': { useApp: () => ({ member }) }, '@/components/Upload': { __esModule: true, default: () => null },
    '@/components/Chips': { statusChip: () => null, renderChip: () => null },
  }).default;
  await mount(Page);
  assert.equal(button('Approve concept'), undefined, 'a name alone cannot be approved');
  assert.equal(document.querySelectorAll('.folder-rendition').length, 0);
  await act(async () => button('Submit concept').click());
  assert.equal(button('Submit for review').disabled, true);
  assert.equal(document.querySelector('label select[required]').value, '', 'submission requires an explicit saved preview');
  assert.deepEqual(writes, []);
  const reconnect = document.querySelector('.folder-reconnect');
  assert.ok(reconnect && !reconnect.open, 'empty legacy folders stay in one collapsed disclosure');
  assert.match(reconnect.querySelector('summary').textContent, /Existing folders to reconnect.*\(4\)/);
  assert.equal(document.querySelectorAll('.concept-library > .concept-grid > .concept-card').length, 1, 'only the folder with explicit membership stays in the main grid');
  assert.match(document.querySelector('.concept-library > .concept-grid > .concept-card').textContent, /Legacy with linked asset/);
  assert.equal(reconnect.querySelectorAll('.concept-card').length, 4, 'all four empty folders remain available for repair without data changes');
  await act(async () => { reconnect.open = true; });
  const repair = reconnect.querySelector('.concept-card .folder-manage');
  assert.ok(repair && !repair.open, 'legacy preview selection stays in collapsed Manage folder');
  assert.equal(repair.querySelector('summary').textContent, 'Manage folder');
  await act(async () => { repair.open = true; });
  const chooser = repair.querySelector('select');
  await act(async () => { chooser.value = v1.id; chooser.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.deepEqual(writes, [{ name: 'set_creative_concept', args: { p_id: 'empty', p_version: v1.id } }]);
  await finish();
});

test('Library: checking saved files verifies the exact folder without approving it', async () => {
  const realFetch = globalThis.fetch; const requests = []; let fail = true; let refreshes = 0;
  const folder = { id: 'c04_folder', name: 'C04 approved concept', owner_id: 'shane', kind: 'static', state: 'production', ready: false, concept_version_id: 'square_v1', approved_at: null, blockers: ['square: exact saved metadata/checksum missing or changed'] };
  const formats = { square: { label: '1:1', w: 1080, h: 1080 }, feed45: { label: '4:5', w: 1080, h: 1350 }, vertical: { label: '9:16', w: 1080, h: 1920 } };
  formats.reels = formats.vertical;
  const assets = Object.keys(formats).map(format => ({ ...asset, id: format, format, archived: false }));
  const versions = Object.keys(formats).map(format => ({ ...v1, id: format + '_v1', asset_id: format, width: formats[format].w, height: formats[format].h }));
  const roles = ['viewer', 'creator', 'approver', 'admin'];
  const Folders = source('src/components/AssetFolders.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useMembers: () => () => 'Shane', useSigned: () => ({}), can: (m, min) => roles.indexOf(m.role) >= roles.indexOf(min), FORMATS: formats, frameLabel: (_v, f) => f },
    '@/lib/supabase/browser': { sb: () => ({ rpc: async () => { throw new Error('Inspection must not approve or rewrite membership'); } }) },
    '@/components/Media': { Thumb: () => null }, '@/components/Chips': { statusChip: () => null, renderChip: () => null },
  }).default;
  const props = { packages: [folder], renditions: Object.keys(formats).map(format => ({ package_id: folder.id, format, version_id: format + '_v1' })), memberships: [], assets, versions,
    reviews: [], member: { user_id: 'shane', role: 'admin' }, view: 'all', pendingFor: () => 0, reviewFolders: new Set(), returnPath: '/', onSaved: async () => { refreshes++; folder.blockers = []; } };
  globalThis.fetch = async (url, init) => {
    requests.push({ url, method: init.method, body: JSON.parse(init.body) });
    return { ok: !fail, json: async () => fail ? { message: 'Saved checksum does not match' } : { folder, inspectedVersionIds: versions.map(v => v.id), recoveredVersionIds: versions.map(v => v.id) } };
  };
  try {
    await mount(() => React.createElement(Folders, props));
    const manage = document.querySelector('.folder-manage');
    assert.ok(manage && !manage.open, 'technical repair is secondary to review');
    await act(async () => { manage.open = true; });
    assert.equal(button('Review 4 assets'), undefined, 'blocked folders can be repaired before review');
    await act(async () => button('Check saved files').click());
    assert.match(document.querySelector('[role=alert]').textContent, /Saved checksum does not match/);
    assert.equal(refreshes, 0);
    assert.equal(folder.approved_at, null);
    fail = false;
    await act(async () => button('Check saved files').click());
    assert.deepEqual(requests, [0, 1].map(() => ({ url: '/api/creative-packages/c04_folder/inspect', method: 'POST', body: {} })));
    assert.match(manage.textContent, /Saved files verified\. Folder approval is unchanged\./);
    assert.equal(refreshes, 1);
    assert.equal(folder.approved_at, null);
    assert.equal(button('Approve all 4 assets'), undefined, 'file inspection alone does not start approval');
    await finish();
    for (const [actor, expected] of [[{ user_id: 'shane', role: 'creator' }, true], [{ user_id: 'reviewer', role: 'approver' }, true], [{ user_id: 'other', role: 'creator' }, false]]) {
      await mount(() => React.createElement(Folders, { ...props, member: actor }));
      assert.equal(!!button('Check saved files'), expected, `inspection access for ${actor.user_id}/${actor.role}`);
      await finish();
    }
  } finally { globalThis.fetch = realFetch; if (root) await finish(); }
});

test('Library: removing a folder hides only the folder and restore preserves file reviews', async () => {
  window.history.replaceState(null, '', '/?view=all&date=all');
  const realFetch = globalThis.fetch; const requests = [];
  const folder = { id: 'archive_folder', name: 'Reviewed files', owner_id: 'shane', kind: 'static', state: 'production', ready: false, concept_version_id: v1.id, blockers: [], approved_at: null, archived_at: null };
  const rows = { assets: [{ ...asset, archived: false }], versions: [v1], reviews: [{ version_id: v1.id, status: 'approved' }], creative_package_readiness: [folder],
    creative_package_assets: [{ package_id: folder.id, asset_id: asset.id }], creative_package_renditions: ['square', 'feed45', 'vertical'].map(format => ({ package_id: folder.id, format, version_id: v1.id })) };
  let Page;
  Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: t => ({ rows: rows[t] || [], ready: true, reload: async () => root.render(React.createElement(Page)) }), useSigned: () => ({}), useMembers: () => () => 'Shane', useInbox: () => ({ rows: [] }), can: () => true,
      FORMATS: { square: { label: '1:1' }, feed45: { label: '4:5' }, vertical: { label: '9:16' } }, frameLabel: () => '1:1' },
    '@/lib/supabase/browser': { sb: () => ({ rpc: async () => { throw new Error('Archive must not change reviews or membership'); } }) },
    '@/components/Media': { Thumb: () => null }, '@/components/Shell': { useApp: () => ({ member }) }, '@/components/Upload': { __esModule: true, default: () => null }, '@/components/Chips': { statusChip: () => null, renderChip: () => null },
  }).default;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body); requests.push({ url, body });
    folder.archived_at = body.archived ? '2026-11-16T18:00:00Z' : null;
    folder.blockers = body.archived ? ['folder: archived'] : [];
    return { ok: true, json: async () => ({ folder }) };
  };
  try {
    await mount(Page);
    assert.match(document.querySelector('.concept-card').textContent, /3\/4 assets attached.*Prepare remaining sizes/);
    assert.equal(buttonStarting('Approved').textContent, 'Approved0', 'reviewed files do not imply folder approval');
    const manage = document.querySelector('.folder-manage');
    await act(async () => { manage.open = true; });
    await act(async () => button('Remove folder from view').click());
    assert.deepEqual(requests, [{ url: '/api/creative-packages/archive_folder/archive', body: { archived: true } }]);
    assert.equal(document.querySelectorAll('.concept-library > .concept-grid .concept-card').length, 0);
    assert.equal(document.querySelectorAll('section[aria-label="Individual submissions"] .card').length, 1, 'the original asset remains accessible outside the removed folder');
    assert.equal(buttonStarting('All').textContent, 'All1', 'removed folders do not add to active counts');
    assert.equal(buttonStarting('Approved').textContent, 'Approved0');
    const removed = document.querySelector('.folder-removed');
    assert.ok(removed && !removed.open, 'removed folders stay in one collapsed restore section');
    await act(async () => { removed.open = true; });
    await act(async () => button('Restore folder').click());
    assert.deepEqual(requests[1], { url: '/api/creative-packages/archive_folder/archive', body: { archived: false } });
    assert.equal(document.querySelector('.folder-removed'), null);
    assert.equal(document.querySelectorAll('.concept-library > .concept-grid .concept-card').length, 1);
    assert.deepEqual(rows.reviews, [{ version_id: v1.id, status: 'approved' }]);
    assert.equal(rows.assets.length, 1);
    assert.equal(folder.approved_at, null, 'restoring never grants final approval');
  } finally { globalThis.fetch = realFetch; await finish(); }
});

test('Library: members see no admin scope control', async () => {
  member = { user_id: 'teng', role: 'creator' };
  const Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: () => ({ rows: [], ready: true }), useSigned: () => ({}), useMembers: () => () => '', useInbox: () => ({ rows: [] }), can: () => true, FORMATS: {}, frameLabel: () => '' },
    '@/lib/supabase/browser': { sb: () => ({}) }, '@/components/Media': { Thumb: () => null }, '@/components/Shell': { useApp: () => ({ member }) },
    '@/components/Upload': { __esModule: true, default: () => null }, '@/components/Chips': { statusChip: () => null, renderChip: () => null },
  }).default;
  await mount(Page);
  await act(async () => [...document.querySelectorAll('[role=radio]')].find(b => b.textContent.startsWith('Feedback for you')).click());
  assert.equal([...document.querySelectorAll('[role=radio]')].find(b => b.textContent.startsWith('Everyone')), undefined);
  assert.match(document.body.textContent, /No ads yet/);
  assert.equal([...document.querySelectorAll('a')].filter(a => a.textContent === 'Create an ad').length, 1, 'one Create call to action');
  await finish(); member = { user_id: 'shane', role: 'admin' };
});

test('Library: this week shows complete folders and recent feedback, with one-click folder approval', async () => {
  window.history.replaceState(null, '', '/');
  const now = new Date().toISOString();
  const old = '2025-10-29T10:00:00Z';
  const formats = { square: { w: 1080, h: 1080 }, feed45: { w: 1080, h: 1350 }, vertical: { w: 1080, h: 1920 } };
  const slots = ['square', 'feed45', 'vertical', 'reels'];
  const rows = { assets: [], versions: [], reviews: [], creative_package_readiness: [], creative_package_assets: [], creative_package_renditions: [] };
  for (const [id, name, count] of [['current', 'A new folder', 4], ['next', 'B new folder', 4], ['partial', 'Incomplete folder', 3]]) {
    rows.creative_package_readiness.push({ id, name, owner_id: 'shane', kind: 'static', state: 'production', created_at: old,
      updated_at: now, blockers: ['square: review approval required', ...(count===3 ? ['reels: missing asset'] : [])], ready: false });
    for (const format of slots.slice(0,count)) {
      const assetId = id + '-' + format;
      const versionId = assetId + '_v1';
      rows.assets.push({ ...asset, id: assetId, archived: false, format, created_at: old });
      rows.versions.push({ ...v1, id: versionId, asset_id: assetId, created_at: now, file_path: assetId + '/file.png' });
      rows.creative_package_renditions.push({ package_id: id, format, version_id: versionId });
    }
  }
  for (const [id, created_at, state] of [['past','2025-11-01T13:00:00Z','ready'],['failed',now,'failed']]) {
    rows.assets.push({ ...asset, id, archived: false, concept_name: id, created_at });
    rows.versions.push({ ...v1, id: id+'_v1', asset_id:id, created_at, render:{state} });
  }
  let Page;
  Page = source('src/app/page.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) },
    '@/lib/data': { useRows: t => ({ rows: rows[t] || [], ready: true, reload: async () => root.render(React.createElement(Page)) }),
      useSigned: () => ({}), useMembers: () => () => 'Shane', can: () => true, FORMATS: formats, frameLabel: (_v,f) => f,
      useInbox: () => ({ rows: [{ asset_id: 'past', pending: 1, latest_feedback_at: now }] }) },
    '@/lib/supabase/browser': { sb: () => ({}) },
    '@/components/Media': { Thumb: () => null, Player: ({v}) => React.createElement('div', { 'data-version':v.id }) },
    '@/components/Shell': { useApp: () => ({ member }) },
    '@/components/Upload': { __esModule: true, default: () => null },
    '@/components/Chips': { statusChip: () => null, renderChip: () => null },
  }).default;
  const click = async label => act(async () => buttonStarting(label).click());
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) return { ok: false, json: async () => ({ message: 'Reels could not be verified.' }) };
    const folder = rows.creative_package_readiness.find(p => url.includes('/'+p.id+'/'));
    Object.assign(folder,{ state:'approved', ready:true, blockers:[], approved_at:now });
    return { ok:true };
  };
  try {
    await mount(Page);
    assert.equal(buttonStarting('Needs review').getAttribute('aria-checked'),'true');
    assert.equal(buttonStarting('This week').getAttribute('aria-checked'),'true');
    assert.equal(buttonStarting('Needs review').textContent,'Needs review2');
    assert.ok(button('1 older item needs review'));
    assert.doesNotMatch(document.body.textContent,/Incomplete folder|failed/);
    await click('Review 4 assets');
    const dialog = () => document.querySelector('dialog');
    assert.deepEqual([...dialog().querySelectorAll('[data-version]')].map(e=>e.getAttribute('data-version')),slots.map(f=>'current-'+f+'_v1'));
    await click('Approve all 4 assets');
    assert.match(dialog().textContent,/Reels could not be verified/);
    assert.match(dialog().textContent,/A new folder/);
    await click('Approve all 4 assets');
    assert.deepEqual(requests[1].versions,Object.fromEntries(slots.map(f=>[f,'current-'+f+'_v1'])));
    assert.match(dialog().textContent,/B new folder/);
    await click('Close');
    assert.equal(buttonStarting('Needs review').textContent,'Needs review1');
    await click('Approved');
    assert.match(document.querySelector('.concept-grid').textContent,/A new folder/);
    await click('Feedback for you');
    const feedbackLink = document.querySelector('section[aria-label="Individual submissions"] a');
    assert.equal(feedbackLink.hash,'#fpH');
    assert.equal(new URL(feedbackLink.href).searchParams.get('library'),'/?view=feedback');
    await click('Needs review');
    await click('1 older item needs review');
    assert.equal(buttonStarting('All time').getAttribute('aria-checked'),'true');
    assert.match(document.querySelector('section[aria-label="Individual submissions"]').textContent,/past/);
  } finally { globalThis.fetch = realFetch; await finish(); }
});

test('This week starts Monday at midnight Pacific across the daylight saving change', () => {
  const { libraryWeek } = source('src/lib/library-review.ts');
  const winter = libraryWeek(new Date('2026-12-07T18:00:00Z'));
  assert.equal(winter('2026-12-07T07:59:59Z'),false);
  assert.equal(winter('2026-12-07T08:00:00Z'),true);
  const summer = libraryWeek(new Date('2026-07-06T18:00:00Z'));
  assert.equal(summer('2026-07-06T06:59:59Z'),false);
  assert.equal(summer('2026-07-06T07:00:00Z'),true);
});

test('account menu holds role, Connect Claude and Sign out; Escape closes it', async () => {
  const { AccountMenu } = source('src/components/Shell.tsx', {
    'next/link': { __esModule: true, default: p => React.createElement('a', p, p.children) }, 'next/navigation': { usePathname: () => '/' },
    '@/lib/data': { useMember: () => ({}), useInbox: () => ({ rows: [] }) }, '@/lib/supabase/browser': { sb: () => ({}) }, './Feedback': { __esModule: true, default: () => null },
  });
  await mount(() => React.createElement(AccountMenu, { member: { user_id: 'teng', email: 'teng@yokegtm.com', display_name: 'Teng He', role: 'creator' }, email: null }));
  const toggle = document.querySelector('.acct > button');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false'); assert.equal(document.querySelector('.menu'), null);
  await act(async () => toggle.click());
  const t = document.querySelector('.menu').textContent;
  assert.match(t, /Teng He/); assert.match(t, /Creator/); assert.match(t, /Connect Claude/); assert.match(t, /Sign out/);
  assert.equal(document.querySelector('.menu a[href="/connect"]').getAttribute('role'), 'menuitem');
  await act(async () => { document.querySelector('.acct').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  assert.equal(document.querySelector('.menu'), null);
  await finish();
});

// ---------- Claude connector consent + sign-in that keeps authorization_id ----------
function consentFixture(details, known = ['claude-connector']) {
  const calls = []; let assigned = null;
  const { Consent } = source('src/components/Consent.tsx', {
    '@/lib/supabase/browser': { sb: () => ({ auth: { oauth: {
      getAuthorizationDetails: async id => { calls.push(['details', id]); return { data: details, error: null }; },
      approveAuthorization: async (id, o) => { calls.push(['approve', id, o]); return { data: { redirect_url: 'https://claude.ai/api/mcp/auth_callback?code=c&state=s' }, error: null }; },
      denyAuthorization: async (id, o) => { calls.push(['deny', id, o]); return { data: { redirect_url: 'https://claude.ai/api/mcp/auth_callback?error=access_denied' }, error: null }; },
    } } }) },
    '@/components/Shell': { useApp: () => ({ member: { user_id: 'teng', display_name: 'Teng He', role: 'creator' } }), roleLabel: r => r },
  });
  return { Comp: () => React.createElement(Consent, { authorizationId: 'auth-123', known, go: u => { assigned = u; } }), calls, assigned: () => assigned };
}
const det = cid => ({ authorization_id: 'auth-123', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', scope: 'openid email', client: { id: cid, name: 'Claude', uri: 'https://claude.ai', logo_uri: '' }, user: { id: 'teng', email: 'teng@yokegtm.com' } });

test('consent: the registered connector shows what it can do as you, and Allow approves this request only', async () => {
  const f = consentFixture(det('claude-connector')); await mount(f.Comp); await flush();
  const t = document.body.textContent;
  assert.match(t, /Connect Claude to Ad Studio\?/); assert.match(t, /claude\.ai/); assert.match(t, /Teng He/);
  assert.match(t, /Paid Higgsfield video and Slack posts still ask you/);
  await act(async () => button('Allow').click()); await flush();
  assert.deepEqual(f.calls.map(c => c.slice(0, 2)), [['details', 'auth-123'], ['approve', 'auth-123']]);
  assert.equal(f.calls[1][2].skipBrowserRedirect, true);
  assert.match(f.assigned(), /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  await finish();
});

test('consent: an unknown OAuth client can only be denied', async () => {
  const f = consentFixture(det('rogue-client')); await mount(f.Comp); await flush();
  assert.match(document.body.textContent, /isn’t the Ad Studio Claude connector/);
  assert.ok(!button('Allow'), 'no Allow for unregistered clients');
  await act(async () => button('Deny').click()); await flush();
  assert.deepEqual(f.calls.map(c => c[0]), ['details', 'deny']);
  await finish();
});

test('consent: an already-approved request returns to Claude without asking again', async () => {
  const f = consentFixture({ redirect_url: 'https://claude.ai/api/mcp/auth_callback?code=again' }); await mount(f.Comp); await flush();
  assert.equal(f.assigned(), 'https://claude.ai/api/mcp/auth_callback?code=again');
  assert.equal(f.calls.length, 1);
  await finish();
});

test('sign-in keeps the full consent URL, query included', () => {
  const { loginRedirect } = source('src/lib/login-redirect.ts');
  const u = loginRedirect(new URL('https://studio.example/oauth/consent?authorization_id=abc-123&x=1'));
  assert.equal(u.pathname, '/login');
  assert.equal(u.searchParams.get('next'), '/oauth/consent?authorization_id=abc-123&x=1');
  assert.equal(loginRedirect(new URL('https://studio.example/')).search, '');
});

test('magic-link callback returns only to same-origin paths, query kept', async () => {
  const redirects = [];
  const mod = source('src/app/auth/callback/route.ts', {
    'next/server': { NextResponse: { redirect: u => { redirects.push(String(u)); return { status: 307 }; } } },
    '@/lib/supabase/server': { userClient: async () => ({ auth: { exchangeCodeForSession: async () => ({ error: null }) } }) },
  });
  for (const next of ['/oauth/consent?authorization_id=abc', '//evil.example/x', '/\\evil.example/x', 'https://evil.example', '/%0d%0aLocation:x']) {
    await mod.GET({ url: 'https://studio.example/auth/callback?code=c&next=' + encodeURIComponent(next) });
  }
  assert.deepEqual(redirects, ['https://studio.example/oauth/consent?authorization_id=abc', 'https://studio.example/', 'https://studio.example/', 'https://studio.example/', 'https://studio.example/%0d%0aLocation:x']);
});

test('frame labels report the real media frame, not the preset name', () => {
  const { frameLabel } = source('src/lib/data.ts', { './supabase/browser': { sb: () => ({}) } });
  assert.equal(frameLabel({ width: 720, height: 960 }, 'feed45'), '3:4', 'a feed preset rendered at 3:4 is labelled 3:4');
  assert.equal(frameLabel({ width: 1080, height: 1350 }, 'feed45'), '4:5');
  assert.equal(frameLabel({ width: 1280, height: 720 }, 'landscape'), '16:9', 'Higgsfield landscape is 16:9, not 1.91:1');
  assert.equal(frameLabel({ width: 720, height: 1280 }, 'vertical'), '9:16');
  assert.equal(frameLabel({ width: null, height: null }, 'feed45'), '4:5', 'no media yet: the preset');
  assert.equal(frameLabel({ width: 1000, height: 700 }, 'square'), '1000×700', 'unknown ratios show the real size');
});

test('Higgsfield ads: Process feedback opens a paid-render confirmation on demand; only Render spends', async () => {
  const calls = []; const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push([String(url), init?.body ? JSON.parse(init.body) : null]); return new Response(JSON.stringify(String(url).includes('usage') ? { seconds_this_month: 54, monthly_cap_seconds: 300 } : { processing_id: 'p', job_id: 'j', status: 'submitted' }), { status: 200 }); };
  const Bar = source('src/components/Process.tsx', { '@/lib/supabase/browser': { sb: () => ({ rpc: async () => ({ error: null }) }) }, '@/lib/data': { fmtDate: () => '' } }).default;
  const hv = { ...v1, file_path: 'a.mp4', render: { state: 'ready' }, spec: { type: 'higgsfield', duration: 6, aspect_ratio: '3:4', audio: false, prompt: 'p' } };
  const cOk = { id: 'c1', status: 'open', decision: 'approved', body: 'Heavier rain' };
  await mount(() => React.createElement(Bar, { a: asset, vs: [hv], comments: [cOk], proc: null, reload: () => {}, toast: () => {}, onOpen: () => {} }));
  assert.equal(document.querySelector('[role="alertdialog"]'), null, 'no permanent confirmation panel');
  assert.ok(!button('Regenerate in Higgsfield') && !button('Regenerate ad'));
  await act(async () => button('Process feedback').click()); await flush();
  assert.equal(calls.filter(c => c[0].includes('revise')).length, 0, 'nothing paid on the first press');
  assert.match(document.querySelector('[role="alertdialog"]').textContent, /Paid Higgsfield render of v2.*1 included item · 6s · 3:4 · no sound · 54s used this month of 300/);
  assert.equal(button('Process feedback').getAttribute('aria-expanded'), 'true');
  await act(async () => button('Not now').click());
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  await act(async () => button('Process feedback').click()); await flush();
  await act(async () => button('Render v2').click()); await flush();
  const rev = calls.filter(c => c[0].includes('/api/higgsfield/revise'));
  assert.equal(rev.length, 1); assert.equal(rev[0][1].confirm, true); assert.equal(rev[0][1].asset_id, 'asset');
  globalThis.fetch = realFetch; await finish();
});
test('a Higgsfield regenerate in progress says so honestly, with no cancel and any unclear outcome shown', async () => {
  const Bar = source('src/components/Process.tsx', { '@/lib/supabase/browser': { sb: () => ({}) }, '@/lib/data': { fmtDate: () => '' } }).default;
  const proc = { id: 'p', reviewed_version_id: 'asset_v1', comment_ids: ['c1'], status: 'executing', engine: 'higgsfield', rev: 1, message: 'Higgsfield’s answer was unclear, so it may be rendering.' };
  await mount(() => React.createElement(Bar, { a: asset, vs: [v1], comments: [], proc, reload: () => {}, toast: () => {}, onOpen: () => {} }));
  assert.match(document.body.textContent, /Rendering v2 in Higgsfield/); assert.match(document.body.textContent, /1 item marked below/);
  assert.match(document.body.textContent, /answer was unclear/);
  assert.ok(!button('Cancel')); assert.equal(button('Process feedback').disabled, true);
  await finish();
});

test('an ad the worker can’t rebuild: Process feedback opens a manual Claude hand-off, never promising the hourly worker', async () => {
  const f = regenFixture(null, [cB], { engine: null }); await mount(f.Bar);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'hand-off opens on demand only');
  await act(async () => button('Process feedback').click());
  const t = document.querySelector('[role="dialog"]').textContent;
  assert.match(t, /Made in Claude Design/); assert.match(t, /hourly worker can’t rebuild/); assert.match(t, /only the 1 included item/); assert.match(t, /ad asset/);
  assert.doesNotMatch(t, /within the hour/);
  assert.ok(button('Copy request'));
  assert.equal(f.calls.length, 0, 'nothing queued');
  await finish();
});
test('a run being made in someone’s Claude says who and since when; only they can cancel', async () => {
  const proc = { id: 'p1', asset_id: 'asset', reviewed_version_id: 'asset_v2', comment_ids: ['c-b'], status: 'executing', engine: 'claude', claimed_by: 'teng', claimed_at: '2026-10-30T15:00:00Z', rev: 2 };
  let f = regenFixture(proc, [cA, cB]); await mount(f.Bar);
  assert.match(document.body.textContent, /Teng He is making v3 in Claude/); assert.ok(!button('Cancel'), 'an admin can’t cancel someone else’s claim from here');
  assert.equal(button('Process feedback').disabled, true, 'no concurrent run');
  await finish();
  f = regenFixture(proc, [cA, cB], { me: 'teng' }); await mount(f.Bar);
  assert.match(document.body.textContent, /You’re making v3 in Claude/);
  await act(async () => button('Cancel').click()); await flush();
  assert.equal(f.calls[0].fn, 'processing_set_status'); assert.equal(f.calls[0].args.p_status, 'cancelled');
  await finish();
});
