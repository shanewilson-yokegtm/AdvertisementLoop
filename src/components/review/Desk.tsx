'use client';
/** Weekly Review desk: 1 Analysis, 2 Align, 3 Execute. The Monday brief, the person's choices and the lock, authorization of live
 * changes, and the work orders the controller's agents run. Conversation happens in Claude on the same saved review. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Candidate, ReviewState } from '@/lib/weekly-review/model';
import { AGENT_LABELS } from '@/lib/weekly-review/labels';
import type { Proposal, WithRun, WorkOrder } from '@/lib/weekly-review/run';
import './desk.css';

type Loaded = { review: WithRun | null; checkedAt: string | null; canEdit: boolean; canAuthorize: boolean; key: { weekStart: string; weekEnd: string; timezone: string } };
const cur = (c: string | null) => c === 'CAD' ? 'C$' : c === 'USD' ? '$' : `${c || ''} `;
const money = (n: number | null | undefined, c: string | null) => n == null || !Number.isFinite(n) ? '--' : `${cur(c)}${Math.round(n).toLocaleString('en-US')}`;
const dayLabel = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const stamp = (iso: string | null, timeZone: string) => iso ? new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone }) : '--';
const CLAUDE = `https://claude.ai/new?q=${encodeURIComponent("Open this week's weekly review in Ad Studio. I have questions about the proposals.")}`;
const STATUS: Record<WorkOrder['status'], string> = { needs_authorization: 'Needs authorization', scheduled: 'Scheduled', queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', unknown: 'Unknown result', cancelled: 'Cancelled' };

async function api(path: string, body?: unknown) {
  const r = await fetch(`/api/weekly-review${path}`, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.message || 'Weekly review unavailable'), { status: r.status });
  return data;
}

/** The ads the proposals are about, mapped back to the source ad that has the week's numbers. */
function inPlay(r: ReviewState, props: Proposal[]) {
  const ids = new Set(props.flatMap(p => p.adIds)); const rows: Candidate[] = [];
  for (const c of r.candidates) if ((ids.has(c.key) || c.copies.some(x => ids.has(x.adId))) && (c.metrics.signups || 0) > 0) rows.push(c);
  // Winners copies have no spend yet; fill with the week's biggest signup sources so the chart always shows the ads being weighed.
  for (const c of [...r.candidates].sort((a, b) => (b.metrics.signups || 0) - (a.metrics.signups || 0))) if (rows.length < 5 && (c.metrics.signups || 0) > 0 && !rows.includes(c)) rows.push(c);
  return rows.sort((a, b) => a.metrics.spend / (a.metrics.signups || 1) - b.metrics.spend / (b.metrics.signups || 1));
}
function median(xs: number[]) { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; }

