'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { sb } from '@/lib/supabase/browser';
import { can, FORMATS, frameLabel, useMembers, useSigned, type Asset, type Version, type Member, type Review } from '@/lib/data';
import { Player, Thumb } from '@/components/Media';
import { statusChip, renderChip } from '@/components/Chips';
import { campaignFormats as formats, feedbackPath, renditionLabels, type CampaignFormat, type LibraryView } from '@/lib/library-review';

export type CreativePackage = {
  id: string; name: string; kind: 'static' | 'motion'; owner_id: string;
  state: 'concept' | 'production' | 'approved'; ready: boolean; blockers: string[];
  archived_at?: string | null; archived_by?: string | null;
  concept_version_id?: string | null; concept_approved_at: string | null; approved_at: string | null; created_at: string; updated_at?: string;
};
export type PackageRendition = { package_id: string; format: string; version_id: string };
export type PackageAsset = { package_id: string; asset_id: string };
type ReviewSet = { folder: CreativePackage; files: { format: CampaignFormat; version: Version }[] };

export default function AssetFolders({ packages, renditions, memberships, assets, versions, reviews, member, view, pendingFor, reviewFolders, returnPath, onSaved }: {
  packages: CreativePackage[]; renditions: PackageRendition[]; memberships: PackageAsset[]; assets: Asset[]; versions: Version[]; reviews: Review[];
  member: Member | null; view: LibraryView; pendingFor: (assetId: string) => number;
  reviewFolders: ReadonlySet<string>; returnPath: string; onSaved: () => Promise<void>;
}) {
  const approvedOnly = view === 'approved';
  const [creating, setCreating] = useState(false), [name, setName] = useState(''), [kind, setKind] = useState<'static' | 'motion'>('static');
  const [submissionVersion, setSubmissionVersion] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<{ folderId: string; message: string } | null>(null);
  const [selected, setSelected] = useState<ReviewSet | null>(null);
  const [completed, setCompleted] = useState('');
  const deepLink = useRef(false);
  const who = useMembers();
  const assetById = new Map(assets.map(a => [a.id, a]));
  const versionById = new Map(versions.map(v => [v.id, v]));
  const getReviewSet = (folder: CreativePackage): ReviewSet | null => {
    if (!reviewFolders.has(folder.id)) return null;
    const files = formats.flatMap(format => {
      const rendition = renditions.find(r => r.package_id === folder.id && r.format === format);
      const version = versionById.get(rendition?.version_id || '');
      return version ? [{ format, version }] : [];
    });
    return files.length === formats.length ? { folder, files } : null;
  };
  useEffect(() => {
    if (deepLink.current) return;
    const id = new URLSearchParams(window.location.search).get('folder');
    const folder = packages.find(p => p.id === id);
    const review = folder && getReviewSet(folder);
    if (review) {
      deepLink.current = true;
      setSelected(review);
    }
  });
  const reviewByVersion = new Map(reviews.map(r => [r.version_id, r.status]));
  const latest = new Map<string, Version>();
  versions.forEach(v => { if (!latest.has(v.asset_id) || latest.get(v.asset_id)!.version < v.version) latest.set(v.asset_id, v); });
  const previewVersions = packages.map(p => versionById.get(p.concept_version_id || '')
    || (p.state !== 'concept' ? versionById.get(renditions.find(r => r.package_id === p.id)?.version_id || '') : undefined));
  const urls = useSigned(previewVersions.flatMap(v => v ? [v.poster_path, v.file_path] : []));
  const savedPreviews = versions.filter(v => {
    const a = assetById.get(v.asset_id);
    return a && !a.archived && !!v.file_path && v.render?.state === 'ready' && !(v.qa || []).some(q => q.status === 'fail')
      && (kind === 'static' ? a.kind === 'static' : a.kind !== 'static')
      && (member?.role === 'admin' || a.owner_id === member?.user_id);
  });
  const run = async (action: () => PromiseLike<{ error: { message: string } | null }>) => {
    setBusy(true); setError(null);
    try { const result = await action(); if (result.error) throw new Error(result.error.message); await onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save the asset folder.'); }
    finally { setBusy(false); }
  };
  const download = async (v: Version, p: CreativePackage, format: string) => {
    if (!v.file_path) return;
    const filename = `${p.name.replace(/[^\w -]/g, '').slice(0, 60)}_${format}.${v.file_path.split('.').pop()}`;
    const { data, error: problem } = await sb().storage.from('ad-assets').createSignedUrl(v.file_path, 600, { download: filename });
    if (problem || !data?.signedUrl) { setError(problem?.message || 'Could not download this asset.'); return; }
    const el = document.createElement('a'); el.href = data.signedUrl; el.rel = 'noopener'; document.body.appendChild(el); el.click(); el.remove();
  };
  const changeArchive = (p: CreativePackage, archived: boolean) => run(async () => {
    const response = await fetch(`/api/creative-packages/${p.id}/archive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived }) });
    const result = await response.json();
    return { error: response.ok ? null : { message: result.message || result.error?.message || result.error || 'Could not update the folder.' } };
  });
  const removed = packages.filter(p => p.archived_at);
  const activePackages = packages.filter(p => !p.archived_at);
  const foldersWithFiles = new Set([...memberships.map(m => m.package_id), ...renditions.map(r => r.package_id)]);
  const disconnected = activePackages.filter(p => !p.concept_version_id && !foldersWithFiles.has(p.id));
  const submitted = activePackages.filter(p => p.concept_version_id || foldersWithFiles.has(p.id));
  const renderFolder = (p: CreativePackage) => {
    const slotFormats = { square: FORMATS.square, feed45: FORMATS.feed45, vertical: FORMATS.vertical, reels: FORMATS.vertical };
      const owns = member?.role === 'admin' || member?.user_id === p.owner_id;
      const editable = !p.approved_at && p.state === 'production' && owns;
      const mayInspect = owns || can(member, 'approver');
      const attached = renditions.filter(r => r.package_id === p.id);
    const reviewSet = getReviewSet(p);
      const preview = p.concept_version_id ? versionById.get(p.concept_version_id) : p.state !== 'concept' ? versionById.get(attached[0]?.version_id) : undefined;
      const previewAsset = preview ? assetById.get(preview.asset_id) : undefined;
      const previewReady = !!preview?.file_path && !!previewAsset && !previewAsset.archived && preview.render?.state === 'ready' && !(preview.qa || []).some(q => q.status === 'fail');
      const memberIds = new Set(memberships.filter(m => m.package_id === p.id).map(m => m.asset_id));
      attached.forEach(r => { const v = versionById.get(r.version_id); if (v) memberIds.add(v.asset_id); });
      if (preview) memberIds.add(preview.asset_id);
      const memberAssets = assets.filter(a => memberIds.has(a.id) && !a.archived && latest.has(a.id));
      const feedbackCount = memberAssets.reduce((n, a) => n + pendingFor(a.id), 0);
      const shownVersionIds = new Set([preview?.id, ...attached.map(r => r.version_id)]);
    const otherFiles = memberAssets.filter(a => view === 'feedback' ? pendingFor(a.id) > 0 : !shownVersionIds.has(latest.get(a.id)!.id));
      const unlinkedAssets = assets.filter(a => !a.archived && latest.has(a.id) && !memberIds.has(a.id)
        && (p.kind === 'static' ? a.kind === 'static' : a.kind !== 'static')
        && (member?.role === 'admin' || a.owner_id === member?.user_id)
        && !memberships.some(m => m.asset_id === a.id && m.package_id !== p.id));
      const options = versions.filter(v => {
        const a = assetById.get(v.asset_id);
        return a && !a.archived && !!v.file_path && v.render?.state === 'ready' && !(v.qa || []).some(q => q.status === 'fail')
          && (p.kind === 'static' ? a.kind === 'static' : a.kind !== 'static')
          && (member?.role === 'admin' || a.owner_id === member?.user_id);
      });
    const assetHref = (a: Asset, v: Version) => `/a/${a.id}?v=${v.id}&library=${encodeURIComponent(returnPath)}`;
    const previewHref = preview && previewAsset ? assetHref(previewAsset, preview) : '';
      const titleId = `concept-${p.id}`;
    const state = p.ready ? 'Approved asset folder' : p.state === 'concept' ? 'Concept review' : reviewSet ? 'Needs review' : p.state === 'approved' ? 'Folder needs attention' : 'In production';
      const productionRequest = preview && previewAsset ? `${p.name} — campaign assets\n\nKeep the exact ad name “${p.name}” in this chat’s title. Use /yoke-ad-builder-v2 to prepare the remaining native campaign assets for Library folder ${p.id}. Read the folder and approved concept asset ${previewAsset.id}, exact version ${preview.id}. Preserve the approved concept and copy. Reuse the exact existing renditions and make only the missing square, 4:5 feed, Stories 9:16 and Reels-safe 9:16 files in Claude. Show the complete set and ask “Ready to upload to the ad library?” before uploading or saving any new files. Bind the saved exact versions to this same folder and request review of the finished set. Do not publish a campaign.` : '';
      const productionUrl = `claude://cowork/new?q=${encodeURIComponent(productionRequest)}`;
      if (p.archived_at) return <article className="card concept-card" key={p.id} aria-labelledby={titleId}>
        <div className="meta"><h3 className="t" id={titleId}>{p.name}</h3><div className="sub">{who(p.owner_id)} · Removed folder</div></div>
        {preview && previewAsset ? <Link href={`/a/${previewAsset.id}?v=${preview.id}`}>View saved concept</Link> : null}
        {owns ? <button type="button" className="btn small" disabled={busy} onClick={() => void changeArchive(p, false)}>Restore folder</button> : null}
      </article>;
      return <article className="card concept-card" key={p.id} aria-labelledby={titleId}>
      {preview && previewAsset ? <Link className="cardlink" href={previewHref} aria-label={`View ${p.name}, concept preview`}>
          <div className="frame"><span className="badge"><span className={`chip ${p.ready ? 'ok' : p.state === 'concept' ? 'warn' : ''}`}>{state}</span></span>
            {feedbackCount ? <span className="count" aria-label={`${feedbackCount} feedback to decide`}>{feedbackCount}</span> : null}
            <div className={`thumb ${previewAsset.format}`}><Thumb v={preview} urls={urls} /></div>
          </div>
        </Link> : <div className="frame concept-empty"><span className="chip warn">Choose a concept preview</span><p>Attach the submitted concept so the team can review the idea.</p></div>}
      <div className="meta"><h3 className="t" id={titleId} tabIndex={-1}>{p.name}</h3><div className="sub">{who(p.owner_id)} · {p.kind === 'static' ? 'Images' : 'Video'}</div></div>
        {p.state === 'concept' ? <>
        {preview && previewAsset ? <div className="row"><Link className="btn small" href={previewHref}>Review concept</Link>
            {can(member, 'approver') ? <button type="button" className="btn small primary" disabled={busy || !previewReady} onClick={() => void run(() => sb().rpc('approve_creative_concept', { p_id: p.id }))}>Approve concept</button> : null}</div> : null}
          {owns ? <details className="folder-details folder-manage"><summary>Manage folder</summary><label><span className="sr">{p.name}, concept preview</span>
            <select disabled={busy} value={p.concept_version_id || ''} onChange={e => { if (e.target.value) void run(() => sb().rpc('set_creative_concept', { p_id: p.id, p_version: e.target.value })); }}>
              <option value="">Choose a saved submission</option>{options.map(v => <option key={v.id} value={v.id}>{assetById.get(v.asset_id)?.concept_name} · v{v.version} · {frameLabel(v, assetById.get(v.asset_id)!.format)}</option>)}
            </select></label><button type="button" className="btn small quiet-danger" disabled={busy} onClick={() => void changeArchive(p, true)}>Remove folder from view</button></details> : null}
        </> : <div className="folder-production-summary">
        <div className="folder-progress"><strong>{attached.length}/{formats.length} assets attached</strong><span className="muted small">{p.ready ? attached.length === formats.length ? 'Ready for campaigns' : 'Legacy approval · Reels rendition missing' : reviewSet ? 'Ready for review' : attached.length < formats.length ? 'Prepare remaining sizes' : 'Check attached files'}</span></div>
          {!p.ready && attached.length < formats.length && productionRequest ? <><a className="btn small primary" href={productionUrl}>Prepare assets in Claude</a><span className="hint">Send the prepared request in Claude to begin.</span></> : null}
        {reviewSet && view !== 'feedback' ? <button type="button" className="btn primary" onClick={() => setSelected(reviewSet)}>Review 4 assets</button> : null}
        {!(reviewSet && view === 'review') ? <details className="folder-details"><summary>{p.ready ? 'Open asset folder' : 'Attached files'}</summary>
            <div className="folder-renditions">{formats.map(format => {
              const r = attached.find(r => r.format === format);
              const v = r ? versionById.get(r.version_id) : undefined, a = v ? assetById.get(v.asset_id) : undefined;
              return <div key={format} className="folder-rendition">
              <strong>{renditionLabels[format]}</strong>
              {v && a ? <div className="row"><Link href={assetHref(a, v)}>View v{v.version}</Link>{renderChip(v) || statusChip(reviewByVersion.get(v.id) || 'pending')}</div> : <span className="muted">To create</span>}
              {v && p.ready ? <button type="button" className="btn small" onClick={() => void download(v, p, format)}>Download {renditionLabels[format]}</button> : null}
              </div>;
            })}</div>
        </details> : null}
          {p.approved_at && !p.ready ? <p className="hint">An attached asset needs review. Open the folder to check its exact files.</p> : null}
          {view === 'all' && (owns || editable || p.blockers.length || (mayInspect && attached.length > 0)) ? <details className="folder-manage"><summary>Manage folder</summary>
            {mayInspect && attached.length > 0 ? <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => {
              setInspection(null);
              const response = await fetch(`/api/creative-packages/${p.id}/inspect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
              const result = await response.json();
              if (!response.ok) return { error: { message: result.message || result.error?.message || result.error || 'Could not verify the saved files.' } };
              setInspection({ folderId: p.id, message: 'Saved files verified. Folder approval is unchanged.' });
              return { error: null };
            })}>Check saved files</button> : null}
            {inspection?.folderId === p.id ? <p className="hint" role="status">{inspection.message}</p> : null}
            {editable ? formats.map(format => {
              const r = attached.find(r => r.format === format);
            return <label key={format}>{renditionLabels[format]} export<select disabled={busy} value={r?.version_id || ''} onChange={e => { if (e.target.value) void run(() => sb().rpc('set_creative_rendition', { p_id: p.id, p_format: format, p_version: e.target.value })); }}>
                <option value="">Choose export</option>{options.filter(v => v.width === slotFormats[format].w && v.height === slotFormats[format].h).map(v => <option key={v.id} value={v.id}>{assetById.get(v.asset_id)?.concept_name} · v{v.version}</option>)}
              </select></label>;
            }) : null}
            {p.blockers.length ? <p className="hint">{p.blockers.join(' · ')}</p> : null}
            {owns ? <button type="button" className="btn small quiet-danger" disabled={busy} onClick={() => void changeArchive(p, true)}>Remove folder from view</button> : null}
            {owns && !p.approved_at && unlinkedAssets.length ? <label>Add an existing submission<select disabled={busy} value="" onChange={e => { if (e.target.value) void run(() => sb().rpc('link_creative_package_asset', { p_id: p.id, p_asset: e.target.value })); }}>
              <option value="">Choose existing asset</option>{unlinkedAssets.map(a => <option key={a.id} value={a.id}>{a.concept_name} · {frameLabel(latest.get(a.id), a.format)}</option>)}
            </select></label> : null}
          </details> : null}
        </div>}
        {otherFiles.length && view !== 'review' && !approvedOnly ? <details className="folder-details" open={view === 'feedback'}><summary>{view === 'feedback' ? 'Files with open feedback' : 'Additional files'}<span className="muted">{otherFiles.length}</span></summary>
          <div className="folder-files">{otherFiles.map(a => {
            const v = latest.get(a.id)!; const n = pendingFor(a.id);
            return <div key={a.id} className="folder-file"><Link href={view === 'feedback' ? feedbackPath(a.id, returnPath) : assetHref(a, v)}>{view === 'feedback' ? `Open feedback · ${frameLabel(v, a.format)}` : `${frameLabel(v, a.format)} · v${v.version}`}</Link>
              {n ? <span className="chip warn">{n} feedback</span> : renderChip(v) || statusChip(reviewByVersion.get(v.id) || 'pending')}</div>;
          })}</div>
        </details> : null}
        {p.state === 'concept' && owns && !p.approved_at && unlinkedAssets.length ? <details className="folder-details"><summary>Organize existing submissions</summary>
          <label><span className="sr">{p.name}, add an existing asset</span><select disabled={busy} value="" onChange={e => { if (e.target.value) void run(() => sb().rpc('link_creative_package_asset', { p_id: p.id, p_asset: e.target.value })); }}>
            <option value="">Add an existing submission to this folder</option>{unlinkedAssets.map(a => <option key={a.id} value={a.id}>{a.concept_name} · {frameLabel(latest.get(a.id), a.format)}</option>)}
          </select></label>
        </details> : null}
      </article>;
  };
  return <section aria-label={approvedOnly ? 'Approved asset folders' : 'Concept folders'} className="concept-library">
    {view === 'all' || view === 'review' ? <div className="folder-heading"><h2>{view === 'all' ? 'Concept folders' : 'Folders to review'}</h2>
      {can(member, 'creator') ? <button type="button" className="btn small" onClick={() => setCreating(!creating)} aria-expanded={creating}>Submit concept</button> : null}</div> : null}
    {error ? <div className="banner err" role="alert">{error}</div> : null}
    {completed ? <p className="hint" role="status">{completed}</p> : null}
    {creating && (view === 'all' || view === 'review') ? <form className="panel folder-create" onSubmit={e => { e.preventDefault(); void run(async () => {
      const response = await fetch('/api/creative-packages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, kind, versionId: submissionVersion }) });
      const result = await response.json();
      if (!response.ok) return { error: { message: result.message || result.error?.message || 'Could not submit this concept.' } };
      setName(''); setSubmissionVersion(''); setCreating(false); return { error: null };
    }); }}>
      <label>Concept name<input value={name} onChange={e => setName(e.target.value)} maxLength={160} required /></label>
      <label>Media type<select value={kind} onChange={e => { setKind(e.target.value as typeof kind); setSubmissionVersion(''); }}><option value="static">Static images</option><option value="motion">Video</option></select></label>
      <label>Polished concept preview<select value={submissionVersion} onChange={e => { setSubmissionVersion(e.target.value); if (!name.trim()) setName(assetById.get(versionById.get(e.target.value)?.asset_id || '')?.concept_name || ''); }} required>
        <option value="">Choose a saved submission</option>{savedPreviews.map(v => <option key={v.id} value={v.id}>{assetById.get(v.asset_id)?.concept_name} · v{v.version}</option>)}
      </select></label>
      <button type="submit" className="btn primary" disabled={busy || !name.trim() || !submissionVersion}>Submit for review</button>
    </form> : null}
    {!packages.length && approvedOnly ? <div className="empty"><span className="muted">No approved folders in this view.</span></div> : null}
    {submitted.length ? <div className="grid concept-grid">{submitted.map(renderFolder)}</div> : null}
    {disconnected.length ? <details className="disc folder-reconnect"><summary>Existing folders to reconnect <span className="muted">({disconnected.length})</span></summary>
      <div className="inner"><p className="hint">These folders have no preview or files attached.</p><div className="grid concept-grid">{disconnected.map(renderFolder)}</div></div>
    </details> : null}
    {removed.length && !approvedOnly ? <details className="disc folder-removed"><summary>Removed folders <span className="muted">({removed.length})</span></summary><div className="inner"><div className="grid concept-grid">{removed.map(renderFolder)}</div></div></details> : null}
    {selected ? <FolderReview key={selected.folder.id} review={selected} mayApprove={can(member, 'approver')} completed={completed}
      onDismiss={() => setSelected(null)} onRefresh={onSaved} onApproved={() => {
        const following = packages.slice(packages.findIndex(p => p.id === selected.folder.id) + 1);
        const next = view === 'review' ? following.map(getReviewSet).find(set => set !== null) || null : null;
        setCompleted(`${selected.folder.name} moved to Approved.`);
        setSelected(next);
        void onSaved();
      }} /> : null}
  </section>;
}

function FolderReview({ review, mayApprove, completed, onDismiss, onRefresh, onApproved }: {
  review: ReviewSet; mayApprove: boolean; completed: string; onDismiss: () => void;
  onRefresh: () => Promise<void>; onApproved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const urls = useSigned(review.files.flatMap(({ version }) => [version.file_path, version.poster_path]));
  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    title.current?.focus();
  }, []);
  const approve = async () => {
    setSaving(true);
    setError('');
    try {
      const versions = Object.fromEntries(review.files.map(({ format, version }) => [format, version.id]));
      const response = await fetch(`/api/creative-packages/${review.folder.id}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ versions }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.message || 'Could not approve this folder. Try again.');
      }
      onApproved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not approve this folder. Try again.');
      setSaving(false);
      void onRefresh();
    }
  };
  return <dialog ref={dialog} className="folder-review-dialog" aria-labelledby="folder-review-title"
    onCancel={event => { event.preventDefault(); if (!saving) onDismiss(); }}>
    <header>
      <div>{completed ? <p className="hint" role="status">{completed}</p> : null}
        <h2 ref={title} tabIndex={-1} id="folder-review-title">{review.folder.name}</h2></div>
      <button type="button" className="btn ghost" disabled={saving} onClick={onDismiss}>Close</button>
    </header>
    <div className="folder-review-files">
      {review.files.map(({ format, version }) => <figure key={format}>
        <figcaption><strong>{renditionLabels[format]}</strong><span className="muted small">v{version.version}</span></figcaption>
        <div className="folder-review-media"><Player v={version} urls={urls} videoId={`folder-video-${format}`} /></div>
      </figure>)}
    </div>
    <footer>
      {error ? <div className="banner err" role="alert">{error}</div> : null}
      {mayApprove ? <button type="button" className="btn primary" disabled={saving} onClick={() => void approve()}>
        {saving ? 'Checking and approving…' : 'Approve all 4 assets'}
      </button> : null}
    </footer>
  </dialog>;
}
