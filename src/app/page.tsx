'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { reviewPath, startReviewQueue } from '@/lib/review-queue';
import { sb } from '@/lib/supabase/browser';
import { useRows, useSigned, useMembers, can, useInbox, frameLabel, type Asset, type Version, type Review } from '@/lib/data';
import { Thumb } from '@/components/Media';
import { useApp } from '@/components/Shell';
import Upload from '@/components/Upload';
import { statusChip, renderChip } from '@/components/Chips';
import { radioKeys, tab } from '@/lib/radio';
import AssetFolders, { type CreativePackage, type PackageRendition, type PackageAsset } from '@/components/AssetFolders';

type Item = { a: Asset; v: Version; status: 'approved' | 'changes' | 'pending' };
type View = 'all' | 'review' | 'feedback' | 'approved';

const SearchIcon = () => <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="7" cy="7" r="5" /><path d="M11 11l3.5 3.5" strokeLinecap="round" /></svg>;

export default function Library() {
  const { member } = useApp(); const who = useMembers();
  const assets = useRows<Asset>('assets', { order: 'updated_at' });
  const versions = useRows<Version>('versions', { order: 'created_at' });
  const reviews = useRows<Review>('reviews');
  const packages = useRows<CreativePackage>('creative_package_readiness', { order: 'created_at' });
  const renditions = useRows<PackageRendition>('creative_package_renditions');
  const memberships = useRows<PackageAsset>('creative_package_assets');
  const [view, setView] = useState<View>('all'); const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const [q, setQ] = useState(''); const [up, setUp] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') === 'review') setView('review');
    setQ(params.get('q') || '');
  }, []);
  const isAdmin = member?.role === 'admin';
  // Feedback is personal by default: ads you own. Admins can deliberately widen it to every owner.
  const mine = useInbox('mine'); const everyone = useInbox('all', isAdmin);
  const inbox = scope === 'all' && isAdmin ? everyone : mine;
  const pendingFor = (id: string) => inbox.rows.find(r => r.asset_id === id)?.pending || 0;
  const latest: Record<string, Version> = {}; versions.rows.forEach(v => { if (!latest[v.asset_id] || latest[v.asset_id].version < v.version) latest[v.asset_id] = v; });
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
  for (const m of memberships.rows || []) if (folderIds.has(m.package_id)) folderForAsset.set(m.asset_id, m.package_id);
  for (const r of renditions.rows || []) {
    const v = versions.rows.find(v => v.id === r.version_id);
    if (v && folderIds.has(r.package_id)) folderForAsset.set(v.asset_id, r.package_id);
  }
  for (const p of folders) {
    const v = versions.rows.find(v => v.id === p.concept_version_id);
    if (v) folderForAsset.set(v.asset_id, p.id);
  }
  const membersOf = (p: CreativePackage) => live.filter(x => folderForAsset.get(x.a.id) === p.id);
  const standalone = live.filter(x => !folderForAsset.has(x.a.id));
  const inView = (x: Item, k: View) => k === 'all' || (k === 'review' ? x.status === 'pending' : k === 'feedback' ? pendingFor(x.a.id) > 0 : x.status === 'approved');
  const folderInView = (p: CreativePackage, k: View) => k === 'all' || (k === 'approved' ? p.ready : k === 'review'
    ? p.state === 'concept' || (p.state === 'production' && (membersOf(p).some(x => x.status === 'pending') || !p.blockers.length))
    : membersOf(p).some(x => pendingFor(x.a.id) > 0));
  const counts = { all: standalone.length + folders.length,
    review: standalone.filter(x => inView(x, 'review')).length + folders.filter(p => folderInView(p, 'review')).length,
    feedback: standalone.filter(x => inView(x, 'feedback')).length + folders.filter(p => folderInView(p, 'feedback')).length,
    approved: folders.filter(p => p.ready).length };
  const needle = q.trim().toLowerCase();
  const matches = (x: Item) => !needle || x.a.concept_name.toLowerCase().includes(needle) || ownerOf(x).toLowerCase().includes(needle);
  const shown = standalone.filter(x => inView(x, view) && matches(x));
  const shownPackages = folders.filter(p => folderInView(p, view)
    && (!needle || p.name.toLowerCase().includes(needle) || who(p.owner_id).toLowerCase().includes(needle) || membersOf(p).some(matches)));
  const removedPackages = view === 'approved' ? [] : allFolders.filter(p => p.archived_at && (!needle || p.name.toLowerCase().includes(needle) || who(p.owner_id).toLowerCase().includes(needle)));
  const reviewItems = live.filter(x => x.status === 'pending' && (shown.some(s => s.a.id === x.a.id)
    || shownPackages.some(p => p.state !== 'concept' && folderForAsset.get(x.a.id) === p.id)));
  const rememberReview = () => {
    try { startReviewQueue(reviewItems.map(x => ({ assetId: x.a.id, versionId: x.v.id })), q); }
    catch { /* Review remains available when session storage is unavailable. */ }
  };
  const urls = useSigned([...shown, ...arch].flatMap(x => [x.v.poster_path || (x.v.content_type?.startsWith('image/') ? x.v.file_path : null)]));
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
      <Link className="cardlink" href={view === 'review' && !a.archived ? reviewPath({assetId:a.id,versionId:v.id}) : `/a/${a.id}`} onClick={() => {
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
  const err = assets.err || versions.err;
  const VIEWS: [View, string][] = [['all', 'All'], ['review', 'Needs review'], ['feedback', 'Feedback for you'], ['approved', 'Approved']];
  return <>
    <div className="head"><h1>Library</h1>
      {can(member, 'creator') ? <button className="btn ghost" onClick={() => setUp(true)}>Upload</button> : null}</div>
    {err ? <div className="banner err" style={{ marginBottom: 16 }}>Couldn&apos;t load the Library · {err}</div> : null}
    <div className="tools">
      <div className="seg" role="radiogroup" aria-label="Show" onKeyDown={radioKeys}>{VIEWS.map(([k, l]) =>
        <button key={k} type="button" role="radio" aria-checked={view === k} tabIndex={tab(view === k)} onClick={() => setView(k)}>{l}<span className="n">{counts[k]}</span></button>)}</div>
      {isAdmin && view === 'feedback' ? <div className="seg sm" role="radiogroup" aria-label="Whose feedback" onKeyDown={radioKeys}>
        {([['mine', 'Yours'], ['all', 'Everyone’s']] as const).map(([k, l]) => <button key={k} type="button" role="radio" aria-checked={scope === k} tabIndex={tab(scope === k)} onClick={() => setScope(k)}>{l}</button>)}</div> : null}
      <label className="search"><span className="sr">Search concepts or owners</span><SearchIcon /><input type="search" placeholder="Search" value={q} onChange={e => setQ(e.target.value)} /></label>
    </div>
    {view === 'feedback' ? <p className="hint" style={{ marginTop: -12, marginBottom: 20 }}>{scope === 'all' && isAdmin ? 'Every owner’s feedback waiting for a decision. Deciding keeps them as owner.' : 'Ads you own with feedback waiting for your approve or reject.'}</p> : null}
    {packages.err ? <div className="banner err" role="alert">Concept folders are unavailable. Approved assets cannot be used until folder readiness can be checked.</div> : null}
    {memberships.err ? <div className="banner err" role="alert">Some folder membership could not be loaded. Unlinked files remain visible below.</div> : null}
    {!packages.err ? <AssetFolders packages={[...shownPackages, ...removedPackages]} renditions={renditions.rows || []} memberships={memberships.rows || []} assets={assets.rows} versions={versions.rows} reviews={reviews.rows}
      member={member} approvedOnly={view === 'approved'} view={view} pendingFor={pendingFor} onReview={rememberReview}
      onSaved={async () => { await Promise.all([packages.reload(), renditions.reload(), memberships.reload()]); }} /> : null}
    {view === 'approved' ? null : !assets.ready ? <div className="empty"><span className="muted">Loading</span></div>
      : !live.length && !folders.length ? <div className="empty"><h2>No ads yet</h2><span className="muted">Polished concepts land here when they are ready for team review.</span><Link className="btn primary" href="/create">Create an ad</Link></div>
      : !shown.length && !shownPackages.length ? <div className="empty"><span className="muted">{needle ? `Nothing matches “${q.trim()}”` : view === 'review' ? 'Nothing waiting for review' : view === 'feedback' ? 'No feedback waiting on you' : 'Nothing here'}</span></div>
      : shown.length ? <section aria-label="Individual submissions">{shownPackages.length ? <h2 className="standalone-heading">Individual submissions</h2> : null}<div className="grid">{shown.map(card)}</div></section> : null}
    {view !== 'approved' && arch.length ? <details className="disc" style={{ marginTop: 40 }}><summary>Rejected and archived<span className="muted">{arch.length}</span></summary>
      <div className="inner"><div className="grid">{arch.map(card)}</div></div></details> : null}
    {up ? <Upload onClose={() => setUp(false)} /> : null}
  </>;
}
