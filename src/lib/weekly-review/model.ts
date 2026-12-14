/** Weekly Review domain. Pure: no clock, network, database or randomness. A review is rebuilt from its saved inputs,
 * so the app and the Claude connector always describe the same ads, numbers and decisions. */
import { digest } from '../campaigns/playbook';
import { shiftDay, dateInZone } from '../performance/model';

import { ACTIONS, ACTION_LABELS, SOURCE_LABELS, type Action, type SourceKey } from './labels';
export type { Action, SourceKey };
/** Actions that put an ad in front of people next flight. Only these need a working page, tracking and an exact identity. */
const RUNS_NEXT: Action[] = ['promote', 'keep_benchmark', 'retest'];

export type ScopeCampaign = { id: string; role: 'source' | 'experiments' | 'winners' };
export type ReviewKey = { accountId: string; weekStart: string; weekEnd: string; timezone: string; scope: ScopeCampaign[] };
export type Mode = 'live' | 'fixture';
export type SourceStatus = { key: SourceKey; label: string; mode: Mode | null; status: 'ok' | 'failed' | 'not_connected'; asOf: string | null; attemptedAt: string; detail: string | null; error: string | null };

export type MetaAd = { adId: string; name: string; campaignId: string; adSetId: string; creativeId: string | null; status: string; createdTime: string | null;
  format: 'video' | 'static' | 'unknown'; thumbnailUrl: string | null; videoId: string | null; videoUrl: string | null; imageHash: string | null;
  landingUrl: string | null; spend: number; impressions: number; clicks: number; formfills: number | null };
export type MetaAdSet = { adSetId: string; name: string; campaignId: string; status: string; budgetType: 'lifetime' | 'daily' | null; budgetMinor: number | null; remainingMinor: number | null;
  startTime: string | null; endTime: string | null; audience: string; optimization: string | null; conversionEvent: string | null };
export type MetaInput = { asOf: string; mode: Mode; account: { id: string; name: string; currency: string; timezone: string };
  formfill: { name: string; actionType: string } | null; campaigns: { id: string; name: string; status: string }[]; adSets: MetaAdSet[]; ads: MetaAd[] };
export type SignupCount = { signups: number; newContacts: number; identifiableNew: number; fit: number; notFit: number; unknownFit: number };
export type SignupInput = { asOf: string; mode: Mode; sourceRef: string; lastSync: string | null; fitRule: string; timezone: string;
  byAd: Record<string, SignupCount & { label: string }>; unmatched: SignupCount & { reasons: Record<string, number> }; excluded: number };
export type LibraryFolder = { id: string; name: string; kind: 'static' | 'motion'; state: string; renditions: { format: string; assetId: string; versionId: string }[] };
export type LibraryInput = { asOf: string; mode: Mode; folders: LibraryFolder[]; published: { adId: string; folderId: string | null; versions: { format: string; assetId: string; versionId: string }[]; campaignId: string }[] };
export type PagesInput = { asOf: string; mode: Mode; checks: Record<string, { status: number | null; ok: boolean; note: string | null }> };
export type Inputs = { meta: MetaInput | null; signups: SignupInput | null; library: LibraryInput | null; pages: PagesInput | null };

export type Identity = { adId: string; folderId: string; verifiedBy: { userId: string; name: string }; verifiedAt: string; note: string };
export type CopyLink = { adId: string; originalAdId: string; verifiedBy: { userId: string; name: string }; verifiedAt: string; note: string };
export type PlanGroup = { key: string; name: string; role: 'winners' | 'experiments'; campaignId: string | null; adSetId: string | null;
  budget: { level: 'adset'; type: 'lifetime' | 'daily'; amountMinor: number; currency: string } | null };
export type Plan = { label: string; groups: PlanGroup[] };
export type LibraryVersion = { format: string; assetId: string; versionId: string; libraryPath: string };
export type Decision = { adId: string; action: Action; rationale: string; variable: string | null; revisitOn: string | null; groupKey: string | null;
  decidedBy: { userId: string; name: string }; decidedAt: string; edited: boolean;
  objects: { adId: string; creativeId: string | null; adSetId: string; campaignId: string; libraryFolderId: string | null; libraryVersions: LibraryVersion[] };
  evidence: { hash: string; spend: number; formfills: number | null; signups: number | null; fit: number | null } };
