'use client';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { sb } from '@/lib/supabase/browser';
import { useRows, useSigned, useMembers, can, canManage, fmtDate, fmtSec, fmtBytes, isVideo, frameLabel, KIND_LABEL, type Asset, type Version, type Review, type Comment } from '@/lib/data';
import { Player, Thumb } from '@/components/Media';
import { statusChip, renderChip } from '@/components/Chips';
import { useApp } from '@/components/Shell';
import Share from '@/components/Share';
import { approvalBlock, assetVersionPath } from '@/lib/creative-loop';
import { readReviewQueue, nextReviewPath, reviewLibraryPath } from '@/lib/review-queue';
import { libraryReturnPath } from '@/lib/library-review';
import { useRecorder, saveVoiceComment, RecordControl } from '@/components/VoiceNote';
import ProcessFeedback, { activeProcessing, type Processing } from '@/components/Process';
import FeedbackThread, { PreviousRuns } from '@/components/FeedbackThread';
import { useHiggsfieldPoll } from '@/components/Higgsfield';

export default function AssetPage() {
  const { id } = useParams<{ id: string }>();
  return <Suspense fallback={<div className="empty">Loading</div>}><AssetDetail key={id} id={id} /></Suspense>;
}

function AssetDetail({ id }: { id: string }) {
  const router = useRouter(); const params = useSearchParams();
  const { member, toast } = useApp(); const who = useMembers();
  const assets = useRows<Asset>('assets', { filter: ['id', id] });
  const versions = useRows<Version>('versions', { filter: ['asset_id', id], order: 'version', asc: true });
  const reviews = useRows<Review>('reviews');
  const folderMemberships = useRows<{ package_id: string; asset_id: string }>('creative_package_assets', { filter: ['asset_id', id] });
  const folderStates = useRows<{ id: string; name: string; state: string }>('creative_package_readiness');
  const comments = useRows<Comment>('comments', { filter: ['asset_id', id], order: 'created_at', asc: true });
  const shares = useRows<any>('shares', { filter: ['asset_id', id], order: 'at' });
  const [sel, setSel] = useState<string | null>(null); const [share, setShare] = useState(false);
  const [folderPrompt, setFolderPrompt] = useState<{ asset: Asset; version: Version } | null>(null);
  const [approvedHere, setApprovedHere] = useState<string[]>([]);
  const [cmt, setCmt] = useState(''); const [atHead, setAtHead] = useState(false);
  const a = assets.rows[0]; const vs = versions.rows; const latest = vs[vs.length - 1];
  const requested = params.get('v'); const selectedId = requested ?? sel;
  const renditionFolders = useRows<{ package_id: string }>('creative_package_renditions', { filter: ['version_id', selectedId || ''] });
  useEffect(() => { setCmt(''); setAtHead(false); setShare(false); }, [selectedId]);
  // Freeze the initial selection. Realtime updates must never change the version being reviewed.
  useEffect(() => { if (versions.ready && latest && !sel) setSel(latest.id); }, [versions.ready, latest?.id, sel]);
  const v = vs.find(x => x.id === selectedId);
  const urls = useSigned(v ? [v.file_path, v.poster_path] : []);
  const audioUrls = useSigned(comments.rows.map(c => c.audio_path));
  const jobs = useRows<any>('revision_jobs', { filter: ['asset_id', id], order: 'created_at' });
  const procs = useRows<Processing>('processing', { filter: ['asset_id', id], order: 'created_at', asc: true });
  const hfJobs = useRows<any>('higgsfield_jobs', { filter: ['asset_id', id], order: 'created_at' });
  const hfLive = hfJobs.rows.find((j: any) => j.status === 'submitted');
  useHiggsfieldPoll(hfLive?.id || null, () => { hfJobs.reload(); versions.reload(); procs.reload(); comments.reload(); });
  const playhead = () => { const pv = document.getElementById('pv') as HTMLVideoElement | null; return pv ? Math.round(pv.currentTime * 10) / 10 : null; };
  // Voice is the primary way to review: the live transcript fills the note box, the audio is kept with it.
  const cmtBase = useRef('');
  const cmtRec = useRecorder({ playheadSec: playhead, toast, onText: t => setCmt((cmtBase.current ? cmtBase.current + ' ' : '') + t) });
  const [busy, setBusy] = useState(false);
  const queueMode = params.get('review') === '1';
  const [advanceFailed, setAdvanceFailed] = useState(false);
  const [queueReturnPath, setQueueReturnPath] = useState(reviewLibraryPath());
  const returnPath = libraryReturnPath(params.get('library'));
  useEffect(() => {
    if (comments.ready && v && window.location.hash === '#fpH') document.getElementById('fpH')?.focus();
  }, [comments.ready, v?.id]);
  useEffect(() => { if (queueMode) setQueueReturnPath(readReviewQueue()?.returnPath || reviewLibraryPath()); }, [id, queueMode]);
  useEffect(() => { setAdvanceFailed(false); }, [selectedId]);
  const selectVersion = (versionId: string) => {
    setCmt(''); setAtHead(false); setShare(false);
    router.replace(assetVersionPath(id, versionId) + (queueMode ? '&review=1' : params.has('library') ? '&library=' + encodeURIComponent(returnPath) : ''), { scroll: false });
  };
  if (!assets.ready || !versions.ready || (latest && selectedId === null)) return <div className="empty"><span className="muted">Loading</span></div>;
  if (!a || !v) return <div className="empty"><h2>{requested !== null ? 'Version not found' : 'Not found'}</h2><Link className="btn" href="/">Back to Library</Link></div>;
  const rev = reviews.rows.find(r => r.version_id === v.id); const isLatest = v.id === latest?.id;
  const approved = rev?.status === 'approved' || approvedHere.includes(v.id);
  const existingFolder = (folderStates.rows || []).find(p => p.state !== 'concept' && (folderMemberships.rows || []).some(m => m.package_id === p.id));
  const existingFolderUrl = existingFolder ? `/?q=${encodeURIComponent(existingFolder.name)}#concept-${encodeURIComponent(existingFolder.id)}` : null;
  const productionFolder = (folderStates.rows || []).find(p => p.state === 'production' && renditionFolders.rows?.some(r => r.package_id === p.id));
  const productionFolderUrl = productionFolder ? `/?view=all&date=all&folder=${encodeURIComponent(productionFolder.id)}#concept-${encodeURIComponent(productionFolder.id)}` : null;
  const blockedApproval = approvalBlock(v);
  const src = v.source || {};
  const manage = canManage(member, a); const ownerName = who(a.owner_id, a.legacy_creator);
  const canComment = can(member, 'creator') || can(member, 'approver');
  const proc = procs.rows[procs.rows.length - 1] || null;
  const active = activeProcessing(proc);
  const inFlight = new Set(active?.comment_ids || []);
  const activeNext = active ? (vs.find(x => x.id === active.reviewed_version_id)?.version || 0) + 1 : (latest?.version || 0) + 1;

  const advanceReview = async () => {
    try {
      const queue = readReviewQueue();
      const next = queue ? await nextReviewPath(queue, {assetId:id,versionId:v.id}, async refs => {
        const db = sb();
        const [assets, versions, reviews] = await Promise.all([
          db.from('assets').select('id,archived,latest_version').in('id', refs.map(r => r.assetId)),
          db.from('versions').select('id,asset_id,version').in('id', refs.map(r => r.versionId)),
          db.from('reviews').select('version_id').in('version_id', refs.map(r => r.versionId)),
        ]);
        for (const result of [assets, versions, reviews]) if (result.error) throw result.error;
        return {assets:assets.data || [],versions:versions.data || [],reviews:reviews.data || []};
      }) : reviewLibraryPath();
      router.replace(next);
    } catch {
      setAdvanceFailed(true);
      toast('Could not load the next review. Any saved decision is kept. Try Next ad again.');
    }
  };
  const review = async (status: 'approved') => {
    if (blockedApproval) { toast(blockedApproval); return; }
    setBusy(true);
    const { error } = await sb().from('reviews').upsert({ version_id: v.id, status, note: null }, { onConflict: 'version_id' });
    toast(error ? 'Not saved · ' + error.message : `v${v.version} approved`);
    if (!error) {
      setApprovedHere(current => current.includes(v.id) ? current : [...current, v.id]);
      if (existingFolder) { if (queueMode) await advanceReview(); }
      else setFolderPrompt({ asset: a, version: v });
      void reviews.reload();
    }
    setBusy(false);
  };
  // Reject: not worth fixing. The ad leaves the Library (archived, restorable) and queued revisions are cancelled.
  const reject = async () => {
    if (cmtRec.state === 'rec') cmtRec.stop();
    setBusy(true);
    const { error } = await sb().from('assets').update({ archived: true, archived_note: `Rejected by ${member?.display_name || 'a reviewer'}` }).eq('id', a.id);
    if (error) { setBusy(false); toast('Not saved · ' + error.message); return; }
    toast(`Rejected · ${a.concept_name} left the Library`);
    if (queueMode) await advanceReview(); else router.push('/');
    setBusy(false);
  };
  const restore = async () => { const { error } = await sb().from('assets').update({ archived: false }).eq('id', a.id); toast(error ? error.message : 'Restored to the Library'); assets.reload(); };
  // Legacy worker jobs (no run) show only while they still need attention; finished ones belong to history.
  const job = [...jobs.rows].reverse().find((j: any) => j.version_id === v.id && !j.processing_id && ['queued', 'working', 'needs_input', 'failed'].includes(j.state)) || null;
  const revert = async () => {
    if (!latest) return; setBusy(true);
    const { data, error } = await sb().rpc('revert_asset', { p_asset: a.id, p_from_version: v.id, p_expected_latest: latest.id });
    setBusy(false);
    if (error) { toast(/stale_parent/.test(error.message) ? 'A newer version was just saved. Reload and try again.' : 'Not reverted · ' + error.message); versions.reload(); return; }
    toast(`Reverted · v${(data as any).version} is a copy of v${v.version}`); versions.reload(); selectVersion((data as any).id);
  };
  const download = async () => {
    if (!v.file_path) return;
    const ext = v.file_path.split('.').pop();
    const { data } = await sb().storage.from('ad-assets').createSignedUrl(v.file_path, 600, { download: `${a.concept_name.replace(/[^\w -]/g, '').slice(0, 60)}-v${v.version}.${ext}` });
    if (data?.signedUrl) location.href = data.signedUrl;
  };
  const closeMenu = (e: React.MouseEvent) => { const d = (e.currentTarget as HTMLElement).closest('details'); if (d) d.open = false; };
  const hasMore = !!src.link || (manage && a.archived);
  const copyRows = [...(v.copy?.headlines || []).map((t: string) => ['Headline', t]), ...(v.copy?.primaryText || []).map((t: string) => ['Primary text', t])];

  return <>
    <div className="asset">
      <div className="stage">
        <div className="stagebar">
          {/* Only the version in view; other versions are opened from Previous runs and versions. */}
          <span className="muted small" id="viewing">Viewing v{v.version}{vs.length > 1 ? (isLatest ? ' · latest' : ` · older, latest is v${latest?.version}`) : ''}</span>
        </div>
        {!isLatest && latest ? <div className="banner" role="status"><span>You’re viewing v{v.version}. A newer version is available.</span>
          <span className="row"><button className="btn small" onClick={() => selectVersion(latest.id)}>View v{latest.version}</button>
            {manage ? <button className="btn small" disabled={busy} onClick={revert}>Revert to v{v.version}</button> : null}</span></div> : null}
        <div className="preview"><Player v={v} urls={urls} /></div>
      </div>

      <div className="side">
        <div className="titleblock">
          <Link href={queueMode ? queueReturnPath : returnPath} className="back">← {queueMode ? 'Needs review' : 'Library'}</Link>
          <h1>{a.concept_name.trim()}</h1>
          <div className="meta">{ownerName} · {KIND_LABEL[a.kind]} · {frameLabel(v, a.format)}{v.duration_sec ? ' · ' + fmtSec(v.duration_sec) : ''}</div>
          <div className="statusline">{renderChip(v) || statusChip(approved ? 'approved' : rev?.status || 'pending')}
            {a.archived ? <span className="chip plain">Archived</span> : null}
            <span className="muted small">{rev ? `${rev.status === 'approved' ? 'Approved' : 'Changes requested'} by ${who(rev.reviewer)} · ${fmtDate(rev.at)}` : `v${v.version} by ${who(v.created_by, v.legacy_creator)} · ${fmtDate(v.created_at)}`}</span></div>
        </div>

        {queueMode ? <div className="banner" role="status"><span>{advanceFailed ? 'Could not load the next ad. Try again.' : 'Approve or reject this ad, then continue to the next review.'}</span>
          <button className="btn small" disabled={busy} onClick={async () => { setBusy(true); await advanceReview(); setBusy(false); }}>{advanceFailed ? 'Next ad' : 'Skip for now'}</button></div> : null}

        {/* Row 1 decides: process feedback into the next version, approve or reject the ad. Row 2 moves it. */}
        <div className="actions" role="group" aria-label="Decide">
          {manage ? <ProcessFeedback a={a} vs={vs} comments={comments.rows} proc={proc} reload={() => { procs.reload(); comments.reload(); versions.reload(); }} toast={toast} me={member?.user_id} who={who} /> : null}
          {can(member, 'approver') ? productionFolderUrl
            ? <Link className="btn primary" href={productionFolderUrl}>Review campaign folder</Link>
            : <button className="btn" disabled={busy || !folderMemberships.ready || !folderStates.ready || !renditionFolders.ready || !!blockedApproval || approved} title={blockedApproval || 'Approve this exact version'} onClick={() => review('approved')}>{approved ? `v${v.version} approved` : `Approve v${v.version}`}</button> : null}
          {manage && !a.archived ? <button className="btn quiet-danger" disabled={busy} title="Moves it to Rejected and archived. You can restore it later." onClick={reject}>Reject ad</button> : null}
        </div>
        {approved && !productionFolderUrl && can(member, 'approver') && !a.archived ? existingFolderUrl ? <Link className="btn small folder-from-asset" href={existingFolderUrl}>View campaign folder</Link> : <button type="button" className="btn small folder-from-asset" onClick={() => setFolderPrompt({ asset: a, version: v })}>Create campaign folder</button> : null}
        <div className="actions" role="group" aria-label="Share and download">
          <button className="btn" onClick={() => setShare(true)}>Share</button>
          {v.file_path ? <button className="btn" onClick={download}>Download</button> : null}
          {hasMore ? <details className="dd"><summary className="btn ghost icon" aria-label="More actions" title="More actions">•••</summary>
            <div className="menu" role="menu">
              {src.link ? <a role="menuitem" className="mi" href={src.link} target="_blank" rel="noopener" onClick={closeMenu}>Open editable source</a> : null}
              {manage && a.archived ? <button role="menuitem" type="button" className="mi" onClick={e => { closeMenu(e); void restore(); }}>Restore to Library</button> : null}
            </div></details> : null}
        </div>

        {v.render?.note && v.file_path ? <div className="muted">{v.render.note}</div> : null}
        {job ? <JobStatus job={job} vs={vs} onOpen={selectVersion} /> : null}

        <section className="section" aria-labelledby="gfH">
          {canComment ? <form className="composer-box" aria-label="Add feedback" onSubmit={async e => { e.preventDefault(); const t = cmt.trim(); if (!t && !cmtRec.take) return;
              if (cmtRec.state === 'rec') { toast('Stop the recording first'); return; }
              try {
                if (cmtRec.take) await saveVoiceComment(a.id, v.id, cmtRec.take, t);
                else { const pv = document.getElementById('pv') as HTMLVideoElement | null;
                  const { error } = await sb().from('comments').insert({ asset_id: a.id, version_id: v.id, body: t, at_sec: isVideo(v) && atHead && pv ? Math.round(pv.currentTime * 10) / 10 : null }); if (error) throw error; }
                setCmt(''); cmtBase.current = ''; cmtRec.clear(); comments.reload();
                toast(manage ? 'Feedback added · include it below' : `Feedback sent to ${ownerName}`);
              } catch (err: any) { toast('Not saved · ' + (err?.message || err)); } }}>
            <div className="sechead"><h2 id="gfH"><label htmlFor="cmt">Give feedback</label></h2><span className="muted small">on v{v.version}{isLatest ? ' (latest)' : ` · older version, latest is v${latest?.version}`}</span></div>
            <textarea id="cmt" rows={3} placeholder="Talk or type what should change" value={cmt} onChange={e => setCmt(e.target.value)} />
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="row"><RecordControl r={{ ...cmtRec, start: () => { cmtBase.current = cmt.trim(); return cmtRec.start(); } }} label="Record" />
                {isVideo(v) ? <label className="row small"><input type="checkbox" checked={atHead} onChange={e => setAtHead(e.target.checked)} /> At playhead</label> : null}</span>
              <button className="btn primary" disabled={cmtRec.state === 'rec' || !(cmt.trim() || cmtRec.take)}>Add feedback</button></div>
          </form> : <p className="hint">View-only access. Ask Shane for Creator to leave feedback.</p>}
        </section>

        <FeedbackThread comments={comments.rows} vs={vs} manage={manage} inFlight={inFlight} nextVersion={activeNext} latestVersion={latest?.version || 0} who={who} audioUrls={audioUrls} toast={toast}
          reload={() => { comments.reload(); procs.reload(); }} />

        <PreviousRuns viewedVersionId={v.id} comments={comments.rows} runs={procs.rows as any} shares={shares.rows} onOpen={selectVersion} vs={vs} manage={manage} who={who} audioUrls={audioUrls} toast={toast} reload={() => { comments.reload(); procs.reload(); }} />

        <div>
          {copyRows.length || v.copy?.cta ? <details className="disc"><summary>Copy</summary><div className="inner">
            <div className="tbl"><table><tbody>
              {copyRows.map(([k, t]: string[], i: number) => <tr key={i}><th>{k}</th><td>{t}</td></tr>)}
              <tr><th>CTA</th><td>{v.copy?.cta || '--'}</td></tr><tr><th>Destination</th><td>{v.copy?.destination || 'Not set'}</td></tr></tbody></table></div></div></details> : null}
          {(v.qa || []).length ? <details className="disc"><summary>Checks<span className="muted">{v.qa.filter((q: any) => q.status !== 'pass').length ? `${v.qa.filter((q: any) => q.status !== 'pass').length} to look at` : 'All passed'}</span></summary><div className="inner">
            <div className="qa">{v.qa.map((q: any, i: number) => <div key={i}><span className={'chip ' + (q.status === 'pass' ? 'ok' : q.status === 'warn' ? 'warn' : 'err')}>{q.status === 'pass' ? 'Pass' : q.status === 'warn' ? 'Warn' : 'Fail'}</span><b>{q.check}</b><span className="muted">{q.note}</span></div>)}</div></div></details> : null}
          <details className="disc"><summary>File and source</summary><div className="inner">
            <dl className="kv"><dt>Version</dt><dd>v{v.version}{v.parent_version_id ? ' from v' + (vs.find(x => x.id === v.parent_version_id)?.version ?? '?') : ''}</dd>
              <dt>Made with</dt><dd>{src.tool || '--'}{src.model ? ' · ' + src.model : ''}</dd><dt>Prompt</dt><dd>{src.prompt || '--'}</dd>
              <dt>File</dt><dd>{v.width && v.height ? `${v.width}×${v.height} · ` : ''}{v.duration_sec ? fmtSec(v.duration_sec) + ' · ' : ''}{fmtBytes(v.size_bytes)} · {v.content_type || '--'}</dd>
              <dt>Source</dt><dd>{src.link ? <a href={src.link} target="_blank" rel="noopener">Open editable source</a> : 'Not attached'}</dd>
              <dt>SHA-256</dt><dd className="mono">{(v.sha256 || '').slice(0, 16)}…</dd><dt>ID</dt><dd className="mono">{v.id}</dd></dl></div></details>
        </div>
      </div>
    </div>
    {share ? <Share a={a} v={v} onClose={() => setShare(false)} /> : null}
    {folderPrompt ? <CampaignFolderPrompt asset={folderPrompt.asset} version={folderPrompt.version} queueMode={queueMode} onClose={async () => {
      setFolderPrompt(null);
      if (queueMode) { setBusy(true); await advanceReview(); setBusy(false); }
    }} /> : null}
  </>;
}

