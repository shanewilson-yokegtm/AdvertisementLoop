/** Local Weekly Review preview: the shipped page and the shipped handlers on an in-process Postgres.
 * Nothing here talks to an ad account, the tracker or production. Inputs are saved snapshots, labelled Fixture in the page.
 *   npm run preview:weekly-review                      synthetic example data
 *   npm run preview:weekly-review -- --seed file.json  snapshots kept outside this repository
 * Open http://localhost:4317/review (desk) or /review/ads (every ad)  ·  add ?as=two for a second teammate, ?as=viewer for read-only. */
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { load } from '../campaigns/load.mjs';
import * as fx from './fixture.mjs';

const { handleWeeklyReview } = load('src/lib/server/weekly-review.ts');
const { registerWeeklyReviewTools } = load('src/lib/weekly-review/mcp.ts');
const { ApiError } = load('src/lib/server/api.ts');

export async function start({ seed = null, port = 4317 } = {}) {
  const { raw, db } = await fx.database(); const actors = { one: fx.admin, two: fx.teammate, viewer: fx.viewer };
  const now = new Date(seed?.now || fx.NOW); const env = seed?.env || fx.env;
  const urls = (seed?.fixtures?.meta || fx.meta()).ads.filter(a => a.spend > 0 && a.landingUrl).map(a => a.landingUrl);
  const fixtures = seed?.fixtures || { meta: fx.meta(), signups: fx.signups(), library: fx.library(), pages: await fx.pages()(urls) };
  // No live readers: every source comes from a saved snapshot, or shows as not connected.
  const deps = { env, now: () => now, readers: { meta: null, signups: null, library: null, pages: null }, appUrl: `http://localhost:${port}` };
  const call = (actor, method, parts, body, query = new URLSearchParams()) => handleWeeklyReview(db, actor, method, parts, body, query, deps);
  for (const [source, data] of Object.entries(fixtures)) if (data)
    await call(fx.admin, 'POST', ['fixtures'], { source, note: seed?.notes?.[source] || 'Synthetic example', data });
  const claude = actor => { const tools = new Map(); registerWeeklyReviewTools({ registerTool: (name, _config, cb) => tools.set(name, cb) }, db, actor, deps);
    return async (name, args = {}) => JSON.parse((await tools.get(name)(args)).content[0].text); };

  const temp = await mkdtemp(path.join(tmpdir(), 'weekly-review-')); const entry = path.join(temp, 'entry.tsx');
  await writeFile(entry, `import {createRoot} from 'react-dom/client';
import WeeklyReview from ${JSON.stringify(path.join(fx.root, 'src/components/review/WeeklyReview.tsx'))};
import Desk from ${JSON.stringify(path.join(fx.root, 'src/components/review/Desk.tsx'))};
import ${JSON.stringify(path.join(fx.root, 'src/app/globals.css'))};
const ads = location.pathname.startsWith('/review/ads');
createRoot(document.getElementById('app')).render(<main className="wrap" style={{paddingTop:24,paddingBottom:48}}>{ads ? <WeeklyReview/> : <Desk/>}</main>);`);
  await build({ entryPoints: [entry], bundle: true, outfile: path.join(temp, 'app.js'), jsx: 'automatic', platform: 'browser', nodePaths: [path.join(fx.root, 'node_modules')],
    alias: { '@': path.join(fx.root, 'src') }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
  const html = label => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Weekly review · local preview</title><link rel="stylesheet" href="/app.css"></head><body><div style="background:#111317;color:#fff;padding:8px 16px;font:12px Arial;text-align:center">LOCAL PREVIEW · ${label} · saved snapshots · nothing is sent to the ad account</div><div id="app"></div><script src="/app.js"></script></body></html>`;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname.startsWith('/api/weekly-review')) {
        const who = /preview_member=(\w+)/.exec(req.headers.cookie || '')?.[1] || 'one'; let raw = ''; for await (const chunk of req) raw += chunk;
        try { const data = await call(actors[who] || actors.one, req.method, url.pathname.split('/').slice(3).filter(Boolean), raw ? JSON.parse(raw) : null, url.searchParams);
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); }
        catch (e) { res.writeHead(e instanceof ApiError ? e.status : 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.code || 'error', message: e.message })); }
      } else if (['/app.js', '/app.css'].includes(url.pathname)) {
        res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(path.join(temp, url.pathname.slice(1))));
      } else {
        const who = actors[url.searchParams.get('as')] ? url.searchParams.get('as') : 'one';
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': `preview_member=${who}; Path=/; SameSite=Lax` }); res.end(html(`signed in as ${actors[who].display_name} (${actors[who].role})`));
      }
    } catch { res.writeHead(500); res.end('Preview failed'); }
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { url: `http://localhost:${server.address().port}`, raw, db, call, claude, actors, close: () => new Promise(resolve => server.close(resolve)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const seed = arg('--seed') ? JSON.parse(await readFile(path.resolve(arg('--seed')), 'utf8')) : null;
  const preview = await start({ seed, port: Number(arg('--port')) || 4317 });
  console.log(`Weekly review preview: ${preview.url}/review  (second teammate: ?as=two · read-only: ?as=viewer)`);
}