export type Blocker = { kind: 'landing_page' | 'tracking' | 'identity' | 'budget' | 'settings'; severity: 'blocker' | 'note'; label: string; detail: string | null };
/** The team judges buyers by who gets through to the platform. Until that is reported, decisions rest on cost per signup and per formfill. */
export const BUYER_QUALITY = 'Buyer quality = got through to the platform · not reported yet';
export type Cost = { key: 'formfill' | 'signup' | 'identifiable' | 'fit'; label: string; denominator: string; count: number | null; value: number | null };
export type Candidate = {
  key: string; name: string; format: MetaAd['format']; status: string; delivering: boolean;
  ids: { adId: string; creativeId: string | null; adSetId: string; campaignId: string };
  adSetName: string; campaignName: string; campaignRole: ScopeCampaign['role'];
  preview: { thumbnailUrl: string | null; videoUrl: string | null };
  landingUrl: string | null; landingCheck: { status: number | null; ok: boolean } | null; audience: string;
  budget: { level: 'adset'; type: 'lifetime' | 'daily' | null; amountMinor: number | null; remainingMinor: number | null; sharedWithAdIds: string[]; endsAt: string | null; ended: boolean };
  identity: { status: 'verified' | 'unresolved'; evidence: string | null; folderId: string | null; folderName: string | null; versions: LibraryVersion[];
    suggestions: { folderId: string; name: string; kind: string }[]; task: string | null };
  copies: { adId: string; name: string; campaignName: string; status: string; evidence: string }[];
  copyOf: { adId: string; name: string; evidence: string } | null;
  metrics: { spend: number; impressions: number; clicks: number; formfills: number | null; signups: number | null; newContacts: number | null; identifiableNew: number | null;
    fit: number | null; notFit: number | null; unknownFit: number | null; activation: null };
  costs: Cost[]; rowSources: { delivery: Mode; quality: Mode | null };
  proposal: { action: Action; evidence: string[]; variable: string | null; revisitOn: string };
  evidenceHash: string; newEvidence: string[]; blockers: Blocker[]; eligibleForStaging: boolean;
};
export type PlannedAction = { id: string; type: 'add_to_group' | 'set_group_budget' | 'pause_ad' | 'retest_ad'; adId: string | null; groupKey: string | null; eligible: boolean; note: string | null };
export type Change = { adId: string | null; name: string; items: string[] };
export type ReviewState = {
  schemaVersion: 1; id: string; revision: number; key: ReviewKey; currency: string | null;
  cutoff: string | null; inputsHash: string; sources: SourceStatus[]; inputs: Inputs;
  candidates: Candidate[]; inventory: { adId: string; name: string; campaignName: string; adSetId: string; status: string; format: string }[];
  totals: { spend: number; formfills: number | null; signups: number | null; newContacts: number | null; identifiableNew: number | null; fit: number | null; unknownFit: number | null };
  unmatched: { signups: number; newContacts: number; unknownFit: number; reasons: Record<string, number>; otherAds: { adId: string; label: string; signups: number }[] } | null;
  activation: { counted: false; reason: string };
  plan: Plan; groups: { key: string; name: string; role: string; budget: PlanGroup['budget']; adSetId: string | null; adIds: string[]; remainingMinor: number | null; note: string | null }[];
  decisions: Decision[]; identities: Identity[]; copies: CopyLink[]; actions: PlannedAction[];
  changes: Change[]; changesSince: string | null;
  previous: { id: string; weekStart: string; decisions: { adId: string; name: string; action: Action; rationale: string; revisitOn: string | null }[] } | null;
};

