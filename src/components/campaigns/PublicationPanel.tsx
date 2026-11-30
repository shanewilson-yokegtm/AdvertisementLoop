'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { compilePublication } from '@/lib/campaigns/publication';
import type { PublicationAuthorization } from '@/lib/campaigns/publication-contracts';

type View = ReturnType<typeof compilePublication> & {
  authorization: PublicationAuthorization | null;
  connection: {configured:boolean;enabled:boolean;operationallyVerified:boolean};
  operations: {id:string;kind:string;status:string;provider_id:string|null}[];
  lastVerification: {created_at:string;evidence:{matches:boolean;observedAt:string;campaignId:string;differences:string[];ads:{adId:string}[];previewCoverage?:string}} | null;
};
type Props = {campaignId:string;revision:number;canApprove:boolean;canRun:boolean;onRefresh?:()=>Promise<void>|void};
const label = (s:string) => s.replaceAll('_',' ');
const dateLabel = (s:string,zone:string|null) => new Date(s).toLocaleString(undefined,{timeZone:zone||undefined,dateStyle:'medium',timeStyle:'short'});
export default function PublicationPanel(p:Props) {
  const [view,setView]=useState<View|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[status,setStatus]=useState('');
  const alive=useRef(true),cancelled=useRef(false),running=useRef(false),controller=useRef<AbortController|null>(null);
  const pendingAuthorization=useRef<{expectedRevision:number;fingerprint:string;requestKey:string;personConfirmed:true}|null>(null);
  const base=`/api/campaigns/${encodeURIComponent(p.campaignId)}/publication`;
  const load=useCallback(async(signal?:AbortSignal)=>{
    const r=await fetch(base,{cache:'no-store',signal});const d=await r.json();
    if(!r.ok)throw new Error(d.message||'Publication details are unavailable.');
    if(alive.current)setView(d);return d as View;
  },[base]);
  useEffect(()=>{
    alive.current=true;const c=new AbortController();setError('');
    load(c.signal).catch(e=>{if(alive.current&&e.name!=='AbortError')setError(e.message);});
    return()=>{alive.current=false;cancelled.current=true;c.abort();controller.current?.abort();};
  },[load,p.revision]);
  async function post(action:string,body:unknown) {
    controller.current=new AbortController();
    const r=await fetch(base+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.current.signal});
    const data=await r.json();
    if(!r.ok)throw new Error(data.message||'The request could not be confirmed. Reload the saved progress before continuing.');
    return data;
  }
  async function start(authorize:boolean) {
    if(running.current||!view||view.plan?.profile.placementMode!=='explicit')return;
    running.current=true;cancelled.current=false;setBusy(true);setError('');
    try {
      let authorization=view.authorization;
      if(authorize) {
        if(!view.ready||!view.fingerprint||!p.canApprove)return;
        pendingAuthorization.current ||= {expectedRevision:view.sourceRevision,fingerprint:view.fingerprint,requestKey:crypto.randomUUID(),personConfirmed:true};
        setStatus('Authorizing the reviewed campaign with delivery OFF…');
        const saved=await post('authorize',pendingAuthorization.current);authorization=saved.authorization;pendingAuthorization.current=null;
      }
      if(!authorization)return;
      while(alive.current&&!cancelled.current) {
        setStatus('Preparing and checking the campaign in Meta. Saved progress will be kept.');
        const result=await post('run',{authorizationId:authorization.id});
        if(!alive.current||cancelled.current)break;
        setStatus(result.detail||result.blockers?.join(' ')||label(result.status));
        await load();
        if(!['in_progress','waiting_for_media'].includes(result.status))break;
        await new Promise(resolve=>setTimeout(resolve,result.status==='waiting_for_media'?10_000:500));
      }
    } catch(e) {
      if(alive.current&&!cancelled.current)setError(e instanceof Error?e.message:'Publication could not be confirmed. Reload the saved progress.');
    } finally {
      running.current=false;
      if(alive.current){setBusy(false);try{await load();await p.onRefresh?.();}catch{setError('The latest progress could not be loaded. Reload before another action.');}}
    }
  }
  const plan=view?.plan,grant=view?.authorization;
  const supportedPlacements=plan?.profile.placementMode==='explicit';
  const expired=!!grant&&Date.parse(grant.expiresAt)<=Date.now();
  const unresolved=view?.operations.some(o=>o.status==='unknown');
  const failed=view?.operations.some(o=>o.status==='failed');
  const last=view?.lastVerification?.evidence;
  const window=plan?.measurement.evaluationWindow;
  return <section aria-label="Meta publication">
    <h2>Publish with delivery OFF</h2>
    <p>This creates the reviewed campaign in Meta with the campaign, ad sets and ads switched OFF. Activation is a separate action and is unavailable here.</p>
    {error?<p role="alert">{error}</p>:null}
    {!view&&!error?<p role="status">Loading the saved campaign and publication checks…</p>:null}
    {view?<>
      {plan?<article className="campaign-memo">
        <h3>{plan.campaignLabel}</h3>
        <p>{plan.ads.length} ads · {plan.ads.reduce((n,a)=>n+a.media.length,0)} exact media renditions · {plan.countries.join(', ')}</p>
        <p>{plan.budget?`${plan.budget.currency} ${(plan.budget.amountMinor/100).toFixed(2)} ${plan.budget.type}`:'Budget unresolved'} · {plan.audienceDefinition}</p>
        <p>Total spending ceiling: {plan.budget?.ceilingMinor?`${plan.budget.currency} ${(plan.budget.ceilingMinor/100).toFixed(2)}`:'Unconfirmed; delivery remains OFF'}</p>
        <p>Meta account {plan.profile.accountId} · Page {plan.profile.pageId}{plan.profile.instagramUserId?` · Instagram ${plan.profile.instagramUserId}`:''}</p>
        <p>Targeting: {plan.profile.audience.individualSettings?'reviewed ages':plan.profile.audience.advantageAudience?'suggested ages':'ages'} {plan.profile.audience.ageMin}–{plan.profile.audience.ageMax} · {plan.profile.audience.customAudienceIds.length} included audiences · {plan.profile.audience.excludedAudienceIds.length} excluded audiences · {plan.profile.audience.interestIds.length} selected interests · Advantage audience {plan.profile.audience.advantageAudience?'ON':'OFF'}.</p>
        {plan.profile.audience.individualSettings?<p>The saved plan includes individual Advantage audience controls for age and gender.</p>:null}
        {!plan.profile.audience.customAudienceIds.length&&!plan.profile.audience.interestIds.length?<p>Delivery uses broad targeting{plan.profile.audience.advantageAudience?' with Advantage audience expansion':''}. The qualification rule below determines which results count.</p>:null}
        <p>Objective: {label(plan.profile.objective.replace('OUTCOME_','')).toLowerCase()} · Delivery optimization: {plan.profile.optimizationGoal==='LANDING_PAGE_VIEWS'?'landing-page views':`website ${plan.profile.customEventName||label(plan.profile.customEventType||'custom conversion').toLowerCase()} events`}</p>
        <p>Attribution: {plan.profile.attribution.map(a=>`${a.window_days}-day ${label(a.event_type).toLowerCase()}`).join(' · ')}</p>
        {plan.profile.placementMode==='automatic'?<>
          <p role="status"><strong>Automatic placements are blocked.</strong> Choose supported placements with a correctly sized asset for every surface. Cropping acceptance and sampled previews cannot satisfy this gate.</p>
        </>:<p>Placements: {plan.profile.placements.map(x=>`${x.platform} ${x.position} → ${x.format}`).join(' · ')}</p>}
        <p>Spending window: {plan.schedule.startsAt?dateLabel(plan.schedule.startsAt,plan.schedule.timezone):'Start unconfirmed'} to {plan.schedule.spendEndsAt?dateLabel(plan.schedule.spendEndsAt,plan.schedule.timezone):'end unconfirmed'}{plan.schedule.timezone?` · ${plan.schedule.timezone}`:''}</p>
        <p><strong>Success measure:</strong> {label(plan.measurement.primaryMeasure)} · target {plan.measurement.target??'Establish a baseline'}</p>
        <p><strong>Who qualifies:</strong> {plan.measurement.qualificationRule}</p>
        <p><strong>Evaluation:</strong> {window&&'durationDays' in window?`${window.durationDays} days after first delivery`:
          window&&'startsAt' in window?`${dateLabel(window.startsAt,window.timezone)} to ${dateLabel(window.endsAt,window.timezone)}`:'Unresolved'}{window?` · ${window.timezone}`:''}</p>
        <details><summary>Review exact creative, copy and destinations</summary>
          {plan.ads.map(ad=><article key={ad.key} className="campaign-memo"><h4>{ad.label}</h4><p>{ad.primaryText}</p><p>{ad.headline} · {ad.cta}</p>
            {ad.creativePackageId?<p>Complete approved asset folder verified.</p>:<p>Complete approved asset folder required.</p>}
            <a href={ad.destination} target="_blank" rel="noreferrer">{ad.destination}</a>
            <ul>{ad.media.map(m=><li key={m.versionId}><a href={`/a/${encodeURIComponent(m.assetId)}?v=${encodeURIComponent(m.versionId)}`}>{m.format} · {m.versionId}</a></li>)}</ul>
          </article>)}
        </details>
      </article>:null}
      {view.blockers.length?<div role="status"><h3>Resolve before publishing</h3><ul>{view.blockers.map(b=><li key={b}>{b}</li>)}</ul><p>Continue this campaign in Campaign Builder to resolve the saved decisions and settings.</p></div>:null}
      {!view.connection.configured||!view.connection.enabled?<p role="status">Meta publishing is not connected or enabled. The campaign can still be prepared and reviewed.</p>:null}
      {view.activationChecks.length?<details><summary>Checks still needed before any future activation</summary><ul>{view.activationChecks.map(i=><li key={i.id}>{i.message}</li>)}</ul></details>:null}
      {last?<article className="campaign-memo"><h3>{last.matches?'Last verified with delivery OFF':'Last verification found differences'}</h3>
        <p>Checked {new Date(last.observedAt).toLocaleString()}. This is a saved observation.</p>
        {last.previewCoverage==='reviewed_sample'?<p>Automatic placement verification checked the saved preview sample. Review other eligible placements in Ads Manager before activation.</p>:null}
        {!last.matches&&last.differences.length?<details><summary>Verification differences</summary><ul>{last.differences.map(d=><li key={d}>{d}</li>)}</ul></details>:null}
        {last.matches?<a target="_blank" rel="noreferrer" href={`https://www.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(plan?.profile.accountId||'')}&selected_campaign_ids=${encodeURIComponent(last.campaignId)}`}>View campaign in Meta</a>:null}
      </article>:null}
      {view.operations.length?<p>{view.operations.filter(o=>o.status==='succeeded').length} saved operations · {view.operations.length} recorded. Progress survives closing this page.</p>:null}
      {unresolved?<p role="status">An operation has an unknown result. An approver must reconcile its existing Meta object in Campaign Builder before continuing. Do not create a replacement.</p>:null}
      {failed?<p role="status">A saved operation failed. Review its recorded result in Campaign Builder before continuing.</p>:null}
      {status?<p role="status" aria-live="polite">{status}</p>:null}
      <div className="row">
        {!grant||expired?p.canApprove?<button className="btn primary" disabled={busy||!view.ready||!supportedPlacements||!view.connection.configured||!view.connection.enabled||!!unresolved||!!failed} onClick={()=>start(true)}>{expired?'Renew authorization and resume with delivery OFF':'Publish in Meta with delivery OFF'}</button>:<p>An approver must authorize publication of this exact plan.</p>:
          p.canRun?<button className="btn primary" disabled={busy||!view.ready||!supportedPlacements||!view.connection.enabled||!!unresolved||!!failed} onClick={()=>start(false)}>Resume or verify saved publication</button>:null}
        <button className="btn" disabled={busy} onClick={()=>{setError('');load().catch(e=>setError(e.message));}}>Refresh checks</button>
        {busy?<button className="btn" onClick={()=>{cancelled.current=true;controller.current?.abort();setStatus('Progress checking stopped. Saved objects remain unchanged; resume the saved publication when ready.');}}>Stop checking</button>:null}
      </div>
    </>:null}
  </section>;
}
