'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { reviewPath, startReviewQueue } from '@/lib/review-queue';
import { approvalBlock } from '@/lib/creative-loop';
import { assetLibraryPath, campaignFormats, feedbackPath, libraryFilters, libraryWeek, type LibraryView } from '@/lib/library-review';
import { sb } from '@/lib/supabase/browser';
import { useRows, useSigned, useMembers, can, useInbox, frameLabel, type Asset, type Version, type Review } from '@/lib/data';
import { Thumb } from '@/components/Media';
import { useApp } from '@/components/Shell';
import Upload from '@/components/Upload';
import { statusChip, renderChip } from '@/components/Chips';
import { radioKeys, tab } from '@/lib/radio';
import AssetFolders, { type CreativePackage, type PackageRendition, type PackageAsset } from '@/components/AssetFolders';

type Item = { a: Asset; v: Version; status: 'approved' | 'changes' | 'pending' };
const views: [LibraryView, string][] = [['review', 'Needs review'], ['feedback', 'Feedback for you'], ['approved', 'Approved'], ['all', 'All']];

const SearchIcon = () => <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="7" cy="7" r="5" /><path d="M11 11l3.5 3.5" strokeLinecap="round" /></svg>;

export default function Library() {
  const { member } = useApp(); const who = useMembers();
  const assets = useRows<Asset>('assets', { pageBy: ['id'] });
  const versions = useRows<Version>('versions', { pageBy: ['id'] });
  const reviews = useRows<Review>('reviews', { pageBy: ['version_id'] });
  const packages = useRows<CreativePackage>('creative_package_readiness', { pageBy: ['id'] });
  const renditions = useRows<PackageRendition>('creative_package_renditions', { pageBy: ['package_id', 'format'] });
  const memberships = useRows<PackageAsset>('creative_package_assets', { pageBy: ['package_id', 'asset_id'] });
  const [filters, setFilters] = useState(() => libraryFilters(new URL('https://local.invalid/')));
  const [up, setUp] = useState(false);
  const { view, range, q, scope } = filters;
  useEffect(() => {
    const restore = () => setFilters(libraryFilters(new URL(window.location.href)));
    restore();
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  const setFilter = (patch: Partial<typeof filters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    window.history.replaceState(null, '', assetLibraryPath(next.view, next.range, next.q, next.scope));
  };
  const returnPath = assetLibraryPath(view, range, q, scope);
  const isAdmin = member?.role === 'admin';
  // Feedback is personal by default: ads you own. Admins can deliberately widen it to every owner.
  const mine = useInbox('mine'); const everyone = useInbox('all', isAdmin);
  const inbox = scope === 'all' && isAdmin ? everyone : mine;
  const feedback = new Map(inbox.rows.map(row => [row.asset_id, row]));
  const pendingFor = (id: string) => feedback.get(id)?.pending || 0;
  const feedbackAt = (id: string) => feedback.get(id)?.latest_feedback_at;
  const latest: Record<string, Version> = {}; versions.rows.forEach(v => { if (!latest[v.asset_id] || latest[v.asset_id].version < v.version) latest[v.asset_id] = v; });
  const versionsById = new Map(versions.rows.map(v => [v.id, v]));
  const assetsById = new Map(assets.rows.map(a => [a.id, a]));
  const rev: Record<string, string> = Object.fromEntries(reviews.rows.map(r => [r.version_id, r.status]));
  const st = (v: Version) => rev[v.id] || 'pending';
  // Only explicit saved folder membership groups assets; matching titles never merge unrelated work.
  const items: Item[] = assets.rows.filter(a => latest[a.id]).map(a => ({ a, v: latest[a.id], status: st(latest[a.id]) as Item['status'] }))
    .sort((x, y) => +new Date(y.v.created_at) - +new Date(x.v.created_at));
  const live = items.filter(x => !x.a.archived), arch = items.filter(x => x.a.archived);
  const ownerOf = (x: Item) => who(x.a.owner_id, x.a.legacy_creator);
  const allFolders = packages.err ? [] : packages.rows || [];
  const folders = allFolders.filter(p => !p.archived_at);
  const folderIds = new Set(folders.map(p => p.id));
  const folderForAsset = new Map<string, string>();
  const attached = new Map<string, PackageRendition[]>();
  for (const m of memberships.rows || []) if (folderIds.has(m.package_id)) folderForAsset.set(m.asset_id, m.package_id);
  for (const r of renditions.rows || []) {
    const group = attached.get(r.package_id) || [];
    group.push(r);
    attached.set(r.package_id, group);
    const v = versionsById.get(r.version_id);
    if (v && folderIds.has(r.package_id)) folderForAsset.set(v.asset_id, r.package_id);
  }
  for (const p of folders) {
    const v = versionsById.get(p.concept_version_id || '');
    if (v) folderForAsset.set(v.asset_id, p.id);
  }
  const membersOf = (p: CreativePackage) => live.filter(x => folderForAsset.get(x.a.id) === p.id);
  const standalone = live.filter(x => !folderForAsset.has(x.a.id));
  const reviewFolders = new Set<string>();
  const reviewConcepts = new Set<string>();
  for (const folder of folders) {
    if (folder.state === 'concept') {
      const preview = versionsById.get(folder.concept_version_id || '');
      if (preview && assetsById.get(preview.asset_id)?.archived === false && !approvalBlock(preview) && st(preview) !== 'changes') reviewConcepts.add(folder.id);
    }
    if (folder.state !== 'production' || folder.approved_at) continue;
    const files = attached.get(folder.id) || [];
    const complete = campaignFormats.every(format => {
      const version = versionsById.get(files.find(file => file.format === format)?.version_id || '');
      return version && assetsById.get(version.asset_id)?.archived === false && !approvalBlock(version) && st(version) !== 'changes';
    });
    if (complete && folder.blockers.every(b => b.endsWith('review approval required') || b.endsWith('server media inspection required'))) reviewFolders.add(folder.id);
  }
  const inView = (x: Item, k: LibraryView) => k === 'all' || (k === 'review' ? x.status === 'pending' && !approvalBlock(x.v) : k === 'feedback' && pendingFor(x.a.id) > 0);
  const folderInView = (p: CreativePackage, k: LibraryView) => k === 'all' || (k === 'approved' ? p.ready : k === 'review'
    ? reviewConcepts.has(p.id) || reviewFolders.has(p.id) : membersOf(p).some(x => pendingFor(x.a.id) > 0));
  const itemDate = (x: Item, k: LibraryView) => k === 'review' ? x.v.created_at : k === 'feedback' ? feedbackAt(x.a.id) : x.a.created_at;
  const latestDate = (dates: (string | undefined)[]) => dates.reduce<string | undefined>((latest, date) =>
    date && (!latest || Date.parse(date) > Date.parse(latest)) ? date : latest, undefined);
  const folderDate = (p: CreativePackage, k: LibraryView) => {
    if (k === 'feedback') return latestDate(membersOf(p).map(x => feedbackAt(x.a.id)));
    if (k === 'approved') return p.approved_at || p.created_at;
    if (k !== 'review') return p.created_at;
    return latestDate([p.updated_at, p.created_at, versionsById.get(p.concept_version_id || '')?.created_at,
      ...(attached.get(p.id) || []).map(r => versionsById.get(r.version_id)?.created_at)]);
  };
  const needle = q.trim().toLowerCase();
  const matches = (x: Item) => !needle || x.a.concept_name.toLowerCase().includes(needle) || ownerOf(x).toLowerCase().includes(needle);
  const packageMatches = (p: CreativePackage) => !needle || p.name.toLowerCase().includes(needle)
    || who(p.owner_id).toLowerCase().includes(needle) || membersOf(p).some(matches);
  const inWeek = libraryWeek();
  const inRange = (date: string | undefined) => range === 'all' || inWeek(date);
  const newerFirst = (x?: string, y?: string) => (Date.parse(y || '') || 0) - (Date.parse(x || '') || 0);
  const matchingItems = standalone.filter(matches);
  const matchingFolders = folders.filter(packageMatches);
  const olderCount = range === 'week' && (view === 'review' || view === 'feedback')
    ? matchingItems.filter(x => inView(x, view) && !inWeek(itemDate(x, view))).length
      + matchingFolders.filter(p => folderInView(p, view) && !inWeek(folderDate(p, view))).length : 0;
  const shown = matchingItems.filter(x => inView(x, view) && inRange(itemDate(x, view)))
    .sort((x, y) => newerFirst(itemDate(x, view), itemDate(y, view)));
  const shownPackages = matchingFolders.filter(p => folderInView(p, view) && inRange(folderDate(p, view)))
    .sort((x, y) => newerFirst(folderDate(x, view), folderDate(y, view)));
  const counts = new Map(views.map(([k]) => [k, matchingItems.filter(x => inView(x, k) && inRange(itemDate(x, k))).length
    + matchingFolders.filter(p => folderInView(p, k) && inRange(folderDate(p, k))).length]));
  const showArchive = view === 'all' && range === 'all';
  const removedPackages = showArchive ? allFolders.filter(p => p.archived_at && packageMatches(p)) : [];
  const archivedItems = showArchive ? arch.filter(matches) : [];
  const rememberReview = () => {
    try { startReviewQueue(shown.map(x => ({ assetId: x.a.id, versionId: x.v.id })), q, range); }
    catch { /* Review remains available when session storage is unavailable. */ }
  };
  const urls = useSigned([...shown, ...archivedItems].flatMap(x => [x.v.poster_path || (x.v.content_type?.startsWith('image/') ? x.v.file_path : null)]));
  const download = async ({ a, v }: Item) => {
    if (!v.file_path) return;
    const name = `${a.concept_name.replace(/[^\w -]/g, '').trim().slice(0, 60)} ${frameLabel(v, a.format).replace(':', 'x')}.${v.file_path.split('.').pop()}`;
    const { data } = await sb().storage.from('ad-assets').createSignedUrl(v.file_path, 600, { download: name });
    if (!data?.signedUrl) return;
    const el = document.createElement('a'); el.href = data.signedUrl; el.rel = 'noopener'; document.body.appendChild(el); el.click(); el.remove();
  };
  const card = (x: Item) => { const { a, v } = x; const n = pendingFor(a.id);
    const title = a.concept_name.trim();
    return <article key={a.id} className="card" aria-label={`${title}, ${frameLabel(v, a.format)}`}>
      <Link className="cardlink" href={view === 'review' ? reviewPath({assetId:a.id,versionId:v.id})
        : view === 'feedback' ? feedbackPath(a.id, returnPath) : `/a/${a.id}?library=${encodeURIComponent(returnPath)}`} onClick={() => {
        if (view === 'review' && !a.archived) {
          rememberReview();
        }
      }}>
        <div className="frame">
          <span className="badge">{renderChip(v) || statusChip(x.status)}</span>
          {n ? <span className="count" aria-label={`${n} feedback to decide`}>{n}</span> : null}
          <div className={`thumb ${a.format}`}><Thumb v={v} urls={urls} /></div>
        </div>
        <div className="meta"><div className="t">{title}</div><div className="sub">{ownerOf(x)} · {frameLabel(v, a.format)}</div></div>
      </Link>
      {x.status === 'approved' && v.file_path ? <div className="foot"><span className="muted small">v{v.version}</span>
        <button type="button" className="btn small" aria-label={`Download ${title}, ${frameLabel(v, a.format)}`} onClick={() => void download(x)}>Download</button></div> : null}
    </article>; };
  const err = assets.err || versions.err || reviews.err || renditions.err;
  const ready = assets.ready && versions.ready && reviews.ready && packages.ready && renditions.ready && memberships.ready;
  return <>
    <div className="head"><h1>Library</h1>
      {can(member, 'creator') ? <button className="btn ghost" onClick={() => setUp(true)}>Upload</button> : null}</div>
    {err ? <div className="banner err" style={{ marginBottom: 16 }}>Couldn&apos;t load the Library · {err}</div> : null}
    <div className="tools">
      <div className="seg" role="radiogroup" aria-label="Show" onKeyDown={radioKeys}>{views.map(([k, l]) =>
        <button key={k} type="button" role="radio" aria-checked={view === k} tabIndex={tab(view === k)} onClick={() => setFilter({ view: k })}>{l}<span className="n">{counts.get(k)}</span></button>)}</div>
      <div className="seg sm" role="radiogroup" aria-label="Date range" onKeyDown={radioKeys}>
        {([['week', 'This week'], ['all', 'All time']] as const).map(([k, l]) => <button key={k} type="button" role="radio" aria-checked={range === k} tabIndex={tab(range === k)} onClick={() => setFilter({ range: k })}>{l}</button>)}</div>
      {isAdmin && view === 'feedback' ? <div className="seg sm" role="radiogroup" aria-label="Whose feedback" onKeyDown={radioKeys}>
        {([['mine', 'Yours'], ['all', 'Everyone’s']] as const).map(([k, l]) => <button key={k} type="button" role="radio" aria-checked={scope === k} tabIndex={tab(scope === k)} onClick={() => setFilter({ scope: k })}>{l}</button>)}</div> : null}
      <label className="search"><span className="sr">Search concepts or owners</span><SearchIcon /><input type="search" placeholder="Search" value={q} onChange={e => setFilter({ q: e.target.value })} /></label>
    </div>
    {view === 'feedback' ? <p className="hint library-view-hint">{scope === 'all' && isAdmin ? 'Open feedback across all owners.' : 'Open feedback on ads you own.'}</p> : null}
    {olderCount ? <button type="button" className="linkish library-view-hint" onClick={() => setFilter({ range: 'all' })}>{olderCount} older {olderCount === 1 ? 'item' : 'items'} {view === 'review' ? (olderCount === 1 ? 'needs review' : 'need review') : (olderCount === 1 ? 'has open feedback' : 'have open feedback')}</button> : null}
    {packages.err ? <div className="banner err" role="alert">Concept folders are unavailable. Approved assets cannot be used until folder readiness can be checked.</div> : null}
    {memberships.err ? <div className="banner err" role="alert">Some folder membership could not be loaded. Unlinked files remain visible below.</div> : null}
    {ready && !packages.err ? <AssetFolders packages={[...shownPackages, ...removedPackages]} renditions={renditions.rows || []} memberships={memberships.rows || []} assets={assets.rows} versions={versions.rows} reviews={reviews.rows}
      member={member} view={view} pendingFor={pendingFor} reviewFolders={reviewFolders} returnPath={returnPath}
      onSaved={async () => { await Promise.all([packages.reload(), renditions.reload(), memberships.reload(), reviews.reload()]); }} /> : null}
    {!ready ? <div className="empty"><span className="muted">Loading</span></div> : view === 'approved' ? null
      : !live.length && !folders.length ? <div className="empty"><h2>No ads yet</h2><span className="muted">Polished concepts land here when they are ready for team review.</span><Link className="btn primary" href="/create">Create an ad</Link></div>
      : !shown.length && !shownPackages.length ? <div className="empty"><span className="muted">{needle ? `Nothing matches “${q.trim()}”` : view === 'review' ? `No ads waiting for review${range === 'week' ? ' this week' : ''}` : view === 'feedback' ? `No open feedback${range === 'week' ? ' this week' : ''}` : range === 'week' ? 'No ads created this week' : 'No active ads'}</span></div>
      : shown.length ? <section aria-label="Individual submissions">{shownPackages.length ? <h2 className="standalone-heading">Individual submissions</h2> : null}<div className="grid">{shown.map(card)}</div></section> : null}
    {archivedItems.length ? <details className="disc" style={{ marginTop: 40 }}><summary>Rejected and archived<span className="muted">{archivedItems.length}</span></summary>
      <div className="inner"><div className="grid">{archivedItems.map(card)}</div></div></details> : null}
    {up ? <Upload onClose={() => setUp(false)} /> : null}
  </>;
}