function Charts({ r, rows }: { r: ReviewState; rows: Candidate[] }) {
  if (!rows.length || r.totals.fit == null) return null;
  const per = (c: Candidate) => ({ su: c.metrics.spend / (c.metrics.signups || NaN), fb: c.metrics.fit ? c.metrics.spend / c.metrics.fit : NaN });
  const med = median(r.candidates.filter(c => c.metrics.signups).map(c => c.metrics.spend / c.metrics.signups!));
  const max = Math.max(...rows.map(c => { const p = per(c); return Number.isFinite(p.fb) ? p.fb : p.su; }), med || 0) * 1.08;
  const pct = (v: number) => `${(Math.min(v, max) / max * 100).toFixed(2)}%`; const most = Math.max(...rows.map(c => c.metrics.signups || 0));
  return <>
    <section className="dk-fig" aria-labelledby="dk-f1">
      <h3 id="dk-f1">Signups vs buyers</h3>
      <p className="sub">Spend ÷ signups, and spend ÷ fit buyers</p>
      {rows.map(c => { const p = per(c); return <div className="dk-row" key={c.key}><div className="nm">{c.name}<small>{c.format === 'video' ? 'Video' : 'Static'}</small></div>
        <div className="dk-track" role="img" aria-label={`${c.name}: ${money(p.su, r.currency)} per signup, ${Number.isFinite(p.fb) ? money(p.fb, r.currency) : 'no fit buyers'} per fit buyer`}>
          <i className="axis" />{med ? <i className="med" style={{ left: pct(med) }} /> : null}
          {Number.isFinite(p.fb) ? <i className="gap" style={{ left: pct(p.su), width: `calc(${pct(p.fb)} - ${pct(p.su)})` }} /> : null}
          <i className="pt dk-su" style={{ left: pct(p.su) }} />{Number.isFinite(p.fb) ? <i className="pt dk-buy" style={{ left: pct(p.fb) }} /> : null}
          <span className="lb" style={{ left: `min(${pct(Number.isFinite(p.fb) ? p.fb : p.su)}, calc(100% - 40px))` }}>{Number.isFinite(p.fb) ? money(p.fb, r.currency) : 'No fit'}</span></div></div>; })}
      <div className="dk-key"><span><i className="sw ring" />Per signup</span><span><i className="sw" />Per fit buyer</span>{med ? <span><i className="dash" />Median per signup · {money(med, r.currency)}</span> : null}</div>
    </section>
    <section className="dk-fig" aria-labelledby="dk-f2">
      <h3 id="dk-f2">Who signed up</h3>
      <p className="sub">Tracker signups by buyer fit</p>
      {rows.map(c => { const t = c.metrics.signups || 0, f = c.metrics.fit || 0, no = c.metrics.notFit || 0, u = c.metrics.unknownFit || 0; return <div className="dk-row" key={c.key}><div className="nm">{c.name}</div>
        <div><div className="dk-bar" role="img" aria-label={`${t} signups: ${f} fit, ${no} not fit, ${u} unknown`} style={{ width: `${t / most * 100}%` }}>
          <i className="fit" style={{ width: `${f / t * 100}%` }} /><i className="no" style={{ width: `${no / t * 100}%` }} /><i className="unk" style={{ width: `${u / t * 100}%` }} /></div>
          <div className="n">{t} signups · {f} fit · {u} unknown</div></div></div>; })}
      <div className="dk-key"><span><i className="sw fit" />Fit</span><span><i className="sw no" />Not fit</span><span><i className="sw unk" />Unknown</span></div>
    </section>
  </>;
}

function Card({ p, canEdit, busy, onChoose }: { p: Proposal; canEdit: boolean; busy: boolean; onChoose: (id: string, c: 'approve' | 'skip' | null) => void }) {
  const locked = !!p.lockedAt;
  return <div className="dk-act" data-proposal={p.id}>
    <div className="t"><span className="verb">{p.verb}</span>{p.target}{p.changed ? <span className="chg">Changed</span> : null}{p.source === 'check_in' ? <span className="chg soft">Check-in</span> : null}</div>
    {canEdit && !locked ? <div className="seg" role="group" aria-label={p.target}>
      <button type="button" className="ok" aria-pressed={p.choice === 'approve'} disabled={busy} onClick={() => onChoose(p.id, p.choice === 'approve' ? null : 'approve')}>Approve</button>
      <button type="button" aria-pressed={p.choice === 'skip'} disabled={busy} onClick={() => onChoose(p.id, p.choice === 'skip' ? null : 'skip')}>Skip</button></div>
      : <span className="state">{p.choice === 'approve' ? 'Approved' : p.choice === 'skip' ? 'Skipped' : 'Open'}</span>}
    <dl className="d"><dt>Why</dt><dd>{p.why}</dd><dt>What it should do</dt><dd>{p.expect}</dd><dt>How we&apos;ll know</dt><dd>{p.check}</dd></dl>
    <div className="ids">{p.live ? <span className="live">Live change</span> : 'No change in Meta'}{p.adIds.length ? ` · ad ${p.adIds.join(' · ')}` : ''}{p.adSetId ? ` · ad set ${p.adSetId}` : ''}</div>
  </div>;
}