type FolderFromAssetResult = {
  folder: { id: string; name: string }; link?: string;
  renditions?: { format: string; version_id: string }[]; missingFormats?: string[];
  production?: { status: string; automatic: boolean; handoff: string; launchUrl?: string };
};

function CampaignFolderPrompt({ asset, version, queueMode, onClose }: {
  asset: Asset; version: Version; queueMode: boolean; onClose: () => Promise<void>;
}) {
  const modal = useRef<HTMLDivElement>(null);
  const firstAction = useRef<HTMLButtonElement>(null);
  const completionAction = useRef<HTMLAnchorElement>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FolderFromAssetResult | null>(null), [copied, setCopied] = useState(false);
  const urls = useSigned([version.file_path, version.poster_path]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const siblings = [...(modal.current?.parentElement?.children || [])].filter(el => el !== modal.current);
    const inert = siblings.map(el => [el, el.hasAttribute('inert')] as const);
    inert.forEach(([el]) => el.setAttribute('inert', ''));
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; firstAction.current?.focus();
    return () => {
      inert.forEach(([el, wasInert]) => { if (!wasInert) el.removeAttribute('inert'); });
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => { if (result) completionAction.current?.focus(); }, [result]);
  const close = () => { if (!busy) void onClose(); };
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      const response = await fetch('/api/creative-packages/from-approved-asset', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetId: asset.id, versionId: version.id }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message || body.error?.message || body.error || 'Could not create the campaign folder.');
      if (!body.folder?.id || !body.folder?.name) throw new Error('The folder response was incomplete. Try again to find or create this asset’s folder.');
      setResult(body);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not create the campaign folder.'); }
    finally { setBusy(false); }
  };
  const folderLink = result ? `/?q=${encodeURIComponent(result.folder.name)}#concept-${encodeURIComponent(result.folder.id)}` : '/';
  const handoff = result?.production?.handoff || (result ? `${asset.concept_name} — campaign assets\n\nKeep the exact ad name “${asset.concept_name}” in this chat’s title. Use /yoke-ad-builder-v2 to finish the native campaign asset set for Library folder ${result.folder.id}. Get that folder and the approved source asset ${asset.id}, exact version ${version.id}. Preserve the approved concept and copy, reuse compliant existing renditions, and make only the missing square, 4:5 feed, Stories 9:16 and Reels-safe 9:16 sizes in Claude. Show the complete set and ask “Ready to upload to the ad library?” before uploading or saving any new files. Use this same folder and keep the set working until every exact rendition and the complete folder pass human review. Do not publish a campaign.` : '');
  const preparedClaudeUrl = `claude://cowork/new?q=${encodeURIComponent(handoff)}`;
  const claudeUrl = result?.production?.launchUrl?.startsWith('claude://cowork/new?q=') ? result.production.launchUrl : preparedClaudeUrl;
  return <div className="modal campaign-folder-modal" ref={modal} role="dialog" aria-modal="true" aria-labelledby="campaignFolderTitle" aria-describedby="campaignFolderDescription" onKeyDown={e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') {
      const actions = [...(modal.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], textarea:not([disabled]), summary') || [])].filter(el => {
        const closed = el.closest('details:not([open])');
        return !closed || el === closed.querySelector('summary');
      });
      if (!actions.length) { e.preventDefault(); return; }
      const first = actions[0], last = actions[actions.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }
  }}>
    <div className="box">
      <h2 id="campaignFolderTitle">{result ? 'Campaign folder ready' : 'Do you want to create the folder based off this asset?'}</h2>
      <div className="folder-seed"><div className="folder-seed-preview thumb"><Thumb v={version} urls={urls} /></div><div><strong>{asset.concept_name}</strong><span className="muted small">Approved v{version.version} · {frameLabel(version, asset.format)}</span></div></div>
      <p id="campaignFolderDescription">{result ? result.production?.status === 'ready_for_review' ? 'All required renditions are attached. Review the complete set before final folder approval.' : 'Open the prepared request in Claude to make the remaining sizes.' : 'Use this approved version as the starting point for its campaign asset set. The name, media type and existing file carry over.'}</p>
      {error ? <div className="banner err" role="alert">{error} Your asset approval is saved.</div> : null}
      {result ? <>
        <div className="folder-success" role="status">{result.renditions?.length || 0}/4 renditions attached</div>
        {result.production?.status !== 'ready_for_review' ? <p className="hint">Send the prepared request in Claude to begin.</p> : null}
        <div className="row">
          {result.production?.status !== 'ready_for_review' ? <a ref={completionAction} className="btn primary" href={claudeUrl}>Prepare assets in Claude</a> : null}
          <Link ref={result.production?.status === 'ready_for_review' ? completionAction : undefined} className="btn" href={folderLink}>View folder</Link>
          <button type="button" className="btn ghost" onClick={close}>{queueMode ? 'Next ad' : 'Done'}</button>
        </div>
        {result.production?.status !== 'ready_for_review' ? <details className="folder-handoff"><summary>Copy request instead</summary><textarea readOnly aria-label="Production request for Claude" value={handoff} rows={5} /><button type="button" className="btn small" onClick={async () => {
          try { await navigator.clipboard.writeText(handoff); setCopied(true); }
          catch { setError('Copy is unavailable. Select the request text above and copy it.'); }
        }}>{copied ? 'Copied request' : 'Copy request for Claude'}</button></details> : null}
      </> : <div className="row"><button ref={firstAction} type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>{busy ? 'Creating folder…' : 'Create campaign folder'}</button><button type="button" className="btn" disabled={busy} onClick={close}>Not now</button></div>}
    </div>
  </div>;
}