const sortedScope = (scope: ScopeCampaign[]) => [...new Set(scope.map(s => s.id))].sort();
export const scopeKey = (scope: ScopeCampaign[]) => digest(sortedScope(scope)).slice(0, 16);
/** Identity is account + reporting week + campaign scope. Refreshing or reopening can never create a second review. */
export const reviewId = (key: Pick<ReviewKey, 'accountId' | 'weekStart' | 'scope'>) => `wr_${digest({ account: key.accountId, week: key.weekStart, scope: sortedScope(key.scope) }).slice(0, 24)}`;
/** The last completed Monday-to-Sunday week in the account timezone. */
export function reviewWeek(now: Date, timezone: string, weekStart?: string | null) {
  if (weekStart) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || new Date(`${weekStart}T12:00:00Z`).getUTCDay() !== 1) throw new Error('Week must be a Monday in YYYY-MM-DD form.');
    return { weekStart, weekEnd: shiftDay(weekStart, 6) };
  }
  const today = dateInZone(now, timezone); const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
  const start = shiftDay(today, -dow - 7);
  return { weekStart: start, weekEnd: shiftDay(start, 6) };
}
export function emptyReview(key: ReviewKey): ReviewState {
  return derive({ schemaVersion: 1, id: reviewId(key), revision: 0, key, currency: null, cutoff: null, inputsHash: '', sources: [],
    inputs: { meta: null, signups: null, library: null, pages: null }, candidates: [], inventory: [],
    totals: { spend: 0, formfills: null, signups: null, newContacts: null, identifiableNew: null, fit: null, unknownFit: null }, unmatched: null,
    activation: { counted: false, reason: '' }, plan: { label: '', groups: [] }, groups: [], decisions: [], identities: [], copies: [], actions: [], changes: [], changesSince: null, previous: null }, key.weekEnd + 'T00:00:00Z');
}