function Order({ w, tz, canEdit, canAuthorize, busy, onSettle }: { w: WorkOrder; tz: string; canEdit: boolean; canAuthorize: boolean; busy: boolean; onSettle: (w: WorkOrder, step: string) => void }) {
  const last = w.history[w.history.length - 1];
  return <li className="dk-wo" data-status={w.status}>
    <div><div className="t"><span className="verb">{w.title}</span>{w.target}</div>
      <div className="ids">{AGENT_LABELS[w.agent]}{w.dueOn ? ` · ${dayLabel(w.dueOn)}` : ''}{w.adIds.length ? ` · ad ${w.adIds.join(' · ')}` : ''}{w.adSetId ? ` · ad set ${w.adSetId}` : ''}</div>
      {w.result ? <div className="res">{w.result}</div> : null}
      <div className="ids">{last.by} · {stamp(last.at, tz)}</div></div>
    <div className="side"><span className="st">{STATUS[w.status]}</span>
      {w.status === 'unknown' && (w.live ? canAuthorize : canEdit) ? <><button className="btn small" disabled={busy} onClick={() => onSettle(w, 'reconcile_done')}>Applied in Meta</button><button className="btn small ghost" disabled={busy} onClick={() => onSettle(w, 'reconcile_failed')}>Not applied</button></> : null}
      {w.status === 'failed' && canEdit ? <button className="btn small" disabled={busy} onClick={() => onSettle(w, 'retry')}>Retry</button> : null}
      {['needs_authorization', 'scheduled', 'queued', 'failed'].includes(w.status) && canEdit ? <button className="btn small ghost" disabled={busy} onClick={() => onSettle(w, 'cancel')}>Cancel</button> : null}</div>
  </li>;
}

