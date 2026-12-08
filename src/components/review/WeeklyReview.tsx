'use client';
/** Weekly Review. Shows the saved review at once, then re-reads inputs in the background. Reporting and saved decisions only. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ACTIONS, ACTION_LABELS, type Action } from '@/lib/weekly-review/labels';
import type { Candidate, ReviewState, SourceStatus } from '@/lib/weekly-review/model';
import './review.css';

type Loaded = { review: ReviewState | null; checkedAt: string | null; canEdit: boolean; key: { weekStart: string; weekEnd: string; timezone: string } };
const RUNS_NEXT: Action[] = ['promote', 'keep_benchmark', 'retest'];
const money = (n: number | null | undefined, currency: string | null) => n == null ? '—' : `${currency === 'CAD' ? 'C$' : currency === 'USD' ? '$' : `${currency || ''} `}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n: number | null | undefined) => n == null ? '—' : n.toLocaleString('en-US');
const dayLabel = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const stamp = (iso: string | null, timeZone: string) => iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone }) : '—';
const safeUrl = (u: string | null) => { try { return u && new URL(u).protocol === 'https:' ? u : null; } catch { return null; } };

async function api(path: string, body?: unknown) {
  const r = await fetch(`/api/weekly-review${path}`, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.message || 'Weekly review unavailable'), { status: r.status });
  return data;
}

function Source({ s, tz }: { s: SourceStatus; tz: string }) {
  const tone = s.status === 'failed' ? 'err' : s.status === 'not_connected' || s.mode === 'fixture' ? 'warn' : 'ok';
  const word = s.status === 'failed' ? 'Failed' : s.status === 'not_connected' ? 'Not connected' : s.mode === 'fixture' ? 'Fixture' : 'Live';
  return <li title={[s.detail, s.error].filter(Boolean).join(' · ') || undefined}><b>{s.label}</b><span className={`chip ${tone}`}>{word}</span><span className="muted">{s.asOf ? stamp(s.asOf, tz) : 'No snapshot'}</span></li>;
}

function Row({ c, review, canEdit, busy, onSave }: { c: Candidate; review: ReviewState; canEdit: boolean; busy: boolean; onSave: (body: Record<string, unknown>) => Promise<boolean> }) {
  const d = review.decisions.find(x => x.adId === c.key); const currency = review.currency;
  const [editing, setEditing] = useState(false); const [broken, setBroken] = useState(false);
  const [action, setAction] = useState<Action>(d?.action || c.proposal.action);
  const [group, setGroup] = useState(d?.groupKey || review.plan.groups.find(g => g.role === (c.proposal.action === 'promote' ? 'winners' : 'experiments'))?.key || review.plan.groups[0]?.key || '');
  const [rationale, setRationale] = useState(d?.rationale || ''); const [variable, setVariable] = useState(d?.variable ?? c.proposal.variable ?? '');
  const [revisit, setRevisit] = useState(d?.revisitOn || c.proposal.revisitOn);
  const [folder, setFolder] = useState(''); const [note, setNote] = useState('');
  const kind = c.format === 'video' ? 'motion' : c.format === 'static' ? 'static' : null;
  const folders = (review.inputs.library?.folders || []).filter(f => f.state === 'approved' && (!kind || f.kind === kind));
  const set = review.inputs.meta?.adSets.find(s => s.adSetId === c.ids.adSetId);
  const groupName = review.plan.groups.find(g => g.key === d?.groupKey)?.name;
  const video = safeUrl(c.preview.videoUrl), image = safeUrl(c.preview.thumbnailUrl), landing = safeUrl(c.landingUrl);
  const open = !d || editing;
  return <li className={`wr-row${c.newEvidence.length ? ' flag' : ''}`} data-ad={c.key}>
    <div className="wr-media">
      {video && !broken ? <video controls preload="none" poster={image || undefined} src={video} aria-label={`${c.name} preview`} onError={() => setBroken(true)} />
        : image && !broken ? <img src={image} alt={`${c.name} preview`} loading="lazy" onError={() => setBroken(true)} /> : <div className="ph">{broken ? 'Preview unavailable' : 'No preview'}</div>}
      <span className="chip plain">{c.format === 'video' ? 'Video' : c.format === 'static' ? 'Static' : 'Unknown format'}</span>
      {c.rowSources.delivery === 'fixture' || c.rowSources.quality === 'fixture' ? <span className="chip warn" title={`Delivery ${c.rowSources.delivery} · Quality ${c.rowSources.quality || 'none'}`}>Fixture</span> : null}
    </div>
    <div className="wr-id">
      <h3>{c.name}</h3>
      <dl>
        <dt>Ad</dt><dd className="mono">{c.ids.adId}</dd>
        <dt>Creative</dt><dd className="mono">{c.ids.creativeId || '—'}</dd>
        <dt>Ad set</dt><dd>{c.adSetName} <span className="mono muted">{c.ids.adSetId}</span> {c.budget.ended ? <span className="chip plain">Ended {c.budget.endsAt ? dayLabel(c.budget.endsAt) : ''}</span> : c.delivering ? <span className="chip live">Delivering</span> : <span className="chip plain">{c.status.toLowerCase()}</span>}</dd>
        <dt>Audience</dt><dd>{c.audience}</dd>
        <dt>Budget</dt><dd>{c.budget.amountMinor != null ? `${money(c.budget.amountMinor / 100, currency)} ${c.budget.type || ''} · ad set${c.budget.sharedWithAdIds.length ? ` · shared by ${c.budget.sharedWithAdIds.length + 1}` : ''}` : '—'}</dd>
        <dt>Landing</dt><dd>{landing ? <a href={landing} target="_blank" rel="noreferrer">{landing.replace(/^https:\/\//, '')}</a> : '—'}{c.landingCheck && !c.landingCheck.ok ? <> <span className="chip err">{c.landingCheck.status ?? 'Unreachable'}</span></> : null}</dd>
        {set?.conversionEvent ? <><dt>Tracking</dt><dd>{set.conversionEvent}</dd></> : null}
        <dt>Library</dt><dd>{c.identity.status === 'verified' ? <>{c.identity.folderName || 'Published version'} · {c.identity.versions.map(v => <a key={v.versionId} href={v.libraryPath} style={{ marginRight: 6 }}>{v.format}</a>)}<span className="muted">{c.identity.evidence}</span></> : <span className="chip warn">Needs identification</span>}</dd>
        {c.copyOf ? <><dt>Copy of</dt><dd>{c.copyOf.name} <span className="mono muted">{c.copyOf.adId}</span> · {c.copyOf.evidence}</dd></> : null}
        {c.copies.length ? <><dt>Copies</dt><dd>{c.copies.map(x => <div key={x.adId}>{x.campaignName} <span className="mono muted">{x.adId}</span> · {x.status.toLowerCase()} · {x.evidence}</div>)}</dd></> : null}
      </dl>
      {c.identity.status === 'unresolved' && canEdit ? <form className="wr-task" onSubmit={async e => { e.preventDefault(); await onSave({ identities: [{ adId: c.key, folderId: folder, note }] }); }}>
        <label htmlFor={`f-${c.key}`}><b>Identify version</b></label>
        <select id={`f-${c.key}`} value={folder} onChange={e => setFolder(e.target.value)} required><option value="">Library folder</option>
          {folders.map(f => <option key={f.id} value={f.id}>{f.name}{c.identity.suggestions.some(s => s.folderId === f.id) ? ' · name match' : ''}</option>)}</select>
        <input aria-label="How verified" placeholder="How verified" value={note} onChange={e => setNote(e.target.value)} required minLength={3} maxLength={500} />
        <button className="btn small" disabled={busy || !folder}>Verify</button>
      </form> : null}
    </div>
    <div className="wr-metrics">
      <dl>
        <dt>Spend</dt><dd>{money(c.metrics.spend, currency)}</dd>
        <dt>Formfills</dt><dd>{num(c.metrics.formfills)} <small>{money(c.costs[0].value, currency)}</small></dd>
        <dt>Signups</dt><dd>{num(c.metrics.signups)} <small>{money(c.costs[1].value, currency)}</small></dd>
        <dt>New contacts</dt><dd>{num(c.metrics.identifiableNew)} <small>{money(c.costs[2].value, currency)}</small></dd>
        <dt>Buyer fit</dt><dd>{num(c.metrics.fit)} <small>{money(c.costs[3].value, currency)}</small></dd>
        <dt>Not fit</dt><dd>{num(c.metrics.notFit)}</dd>
        <dt>Unknown fit</dt><dd>{num(c.metrics.unknownFit)}</dd>
        <dt>Activation</dt><dd><small>Not counted</small></dd>
      </dl>
    </div>
    <div className="wr-decide">
      <div className="row">
        {d ? <span className="chip live">{ACTION_LABELS[d.action]}{groupName ? ` · ${groupName}` : ''}</span> : <span className="chip">Proposed · {ACTION_LABELS[c.proposal.action]}</span>}
        {d?.edited ? <span className="chip plain">Edited</span> : null}
        {d ? <span className={`chip ${c.eligibleForStaging ? 'ok' : 'plain'}`}>{c.eligibleForStaging ? 'Ready to stage' : 'Not stageable'}</span> : null}
        {c.newEvidence.length ? <span className="chip warn">New evidence</span> : null}
      </div>
      {c.newEvidence.length ? <ul>{c.newEvidence.map(x => <li key={x}>{x}</li>)}</ul> : null}
      {c.blockers.map(b => <div key={b.label + b.detail} className="row"><span className={`chip ${b.severity === 'blocker' ? 'err' : 'warn'}`}>{b.label}</span>{b.kind !== 'identity' ? <span className="muted" style={{ overflowWrap: 'anywhere' }}>{b.detail}</span> : null}</div>)}
      {d && !editing ? <>
        <blockquote>{d.rationale}</blockquote>
        <div className="muted">{[d.variable ? `Variable · ${d.variable}` : null, d.revisitOn ? `Revisit ${dayLabel(d.revisitOn)}` : null, `${d.decidedBy.name} · ${stamp(d.decidedAt, review.key.timezone)}`].filter(Boolean).join(' · ')}</div>
        {canEdit ? <div className="row"><button className="btn small" onClick={() => setEditing(true)}>Edit</button><button className="btn small ghost" disabled={busy} onClick={() => onSave({ decisions: [{ adId: c.key, action: null }] })}>Clear</button></div> : null}
      </> : null}
      {open ? <ul aria-label="Evidence">{c.proposal.evidence.map(x => <li key={x}>{x}</li>)}</ul> : null}
      {open && canEdit ? <form style={{ display: 'contents' }} onSubmit={async e => { e.preventDefault();
        if (await onSave({ decisions: [{ adId: c.key, action, rationale, variable: variable || null, revisitOn: revisit || null, groupKey: RUNS_NEXT.includes(action) ? group || null : null }] })) setEditing(false); }}>
        <div className="pair">
          <label>Action<select value={action} onChange={e => setAction(e.target.value as Action)}>{ACTIONS.map(a => <option key={a} value={a}>{ACTION_LABELS[a]}</option>)}</select></label>
          {RUNS_NEXT.includes(action) ? <label>Lineup<select value={group} onChange={e => setGroup(e.target.value)} required={action === 'promote'}>{action !== 'promote' ? <option value="">None</option> : null}{review.plan.groups.map(g => <option key={g.key} value={g.key}>{g.name}</option>)}</select></label> : <span />}
          <label>Variable tested<input value={variable} onChange={e => setVariable(e.target.value)} maxLength={200} /></label>
          <label>Revisit<input type="date" value={revisit || ''} onChange={e => setRevisit(e.target.value)} /></label>
        </div>
        <label>Rationale<textarea value={rationale} onChange={e => setRationale(e.target.value)} required maxLength={2000} /></label>
        <div className="row"><button className="btn primary small" disabled={busy || !rationale.trim()}>{d ? 'Save change' : action === c.proposal.action ? 'Accept' : 'Save'}</button>
          {editing ? <button type="button" className="btn small ghost" onClick={() => setEditing(false)}>Cancel</button> : null}</div>
      </form> : null}
    </div>
  </li>;
}

function Group({ g, review, canEdit, busy, onSave }: { g: ReviewState['groups'][number]; review: ReviewState; canEdit: boolean; busy: boolean; onSave: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [amount, setAmount] = useState(g.budget ? String(g.budget.amountMinor / 100) : ''); const [type, setType] = useState(g.budget?.type || 'lifetime');
  const name = (id: string) => review.candidates.find(c => c.key === id)?.name || id;
  const save = (e: React.FormEvent) => { e.preventDefault(); const minor = Math.round(Number(amount) * 100);
    return onSave({ plan: { label: review.plan.label, groups: review.plan.groups.map(x => x.key !== g.key ? x : { ...x, budget: minor > 0 ? { level: 'adset', type, amountMinor: minor, currency: review.currency || 'CAD' } : null }) } }); };
  return <div className="wr-group" data-group={g.key}>
    <div className="row"><h3>{g.name}</h3>{g.budget ? <span className="chip live">{money(g.budget.amountMinor / 100, g.budget.currency)} {g.budget.type} · ad set</span> : <span className="chip plain">No budget set</span>}</div>
    {g.adSetId ? <span className="mono muted">Ad set {g.adSetId}</span> : null}
    {g.adIds.length ? <ol>{g.adIds.map(id => <li key={id}>{name(id)} <span className="mono muted">{id}</span></li>)}</ol> : <span className="muted">No ads</span>}
    {g.budget && g.adIds.length > 1 ? <span className="muted">One budget · shared by {g.adIds.length}</span> : null}
    {g.note ? <span className="chip warn">{g.note}</span> : null}
    {canEdit ? <form className="budget" onSubmit={save}>
      <label className="small muted">Budget<input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} pattern="[0-9]*\.?[0-9]{0,2}" /></label>
      <label className="small muted">Type<select value={type} onChange={e => setType(e.target.value as 'lifetime' | 'daily')}><option value="lifetime">Lifetime</option><option value="daily">Daily</option></select></label>
      <button className="btn small" disabled={busy}>Save</button>
    </form> : null}
  </div>;
}

export default function WeeklyReview() {
  const [data, setData] = useState<Loaded | null>(null); const [error, setError] = useState(''); const [checking, setChecking] = useState(false); const [busy, setBusy] = useState(false);
  const week = useRef<string | null>(null); const revision = useRef(0);
  const apply = (next: Loaded) => { revision.current = next.review?.revision || 0; setData(next); };
  const refresh = useCallback(async () => {
    setChecking(true);
    try { apply(await api('/refresh', { week: week.current || undefined })); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : 'Refresh failed'); }
    finally { setChecking(false); }
  }, []);
  useEffect(() => {
    week.current = new URLSearchParams(location.search).get('week');
    // Saved review first, so the page is useful before any source answers. Then re-read inputs in the background.
    api(week.current ? `?week=${encodeURIComponent(week.current)}` : '').then(apply).catch(e => setError(e.message)).finally(refresh);
  }, [refresh]);
  const onSave = useCallback(async (body: Record<string, unknown>) => {
    setBusy(true); setError('');
    try { const r = await api('/decisions', { ...body, week: week.current || undefined, expectedRevision: revision.current, requestKey: crypto.randomUUID() });
      revision.current = r.review.revision; setData(d => d ? { ...d, review: r.review } : d); return true; }
    catch (e) {
      const conflict = (e as { status?: number }).status === 409;
      setError(conflict ? 'Review changed elsewhere · reloaded' : e instanceof Error ? e.message : 'Save failed');
      if (conflict) await api(week.current ? `?week=${encodeURIComponent(week.current)}` : '').then(apply).catch(() => {});
      return false;
    } finally { setBusy(false); }
  }, []);

  const r = data?.review; const tz = data?.key.timezone || 'America/Vancouver';
  const decided = new Set(r?.decisions.map(d => d.adId)); const open = r?.candidates.filter(c => !decided.has(c.key)) || []; const done = r?.candidates.filter(c => decided.has(c.key)) || [];
  const row = (c: Candidate) => <Row key={`${c.key}:${r!.decisions.find(d => d.adId === c.key)?.decidedAt || ''}`} c={c} review={r!} canEdit={!!data?.canEdit} busy={busy} onSave={onSave} />;
  return <section className="wr">
    <div className="head">
      <div><h1>Weekly review</h1>
        <p className="muted" style={{ margin: '4px 0 0' }}>{data ? `${dayLabel(data.key.weekStart)} – ${dayLabel(data.key.weekEnd)} · ${tz}${r?.cutoff ? ` · Cutoff ${stamp(r.cutoff, tz)}` : ''}${r ? ` · Revision ${r.revision}` : ''}` : 'Loading'}</p></div>
      <div className="row"><span className="muted small" role="status">{checking ? 'Checking sources' : data?.checkedAt ? `Checked ${stamp(data.checkedAt, tz)}` : ''}</span>
        <button className="btn" onClick={refresh} disabled={checking}>Refresh</button></div>
    </div>
    {error ? <p className="wr-error" role="alert">{error}</p> : null}
    {r ? <>
      <ul className="wr-sources" aria-label="Sources">{r.sources.map(s => <Source key={s.key} s={s} tz={tz} />)}</ul>
      <dl className="wr-totals">
        <div><dt>Spend</dt><dd>{money(r.totals.spend, r.currency)}</dd></div>
        <div><dt>Formfills</dt><dd>{num(r.totals.formfills)}</dd></div>
        <div><dt>Signups</dt><dd>{num(r.totals.signups)}</dd></div>
        <div><dt>New contacts</dt><dd>{num(r.totals.identifiableNew)}</dd></div>
        <div><dt>Buyer fit</dt><dd>{num(r.totals.fit)}</dd></div>
        <div><dt>Unknown fit</dt><dd>{num(r.totals.unknownFit)}</dd></div>
        <div><dt>Unmatched signups</dt><dd>{num(r.unmatched?.signups)}</dd></div>
        <div><dt>Activation</dt><dd title={r.activation.reason}>Not counted</dd></div>
      </dl>
      {r.changes.length ? <>
        <div className="wr-section"><h2>Since last review</h2><span className="muted small">{r.changesSince ? stamp(r.changesSince, tz) : ''}</span></div>
        <ul className="wr-plain" data-changes>{r.changes.map((c, i) => <li key={i}><b>{c.name}</b>{c.adId ? <span className="mono muted">{c.adId}</span> : null}<span>{c.items.join(' · ')}</span></li>)}</ul>
      </> : null}
      <div className="wr-section"><h2>Lineup</h2><span className="muted small">{r.plan.label}</span><span className="chip plain">{r.actions.length} planned · none sent</span></div>
      <div className="wr-groups">{r.groups.map(g => <Group key={`${g.key}:${g.budget?.amountMinor}:${g.budget?.type}`} g={g} review={r} canEdit={!!data?.canEdit} busy={busy} onSave={onSave} />)}</div>
      {r.candidates[0] ? <ul className="wr-legend" aria-label="Cost denominators" style={{ marginTop: 20 }}>{r.candidates[0].costs.map(c => <li key={c.key}><b>{c.label}</b> = spend ÷ {c.denominator}</li>)}
        {r.sources.find(s => s.key === 'signups')?.detail ? <li><b>Buyer fit</b> = {r.sources.find(s => s.key === 'signups')!.detail}</li> : null}</ul> : null}
      <div className="wr-section"><h2>To decide</h2><span className="chip plain">{open.length}</span></div>
      {open.length ? <ul className="wr-list">{open.map(row)}</ul> : <p className="muted">{r.candidates.length ? 'All decided' : 'No ads with spend'}</p>}
      {done.length ? <><div className="wr-section"><h2>Decided</h2><span className="chip plain">{done.length}</span></div><ul className="wr-list">{done.map(row)}</ul></> : null}
      {r.unmatched && (r.unmatched.signups || r.unmatched.otherAds.length) ? <>
        <div className="wr-section"><h2>Unmatched signups</h2><span className="chip warn">{r.unmatched.signups}</span></div>
        <ul className="wr-plain">{Object.entries(r.unmatched.reasons).map(([k, v]) => <li key={k}><b>{k}</b><span>{v}</span></li>)}
          {r.unmatched.otherAds.map(o => <li key={o.adId}><b>{o.label || 'Ad outside this review'}</b><span className="mono muted">{o.adId}</span><span>{o.signups}</span></li>)}</ul>
      </> : null}
      {r.previous?.decisions.length ? <>
        <div className="wr-section"><h2>Previous decisions</h2><span className="muted small">Week of {dayLabel(r.previous.weekStart)}</span></div>
        <ul className="wr-plain">{r.previous.decisions.map(d => <li key={d.adId}><span className="chip plain">{ACTION_LABELS[d.action]}</span><b>{d.name}</b><span className="mono muted">{d.adId}</span><span>{d.rationale}</span></li>)}</ul>
      </> : null}
      {r.inventory.length ? <details style={{ marginTop: 24 }}><summary>No spend this week · {r.inventory.length}</summary>
        <ul className="wr-plain" style={{ marginTop: 8 }}>{r.inventory.map(i => <li key={i.adId}><b>{i.name}</b><span className="mono muted">{i.adId}</span><span>{i.campaignName} · {i.format} · {i.status.toLowerCase()}</span></li>)}</ul></details> : null}
    </> : data && !checking ? <div className="empty"><h2>No saved review</h2><span className="muted">{data.canEdit ? 'Refresh to start this week' : 'A creator starts the week'}</span></div> : null}
  </section>;
}
