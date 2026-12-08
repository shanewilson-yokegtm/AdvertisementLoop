// Synthetic inputs only. Account, campaign, ad and folder IDs here are invented; no account evidence lives in this repository.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgClient } from '../../supabase/tests/pgshim.mjs';

export const root = path.resolve(import.meta.dirname, '../..');
export const CREATOR = '00000000-0000-0000-0000-000000000001', TEAMMATE = '00000000-0000-0000-0000-000000000002', ADMIN = '00000000-0000-0000-0000-000000000003', VIEWER = '00000000-0000-0000-0000-000000000004';
export const creator = { user_id: CREATOR, role: 'creator', email: 'one@yokegtm.com', display_name: 'One' };
export const teammate = { ...creator, user_id: TEAMMATE, email: 'two@yokegtm.com', display_name: 'Two' };
export const admin = { ...creator, user_id: ADMIN, role: 'admin', email: 'admin@yokegtm.com', display_name: 'Admin' };
export const viewer = { ...creator, user_id: VIEWER, role: 'viewer', email: 'viewer@yokegtm.com', display_name: 'Viewer' };

export async function database() {
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth,public to anon,authenticated,service_role; grant execute on function auth.uid() to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
  for (const f of readdirSync(path.join(root, 'supabase/migrations')).filter(x => x.endsWith('.sql')).sort())
    await db.exec(readFileSync(path.join(root, 'supabase/migrations', f), 'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm, ''));
  await db.exec(`insert into role_grants values('admin@yokegtm.com','admin'),('viewer@yokegtm.com','viewer');
    insert into auth.users(id,email) values('${CREATOR}','one@yokegtm.com'),('${TEAMMATE}','two@yokegtm.com'),('${ADMIN}','admin@yokegtm.com'),('${VIEWER}','viewer@yokegtm.com');`);
  return { raw: db, db: pgClient(db) };
}

export const SOURCE = '900000000000001', EXPERIMENTS = '900000000000002', WINNERS = '900000000000003';
export const env = { WEEKLY_REVIEW_ACCOUNT_ID: '100200300', WEEKLY_REVIEW_SCOPE: `${SOURCE}:source,${EXPERIMENTS}:experiments,${WINNERS}:winners`, WEEKLY_REVIEW_TIMEZONE: 'America/Vancouver' };
export const NOW = new Date('2026-12-08T18:00:00Z'); // Tuesday; the last completed week is Nov 30 - Dec 6.
export const AD = { foilVideo: '700000000000001', freeStatic: '700000000000002', doesItAll: '700000000000003', c07Motion: '700000000000004', outputVideo: '700000000000005', busy: '700000000000006',
  foilCopy: '700000000000011', staticCopy: '700000000000012' };
export const FOLDER = { foil: '11111111-1111-4111-8111-111111111111', freeStatic: '22222222-2222-4222-8222-222222222222', c07: '33333333-3333-4333-8333-333333333333', output: '44444444-4444-4444-8444-444444444444', draft: '55555555-5555-4555-8555-555555555555' };
const page = slug => `https://yokegtm.com/lp2/${slug}`;
const ad = (adId, name, format, adSetId, spend, formfills, extra = {}) => ({ adId, name, campaignId: SOURCE, adSetId, creativeId: `8${adId.slice(1)}`, status: 'ACTIVE', createdTime: '2026-11-23T10:00:00-0800',
  format, thumbnailUrl: null, videoId: format === 'video' ? `v${adId}` : null, videoUrl: null, imageHash: format === 'static' ? `h${adId}` : null, landingUrl: page('clay-work'), spend, impressions: spend * 40, clicks: Math.round(spend / 4), formfills, ...extra });
const set = (adSetId, name, campaignId, extra = {}) => ({ adSetId, name, campaignId, status: 'ACTIVE', budgetType: 'lifetime', budgetMinor: 45000, remainingMinor: 0, startTime: '2026-11-30T17:30:00-0700', endTime: '2026-12-07T17:30:00-0700',
  audience: 'Interest · GTM engineering', optimization: 'OFFSITE_CONVERSIONS', conversionEvent: 'YokeFormfill', ...extra });

/** Both "500 free contacts" ads on purpose: one is the foil-packet video, the other a different static. */
export const meta = (overrides = {}) => ({ asOf: NOW.toISOString(), mode: 'live', account: { id: '100200300', name: 'Example account', currency: 'CAD', timezone: 'America/Vancouver' },
  formfill: { name: 'YokeFormfill', actionType: 'offsite_conversion.custom.1' },
  campaigns: [{ id: SOURCE, name: 'V3 source', status: 'ACTIVE' }, { id: EXPERIMENTS, name: 'V3 Experiments', status: 'ACTIVE' }, { id: WINNERS, name: 'V3 Winners', status: 'ACTIVE' }],
  adSets: [set('600000000000001', 'Foil test', SOURCE), set('600000000000002', 'Static test', SOURCE), set('600000000000003', 'Benchmark', SOURCE), set('600000000000004', 'C07 test', SOURCE), set('600000000000005', 'Output test', SOURCE),
    set('600000000000006', 'Busy test', SOURCE, { endTime: '2026-12-14T17:30:00-0700', remainingMinor: 20000 }),
    set('600000000000010', 'Winners · Lookalike', WINNERS, { budgetMinor: 90000, remainingMinor: 90000, startTime: '2026-12-07T18:00:00-0700', endTime: '2026-12-14T18:00:00-0700', audience: 'Lookalike 1% · customers' })],
  ads: [
    ad(AD.foilVideo, '500 free contacts · Claim your pack today', 'video', '600000000000001', 200, 12, { landingUrl: page('clay-expense') }),
    ad(AD.freeStatic, '500 free contacts', 'static', '600000000000002', 216, 6),
    ad(AD.doesItAll, 'Does it all', 'video', '600000000000003', 213, 4),
    ad(AD.c07Motion, 'C07 Unlimited lead enrichment · Motion', 'video', '600000000000004', 301, 7, { landingUrl: page('clay-unlimited-enrichment') }),
    ad(AD.outputVideo, 'Output video Nov 23', 'video', '600000000000005', 278, 3),
    ad(AD.busy, 'C04 Busy to prospect', 'static', '600000000000006', 344, 1),
    // Dec 7 copies in the Winners ad set: no spend in the review week, so they are inventory, not candidates.
    ad(AD.foilCopy, '500 free contacts', 'video', '600000000000010', 0, null, { campaignId: WINNERS, videoId: `v${AD.foilVideo}`, createdTime: '2026-12-07T17:00:00-0800', landingUrl: page('clay-expense') }),
    ad(AD.staticCopy, '500 free contacts', 'static', '600000000000010', 0, null, { campaignId: WINNERS, imageHash: `h${AD.freeStatic}`, status: 'PAUSED', createdTime: '2026-12-07T17:00:00-0800' }),
  ], ...overrides });
const n = (signups, newContacts, identifiableNew, fit, notFit, unknownFit, label) => ({ signups, newContacts, identifiableNew, fit, notFit, unknownFit, label });
export const signups = (overrides = {}) => ({ asOf: NOW.toISOString(), mode: 'live', sourceRef: 'Synthetic tracker', lastSync: '2026-12-07 16:04 PT', fitRule: 'Rule v1', timezone: 'America/Los_Angeles',
  byAd: { [AD.foilVideo]: n(9, 8, 7, 4, 1, 4, 'Foil'), [AD.freeStatic]: n(4, 4, 3, 1, 1, 2, 'Static'), [AD.doesItAll]: n(4, 3, 3, 2, 0, 2, 'Does it all'), [AD.c07Motion]: n(6, 6, 5, 3, 1, 2, 'C07'),
    [AD.outputVideo]: n(5, 4, 4, 2, 0, 3, 'Output'), [AD.busy]: n(0, 0, 0, 0, 0, 0, 'Busy') },
  unmatched: { signups: 3, newContacts: 2, identifiableNew: 1, fit: 0, notFit: 0, unknownFit: 3, reasons: { 'No ad recorded': 2, 'Organic': 1 } }, excluded: 2, ...overrides });
const folder = (id, name, kind, state = 'approved') => ({ id, name, kind, state, renditions: ['square', 'portrait', 'story', 'landscape'].map(format => ({ format, assetId: `asset-${id.slice(0, 4)}-${format}`, versionId: `asset-${id.slice(0, 4)}-${format}_v1` })) });
export const library = (overrides = {}) => ({ asOf: NOW.toISOString(), mode: 'live', published: [],
  folders: [folder(FOLDER.foil, '500 free contacts · Foil pack', 'motion'), folder(FOLDER.freeStatic, '500 free contacts · Static', 'static'), folder(FOLDER.c07, 'C07 · Unlimited lead enrichment · Motion', 'motion'),
    folder(FOLDER.output, 'Output video', 'motion'), folder(FOLDER.draft, 'Does it all', 'motion', 'in_review')], ...overrides });
export const pages = (bad = {}) => urls => Promise.resolve({ asOf: NOW.toISOString(), mode: 'live', checks: Object.fromEntries([...new Set(urls)].sort().map(u => [u, bad[u] ? { status: bad[u], ok: false, note: null } : { status: 200, ok: true, note: null }])) });
export const readers = (o = {}) => ({ meta: () => Promise.resolve(meta()), signups: () => Promise.resolve(signups()), library: () => Promise.resolve(library()), pages: pages(), ...o });