export default function Desk() {
  const [data, setData] = useState<Loaded | null>(null); const [error, setError] = useState(''); const [checking, setChecking] = useState(false); const [busy, setBusy] = useState(false);
  const week = useRef<string | null>(null); const revision = useRef(0);
  const apply = (next: Loaded) => { revision.current = next.review?.revision || 0; setData(next); };
  const reload = useCallback(() => api(week.current ? `?week=${encodeURIComponent(week.current)}` : '').then(apply), []);
  const refresh = useCallback(async () => {
    setChecking(true);
    try { apply(await api('/refresh', { week: week.current || undefined })); setError(''); } catch (e) { setError(e instanceof Error ? e.message : 'Refresh failed'); } finally { setChecking(false); }
  }, []);
  useEffect(() => { week.current = new URLSearchParams(location.search).get('week'); reload().catch(e => setError(e.message)).finally(refresh); }, [reload, refresh]);
  const post = useCallback(async (path: string, body: Record<string, unknown>, versioned = true) => {
    setBusy(true); setError('');
    try {
      const r = await api(path, { ...body, week: body.week || data?.key.weekStart, ...(versioned ? { expectedRevision: revision.current } : {}), requestKey: crypto.randomUUID() });
      revision.current = r.revision; setData(d => d && d.review ? { ...d, review: { ...d.review, revision: r.revision, brief: r.brief, workOrders: r.workOrders } } : d);
    } catch (e) {
      const conflict = (e as { status?: number }).status === 409 && /changed/i.test((e as Error).message);
      setError(conflict ? 'Review changed elsewhere · reloaded' : e instanceof Error ? e.message : 'Save failed');
      if (conflict) await reload().catch(() => {});
    } finally { setBusy(false); }
  }, [data?.key.weekStart, reload]);

  const r = data?.review; const tz = data?.key.timezone || 'America/Vancouver'; const brief = r?.brief || null; const props = brief?.proposals || [];
  const open = props.filter(p => !p.lockedAt); const decided = open.filter(p => p.choice).length; const orders = r?.workOrders || [];
  const waiting = orders.filter(w => w.status === 'needs_authorization');
  const step = !brief ? 1 : open.length ? 2 : 3;
  const settle = (w: WorkOrder, s: string) => {
    const note = s === 'reconcile_done' ? 'Checked in Meta: applied' : s === 'reconcile_failed' ? 'Checked in Meta: not applied' : s === 'retry' ? 'Sent back to run again' : 'Cancelled in review';
    const at = new Date().toISOString(); const want = w.kind === 'pause_ad' ? 'PAUSED' : 'ACTIVE';
    const observed = s === 'reconcile_done' ? (w.kind === 'set_adset_budget' ? [{ id: w.adSetId!, status: null, budgetMinor: w.budget?.amountMinor ?? null, readAt: at }] : w.adIds.map(id => ({ id, status: want, budgetMinor: null, readAt: at }))) : null;
    post('/work', { step: s, week: r!.key.weekStart, workOrderId: w.id, note, observed }, false);
  };
  const warn = r?.sources.filter(s => s.status !== 'ok' || s.mode === 'fixture') || [];

  return <section className="dk">
    <nav className="dk-steps" aria-label="Steps">
      {['Analysis', 'Align', 'Execute'].map((s, i) => <a key={s} href={`#dk-${s.toLowerCase()}`} className={i + 1 < step ? 'done' : i + 1 === step ? 'on' : ''}><b>{i + 1}</b>{s}</a>)}
      <span className="dk-meta">{checking ? 'Checking sources' : data?.checkedAt ? `Checked ${stamp(data.checkedAt, tz)}` : ''}<button className="btn small ghost" onClick={refresh} disabled={checking}>Refresh</button></span>
    </nav>
    {error ? <p className="dk-error" role="alert">{error}</p> : null}

    <section className="dk-msg" id="dk-analysis">
      <div className="who"><span className="dot" aria-hidden="true" /><b>Weekly review</b>{data ? ` · ${dayLabel(data.key.weekStart)} – ${dayLabel(data.key.weekEnd)}` : ''}{brief ? ` · ${stamp(brief.writtenAt, tz)}` : ''}</div>
      {warn.length ? <p className="dk-warn">{warn.map(s => `${s.label} · ${s.status === 'failed' ? 'failed' : s.status === 'not_connected' ? 'not connected' : 'snapshot'}`).join(' · ')}</p> : null}
      {brief ? brief.analysis.map((t, i) => <p key={i} className="dk-p">{t}</p>) : r ? <p className="dk-empty">No brief yet · Monday 6 AM</p> : !checking && data ? <p className="dk-empty">No saved review</p> : null}
      {r && brief ? <Charts r={r} rows={inPlay(r, props)} /> : null}
    </section>

    {brief ? <section className="dk-msg" id="dk-align">
      <div className="who"><span className="dot" aria-hidden="true" /><b>Proposed actions</b> · your call on each</div>
      <div className="dk-card">
        <header><h3>What I propose</h3><a className="sub" href={CLAUDE} target="_blank" rel="noreferrer">Discuss in Claude</a></header>
        {props.map(p => <Card key={`${p.id}:${p.changed}:${p.lockedAt}`} p={p} canEdit={!!data?.canEdit} busy={busy} onChoose={(id, choice) => post('/align', { choices: [{ id, choice }] })} />)}
        {open.length ? <div className="foot"><span>{decided} of {open.length} decided</span>
          {data?.canEdit ? <button className="btn primary" disabled={busy || decided < open.length} onClick={() => post('/align', { lock: true })}>{decided < open.length ? 'Decide all to lock' : 'Lock decisions'}</button> : null}</div>
          : <div className="foot"><span>Locked</span></div>}
      </div>
    </section> : null}

    {orders.length ? <section className="dk-msg" id="dk-execute">
      <div className="who"><span className="dot" aria-hidden="true" /><b>Execute</b> · work orders</div>
      <div className="dk-card">
        <header><h3>Ready to run</h3><span className="sub">Live changes need authorization</span></header>
        <ul className="dk-wos">{orders.map(w => <Order key={w.id} w={w} tz={tz} canEdit={!!data?.canEdit} canAuthorize={!!data?.canAuthorize} busy={busy} onSettle={settle} />)}</ul>
        {waiting.length ? <div className="foot"><span>{waiting.length} live {waiting.length === 1 ? 'change' : 'changes'} · nothing sent to Meta yet</span>
          {data?.canAuthorize ? <button className="btn primary" disabled={busy} onClick={() => post('/authorize', { workOrderIds: waiting.map(w => w.id) })}>Authorize live {waiting.length === 1 ? 'change' : 'changes'}</button> : <span className="sub">Needs an approver</span>}</div> : null}
      </div>
    </section> : null}

    {r ? <p className="dk-more"><a href={`/review/ads${data ? `?week=${data.key.weekStart}` : ''}`}>All ads · IDs, Library, blockers</a></p> : null}
  </section>;
}