const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(t => t.length > 2 && !['test', 'text', 'video', 'image', 'static', 'motion', 'website', 'original', 'copy', '2026'].includes(t)));
const money = (n: number, currency: string | null) => `${currency === 'CAD' ? 'C$' : currency === 'USD' ? '$' : (currency || '') + ' '}${n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
const kindOf = (format: MetaAd['format']) => format === 'video' ? 'motion' : format === 'static' ? 'static' : null;
export function inputsHash(inputs: Inputs) {
  // Capture times are freshness, not evidence: identical reads must hash identically.
  const strip = (v: any) => v ? { ...v, asOf: undefined, lastSync: undefined } : null;
  return digest({ meta: strip(inputs.meta), signups: strip(inputs.signups), library: strip(inputs.library), pages: strip(inputs.pages) });
}

/** Rebuild every derived field from saved inputs, decisions and verified identities. `now` only decides whether an ad set has ended. */
export function derive(state: ReviewState, now: string): ReviewState {
  const { meta, signups, library, pages } = state.inputs; const currency = meta?.account.currency || state.currency;
  const roleOf = (campaignId: string) => state.key.scope.find(s => s.id === campaignId)?.role || 'source';
  const ads = meta?.ads || []; const adSets = new Map((meta?.adSets || []).map(s => [s.adSetId, s])); const campaigns = new Map((meta?.campaigns || []).map(c => [c.id, c]));
  const folders = new Map((library?.folders || []).map(f => [f.id, f]));
  const versionsOf = (f: LibraryFolder): LibraryVersion[] => f.renditions.map(r => ({ ...r, libraryPath: `/a/${r.assetId}?v=${r.versionId}` }));
  const spent = ads.filter(a => a.spend > 0);
  const medianOf = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
  const count = (ad: MetaAd) => signups?.byAd[ad.adId] || null;
  const medianCps = medianOf(spent.map(a => { const c = count(a); return c && c.signups > 0 ? a.spend / c.signups : NaN; }).filter(Number.isFinite));
  const medianCpf = medianOf(spent.map(a => a.formfills ? a.spend / a.formfills : NaN).filter(Number.isFinite));
  const medianSpend = medianOf(spent.map(a => a.spend)) || 0;
  const nextReview = shiftDay(state.key.weekEnd, 8);

  const candidates: Candidate[] = spent.map(ad => {
    const set = adSets.get(ad.adSetId); const c = count(ad); const quality = signups ? (c || { signups: 0, newContacts: 0, identifiableNew: 0, fit: 0, notFit: 0, unknownFit: 0 }) : null;
    const ended = !!set?.endTime && set.endTime <= now; const delivering = ad.status === 'ACTIVE' && !ended;
    const check = ad.landingUrl ? pages?.checks[ad.landingUrl] || null : null;
    // Identity. Only a publication receipt or a person's saved verification links a Library version. Names only ever suggest.
    const published = library?.published.find(p => p.adId === ad.adId); const saved = state.identities.find(i => i.adId === ad.adId);
    const folder = saved ? folders.get(saved.folderId) : published?.folderId ? folders.get(published.folderId) : undefined;
    const wanted = tokens(ad.name); const kind = kindOf(ad.format);
    const suggestions = [...folders.values()].filter(f => f.state === 'approved' && (!kind || f.kind === kind))
      .map(f => ({ f, score: [...tokens(f.name)].filter(t => wanted.has(t)).length })).filter(x => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, 3)
      .map(x => ({ folderId: x.f.id, name: x.f.name, kind: x.f.kind }));
    const verified = !!(saved && folder) || !!published;
    const identity: Candidate['identity'] = verified
      ? { status: 'verified', evidence: saved ? `Verified by ${saved.verifiedBy.name}` : 'Publication receipt', folderId: folder?.id || null, folderName: folder?.name || null,
        versions: saved && folder ? versionsOf(folder) : (published?.versions || []).map(v => ({ ...v, libraryPath: `/a/${v.assetId}?v=${v.versionId}` })), suggestions: [], task: null }
      : { status: 'unresolved', evidence: null, folderId: null, folderName: null, versions: [], suggestions, task: `Identify the Library version for Meta ad ${ad.adId}` };
    // Lineage. Identical Meta media or a person's saved link; never the name.
    // A video's fallback image can be shared across unrelated creatives, so a video only matches on its video.
    const sameMedia = (other: MetaAd) => (!!ad.creativeId && other.creativeId === ad.creativeId) || (other.format === ad.format && (ad.videoId ? other.videoId === ad.videoId : !!ad.imageHash && other.imageHash === ad.imageHash));
    const linked = ads.filter(o => o.adId !== ad.adId).map(o => ({ o, evidence: state.copies.some(l => (l.adId === o.adId && l.originalAdId === ad.adId) || (l.adId === ad.adId && l.originalAdId === o.adId)) ? 'Verified link' : sameMedia(o) ? 'Same Meta media' : null })).filter(x => x.evidence);
    const earlier = (o: MetaAd) => (o.createdTime || '') < (ad.createdTime || '');
    const original = linked.filter(x => earlier(x.o)).sort((a, b) => (a.o.createdTime || '').localeCompare(b.o.createdTime || ''))[0];
    const costs: Cost[] = [
      { key: 'formfill', label: 'Per formfill', denominator: `Meta-attributed ${meta?.formfill?.name || 'YokeFormfill'} events`, count: ad.formfills, value: ad.formfills ? round2(ad.spend / ad.formfills) : null },
      { key: 'signup', label: 'Per signup', denominator: 'Deduplicated tracker signups', count: quality?.signups ?? null, value: quality?.signups ? round2(ad.spend / quality.signups) : null },
      { key: 'identifiable', label: 'Per new contact', denominator: 'New identifiable contacts', count: quality?.identifiableNew ?? null, value: quality?.identifiableNew ? round2(ad.spend / quality.identifiableNew) : null },
    ];
    const cps = costs[1].value, cpf = costs[0].value; const evidence: string[] = [`${money(ad.spend, currency)} spend`];
    if (ad.formfills != null) evidence.push(`${ad.formfills} formfills`);
    if (quality) evidence.push(`${quality.signups} signups`);
    if (cps != null && medianCps != null) evidence.push(`${money(cps, currency)} per signup · median ${money(medianCps, currency)}`);
    else if (cpf != null && medianCpf != null) evidence.push(`${money(cpf, currency)} per formfill · median ${money(medianCpf, currency)}`);
    if (ended) evidence.push(`Ad set ended ${set!.endTime!.slice(0, 10)}`);
    const results = quality ? quality.signups : ad.formfills; const unit = quality ? cps : cpf; const median = quality ? medianCps : medianCpf;
    let action: Action;
    if (results == null) action = 'hold';
    else if (ad.spend < medianSpend * 0.5) action = 'hold';
    else if (results >= 3 && unit != null && median != null && unit <= median) action = 'promote';
    else if (results === 0) action = delivering ? 'pause' : 'let_expire';
    else if (unit != null && median != null && unit > median * 1.5) action = delivering ? 'pause' : 'let_expire';
    else action = ended ? 'retest' : 'hold';
    const variable = /lp test|new page|original page/i.test(`${ad.name} ${set?.name || ''}`) ? 'Landing page' : null;
    const metrics: Candidate['metrics'] = { spend: ad.spend, impressions: ad.impressions, clicks: ad.clicks, formfills: ad.formfills, signups: quality?.signups ?? null, newContacts: quality?.newContacts ?? null,
      identifiableNew: quality?.identifiableNew ?? null, fit: quality?.fit ?? null, notFit: quality?.notFit ?? null, unknownFit: quality?.unknownFit ?? null, activation: null };
    const evidenceHash = digest({ m: metrics, status: ad.status, ended, page: check?.ok ?? null }).slice(0, 16);
    return { key: ad.adId, name: ad.name, format: ad.format, status: ad.status, delivering,
      ids: { adId: ad.adId, creativeId: ad.creativeId, adSetId: ad.adSetId, campaignId: ad.campaignId },
      adSetName: set?.name || ad.adSetId, campaignName: campaigns.get(ad.campaignId)?.name || ad.campaignId, campaignRole: roleOf(ad.campaignId),
      preview: { thumbnailUrl: ad.thumbnailUrl, videoUrl: ad.videoUrl }, landingUrl: ad.landingUrl, landingCheck: check ? { status: check.status, ok: check.ok } : null,
      audience: set?.audience || 'Unknown', budget: { level: 'adset' as const, type: set?.budgetType || null, amountMinor: set?.budgetMinor ?? null, remainingMinor: set?.remainingMinor ?? null,
        sharedWithAdIds: ads.filter(o => o.adSetId === ad.adSetId && o.adId !== ad.adId).map(o => o.adId), endsAt: set?.endTime || null, ended },
      identity, copies: linked.filter(x => !earlier(x.o)).map(x => ({ adId: x.o.adId, name: x.o.name, campaignName: campaigns.get(x.o.campaignId)?.name || x.o.campaignId, status: x.o.status, evidence: x.evidence! })),
      copyOf: original ? { adId: original.o.adId, name: original.o.name, evidence: original.evidence! } : null,
      metrics, costs, rowSources: { delivery: meta!.mode, quality: signups?.mode || null },
      proposal: { action, evidence, variable, revisitOn: nextReview }, evidenceHash, newEvidence: [], blockers: [], eligibleForStaging: false };
  }).sort((a, b) => b.metrics.spend - a.metrics.spend);

  const byKey = new Map(candidates.map(c => [c.key, c]));
  const decisions = state.decisions.filter(d => byKey.has(d.adId) || !meta);
  const plan = state.plan.groups.length ? state.plan : defaultPlan(state.key, meta, currency);
  for (const c of candidates) {
    const d = decisions.find(x => x.adId === c.key); const action = d?.action || c.proposal.action; const group = plan.groups.find(g => g.key === d?.groupKey);
    if (d && d.evidence.hash !== c.evidenceHash) {
      const delta = (label: string, before: number | null, after: number | null, fmt = (n: number) => String(n)) => { if (before !== after && after != null) c.newEvidence.push(`${label} ${before == null ? '—' : fmt(before)} → ${fmt(after)}`); };
      delta('Spend', d.evidence.spend, c.metrics.spend, n => money(n, currency)); delta('Formfills', d.evidence.formfills, c.metrics.formfills); delta('Signups', d.evidence.signups, c.metrics.signups); delta('Fit', d.evidence.fit, c.metrics.fit);
      if (!c.newEvidence.length) c.newEvidence.push('Status or page changed');
    }
    // Blockers appear only where they change the proposed or accepted action.
    if (RUNS_NEXT.includes(action)) {
      if (c.identity.status === 'unresolved') c.blockers.push({ kind: 'identity', severity: 'blocker', label: 'Needs identification', detail: c.identity.task });
      if (c.landingUrl && c.landingCheck && !c.landingCheck.ok) c.blockers.push({ kind: 'landing_page', severity: 'blocker', label: `Landing page ${c.landingCheck.status ?? 'unreachable'}`, detail: c.landingUrl });
      if (!c.landingUrl) c.blockers.push({ kind: 'landing_page', severity: 'blocker', label: 'No landing URL', detail: null });
      if (meta && !meta.formfill) c.blockers.push({ kind: 'tracking', severity: 'blocker', label: 'Formfill event not identified', detail: null });
      const source = adSets.get(c.ids.adSetId); const target = group?.adSetId ? adSets.get(group.adSetId) : null;
      if (target && source && target.audience !== source.audience) c.blockers.push({ kind: 'settings', severity: 'note', label: 'Audience differs', detail: `${source.audience} → ${target.audience}` });
      if (target?.endTime && target.endTime <= now) c.blockers.push({ kind: 'settings', severity: 'blocker', label: 'Target ad set ended', detail: target.endTime });
    }
    c.eligibleForStaging = !!d && !c.blockers.some(b => b.severity === 'blocker') && (c.identity.status === 'verified' || !RUNS_NEXT.includes(action));
  }
  const groups = plan.groups.map(g => {
    const adIds = decisions.filter(d => d.groupKey === g.key && RUNS_NEXT.includes(d.action)).map(d => d.adId); const live = g.adSetId ? adSets.get(g.adSetId) : null;
    return { key: g.key, name: g.name, role: g.role, budget: g.budget, adSetId: g.adSetId, adIds, remainingMinor: live?.remainingMinor ?? null,
      note: g.budget && live?.budgetMinor != null && live.budgetMinor !== g.budget.amountMinor ? `Meta ad set budget ${money(live.budgetMinor / 100, currency)}` : null };
  });
  // Exact objects a later release could stage. Keyed by object, so replays and refreshes cannot duplicate one.
  const actions = new Map<string, PlannedAction>();
  const add = (a: Omit<PlannedAction, 'id'>) => { const id = `wa_${digest({ review: state.id, type: a.type, ad: a.adId, group: a.groupKey }).slice(0, 20)}`; actions.set(id, { id, ...a }); };
  for (const d of decisions) {
    const c = byKey.get(d.adId); if (!c) continue;
    if (d.action === 'promote' || d.action === 'keep_benchmark') { if (d.groupKey) add({ type: 'add_to_group', adId: d.adId, groupKey: d.groupKey, eligible: c.eligibleForStaging, note: c.eligibleForStaging ? null : c.blockers.find(b => b.severity === 'blocker')?.label || 'Not ready' }); }
    else if (d.action === 'retest') add({ type: 'retest_ad', adId: d.adId, groupKey: d.groupKey, eligible: c.eligibleForStaging, note: null });
    else if (d.action === 'pause' && c.delivering) add({ type: 'pause_ad', adId: d.adId, groupKey: null, eligible: true, note: null });
    // let_expire, hold, and pause on an ad that already stopped need no platform change.
  }
  for (const g of groups) if (g.budget && g.adIds.length) add({ type: 'set_group_budget', adId: null, groupKey: g.key, eligible: true, note: `${money(g.budget.amountMinor / 100, g.budget.currency)} ${g.budget.type} · ad set · shared by ${g.adIds.length}` });

  const sum = (pick: (c: Candidate) => number | null) => candidates.some(c => pick(c) != null) ? candidates.reduce((n, c) => n + (pick(c) || 0), 0) : null;
  const inScope = new Set(ads.map(a => a.adId)); const spentIds = new Set(spent.map(a => a.adId));
  const others = signups ? Object.entries(signups.byAd).filter(([id]) => !spentIds.has(id)).map(([adId, v]) => ({ adId, label: v.label, signups: v.signups, known: inScope.has(adId) })) : [];
  return { ...state, currency, candidates, plan, groups, decisions, actions: [...actions.values()],
    inventory: ads.filter(a => !(a.spend > 0)).map(a => ({ adId: a.adId, name: a.name, campaignName: campaigns.get(a.campaignId)?.name || a.campaignId, adSetId: a.adSetId, status: a.status, format: a.format })),
    totals: { spend: round2(candidates.reduce((n, c) => n + c.metrics.spend, 0)), formfills: sum(c => c.metrics.formfills), signups: sum(c => c.metrics.signups), newContacts: sum(c => c.metrics.newContacts),
      identifiableNew: sum(c => c.metrics.identifiableNew), fit: sum(c => c.metrics.fit), unknownFit: sum(c => c.metrics.unknownFit) },
    unmatched: signups ? { signups: signups.unmatched.signups, newContacts: signups.unmatched.newContacts, unknownFit: signups.unmatched.unknownFit, reasons: signups.unmatched.reasons,
      otherAds: others.map(o => ({ adId: o.adId, label: o.label, signups: o.signups })) } : null,
    activation: { counted: false, reason: BUYER_QUALITY } };
}

export function defaultPlan(key: ReviewKey, meta: MetaInput | null, currency: string | null): Plan {
  const groups: PlanGroup[] = [];
  for (const role of ['winners', 'experiments'] as const) for (const s of key.scope.filter(x => x.role === role)) {
    const sets = (meta?.adSets || []).filter(a => a.campaignId === s.id); const only = role === 'winners' && sets.length === 1 ? sets[0] : null;
    groups.push({ key: role === 'winners' ? 'winners' : 'experiments', name: role === 'winners' ? 'Winners' : 'Experiments', role, campaignId: s.id, adSetId: only?.adSetId || null,
      budget: only?.budgetMinor && only.budgetType ? { level: 'adset' as const, type: only.budgetType, amountMinor: only.budgetMinor, currency: currency || 'CAD' } : null });
  }
  return { label: `Flight after ${key.weekEnd}`, groups: groups.filter((g, i) => groups.findIndex(x => x.key === g.key) === i) };
}

/** What moved between two saved input snapshots, in the words a reviewer scans for. */
export function diffInputs(before: Inputs, after: Inputs, currency: string | null): Change[] {
  const out: Change[] = []; const prior = new Map((before.meta?.ads || []).map(a => [a.adId, a]));
  if (!before.meta && !before.signups) return out;
  for (const ad of after.meta?.ads || []) {
    const was = prior.get(ad.adId); const items: string[] = [];
    if (!was) { if (ad.spend > 0) items.push('New in scope'); }
    else {
      if (round2(ad.spend - was.spend) !== 0) items.push(`Spend ${ad.spend > was.spend ? '+' : '−'}${money(Math.abs(round2(ad.spend - was.spend)), currency)}`);
      if ((ad.formfills ?? 0) !== (was.formfills ?? 0)) items.push(`Formfills ${was.formfills ?? '—'} → ${ad.formfills ?? '—'}`);
      if (ad.status !== was.status) items.push(`${was.status} → ${ad.status}`);
    }
    const a = after.signups?.byAd[ad.adId]?.signups ?? null, b = before.signups?.byAd[ad.adId]?.signups ?? null;
    if (after.signups && before.signups && (a ?? 0) !== (b ?? 0)) items.push(`Signups ${b ?? 0} → ${a ?? 0}`);
    const pa = ad.landingUrl ? after.pages?.checks[ad.landingUrl] : null, pb = ad.landingUrl ? before.pages?.checks[ad.landingUrl] : null;
    if (pa && (pb ? pa.status !== pb.status : !pa.ok)) items.push(`Page ${pb ? pb.status ?? 'unreachable' : 'unchecked'} → ${pa.status ?? 'unreachable'}`);
    if (items.length) out.push({ adId: ad.adId, name: ad.name, items });
  }
  const ends = new Map((before.meta?.adSets || []).map(s => [s.adSetId, s.endTime]));
  for (const s of after.meta?.adSets || []) if (ends.has(s.adSetId) && ends.get(s.adSetId) !== s.endTime) out.push({ adId: null, name: s.name, items: [`End ${ends.get(s.adSetId)?.slice(0, 10) ?? '—'} → ${s.endTime?.slice(0, 10) ?? '—'}`] });
  if (before.signups && after.signups && before.signups.unmatched.signups !== after.signups.unmatched.signups) out.push({ adId: null, name: 'Unmatched signups', items: [`${before.signups.unmatched.signups} → ${after.signups.unmatched.signups}`] });
  return out;
}

/** One compact packet for Claude: what is left to decide, what is already decided, and how fresh each input is. */
export function compact(state: ReviewState, appUrl: string, checkedAt: string | null) {
  const decided = new Map(state.decisions.map(d => [d.adId, d]));
  // Drop nulls and empty lists so the packet stays small enough to read in one turn.
  const lean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))) as Partial<T>;
  const row = (c: Candidate) => lean({ adId: c.key, name: c.name, format: c.format, creativeId: c.ids.creativeId, adSetId: c.ids.adSetId, status: c.status, adSetEnded: c.budget.ended,
    spend: c.metrics.spend, formfills: c.metrics.formfills, signups: c.metrics.signups, newIdentifiable: c.metrics.identifiableNew,
    costPerSignup: c.costs[1].value, costPerFormfill: c.costs[0].value, landingUrl: c.landingUrl,
    identity: c.identity.status === 'verified' ? { status: 'verified', folder: c.identity.folderName, versions: c.identity.versions.map(v => v.versionId) } : { status: 'unresolved', nameMatches: c.identity.suggestions.map(s => s.folderId) },
    copyOf: c.copyOf?.adId || null, copies: c.copies.map(x => x.adId), fixture: c.rowSources.delivery === 'fixture' || c.rowSources.quality === 'fixture' ? true : null,
    blockers: c.blockers.map(b => b.detail && b.kind !== 'identity' ? `${b.label}: ${b.detail}` : b.label), stageable: c.eligibleForStaging });
  return {
    reviewId: state.id, revision: state.revision, week: `${state.key.weekStart}..${state.key.weekEnd}`, timezone: state.key.timezone, accountId: state.key.accountId, scope: state.key.scope,
    currency: state.currency, cutoff: state.cutoff, checkedAt, appUrl: `${appUrl.replace(/\/$/, '')}/review?week=${state.key.weekStart}`,
    sources: state.sources.map(s => ({ source: s.label, mode: s.mode, status: s.status, asOf: s.asOf, detail: s.detail, error: s.error })),
    totals: { ...state.totals, fit: undefined, unknownFit: undefined }, buyerQuality: BUYER_QUALITY, activation: state.activation, costDenominators: Object.fromEntries((state.candidates[0]?.costs || []).map(c => [c.label, c.denominator])),
    remaining: state.candidates.filter(c => !decided.has(c.key)).map(c => ({ ...row(c), proposed: { action: c.proposal.action, evidence: c.proposal.evidence, variable: c.proposal.variable, revisitOn: c.proposal.revisitOn } })),
    decided: state.candidates.filter(c => decided.has(c.key)).map(c => { const d = decided.get(c.key)!; return { ...row(c), decision: { action: d.action, rationale: d.rationale, variable: d.variable, revisitOn: d.revisitOn, group: d.groupKey, by: d.decidedBy.name, at: d.decidedAt, objects: d.objects }, newEvidence: c.newEvidence }; }),
    plan: { label: state.plan.label, groups: state.groups.map(g => ({ key: g.key, name: g.name, budget: g.budget ? { ...g.budget, note: 'One shared budget at the ad-set level' } : null, adSetId: g.adSetId, adIds: g.adIds, note: g.note })) },
    brief: (state as any).brief ? { writtenAt: (state as any).brief.writtenAt, by: (state as any).brief.writtenBy.name, analysis: (state as any).brief.analysis,
      proposals: (state as any).brief.proposals.map((p: any) => lean({ id: p.id, kind: p.kind, verb: p.verb, target: p.target, why: p.why, expect: p.expect, check: p.check, checkOn: p.checkOn,
        adIds: p.adIds, adSetId: p.adSetId, budget: p.budget, live: p.live, choice: p.choice, changed: p.changed || null, locked: !!p.lockedAt, source: p.source })) } : null,
    workOrders: ((state as any).workOrders || []).map((w: any) => lean({ id: w.id, agent: w.agent, title: w.title, target: w.target, status: w.status, live: w.live, dueOn: w.dueOn, result: w.result })),
    plannedActions: state.actions, unmatchedSignups: state.unmatched, changesSinceLastReview: { since: state.changesSince, changes: state.changes }, previousWeek: state.previous,
    instructions: 'Buyer quality is who gets through to the platform, which is not reported yet: never label a signup or an ad fit or not fit, and do not infer quality from self-reported role or enrichment. Rank on cost per signup and per formfill, and say quality is pending. If `brief` is set, lead with its analysis and proposals: that is the week\'s decision. Change, add or drop a proposal with weekly_review_align when the person asks, and record approve or skip only when the person states it. Live changes are authorized by a person in the app, never through Claude. Otherwise summarize `remaining` first. Save a choice only when the person states it, with weekly_review_save and this revision. A name never identifies an ad: use adId. Rows marked fixture come from a saved snapshot, not a live read. This review reports and saves decisions; it cannot change spend or delivery.',
  };
}