const JOB_TEXT: Record<string, string> = {
  queued: 'Queued · Claude starts within the hour', working: 'Claude is making the next version',
  done: 'Next version ready', needs_input: 'Claude needs your input', failed: 'Revision failed', cancelled: 'Cancelled',
};
function JobStatus({ job, vs, onOpen }: { job: any; vs: Version[]; onOpen: (id: string) => void }) {
  const out = job.result_version_id ? vs.find(x => x.id === job.result_version_id) : null;
  return <div className="row" role="status">
    <span className={'chip ' + (job.state === 'done' ? 'ok' : job.state === 'failed' || job.state === 'needs_input' ? 'warn' : job.state === 'cancelled' ? 'plain' : 'live')}>{JOB_TEXT[job.state] || job.state}</span>
    {job.state === 'working' && job.claimed_at ? <span className="muted small">since {fmtDate(job.claimed_at)}</span> : null}
    {out ? <button className="btn small" onClick={() => onOpen(out.id)}>View v{out.version}</button> : null}
    {job.message ? <span className="muted small" style={{ flexBasis: '100%' }}>{job.message}</span> : null}
    {job.session_url && job.state !== 'done' ? <a className="muted small" href={job.session_url} target="_blank" rel="noopener">Open Claude session</a> : null}
  </div>;
}
