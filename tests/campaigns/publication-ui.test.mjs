import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {readFileSync,writeFileSync} from 'node:fs';
import {load} from './load.mjs';
import {setup,admin} from './publication.fixture.mjs';
const Panel=load('src/components/campaigns/PublicationPanel.tsx').default;
const authorization={id:'00000000-0000-4000-8000-000000000003',mode:'publish_paused',expiresAt:new Date(Date.now()+3600_000).toISOString()};
async function screen(run) {
  const env=await setup();const initial=await env.pub(admin,'GET',[]);
  const state={...initial,connection:{configured:true,enabled:true,operationallyVerified:false}};
  const dom=new JSDOM('<div id="root"></div>',{url:'https://studio.example.test'});
  const before={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch};
  globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const root=createRoot(document.getElementById('root')),el=document.getElementById('root'),calls=[];
  const reply=d=>new Response(JSON.stringify(d),{headers:{'Content-Type':'application/json'}});
  const mocked={failAuthorizationOnce:false,unknown:false};
  globalThis.fetch=async(url,opts={})=>{
    calls.push({url:String(url),method:opts.method||'GET',body:opts.body?JSON.parse(opts.body):null});
    if(!opts.method||opts.method==='GET')return reply(state);
    if(String(url).endsWith('/authorize')){
      state.authorization=authorization;state.sourceRevision=4;
      if(mocked.failAuthorizationOnce){mocked.failAuthorizationOnce=false;throw new Error('Response lost');}
      return reply({authorization,revision:4});
    }
    if(mocked.unknown){state.operations=[{id:'yp_fixture',kind:'ad',status:'unknown'}];return reply({status:'needs_reconciliation',detail:'Existing effect needs reconciliation.'});}
    state.lastVerification={created_at:new Date().toISOString(),evidence:{matches:true,observedAt:new Date().toISOString(),campaignId:'1234567890',ads:[{adId:'2222222222'}],differences:[]}};
    return reply({status:'published_paused',detail:'Verified with delivery OFF.'});
  };
  const render=over=>act(async()=>root.render(React.createElement(Panel,{campaignId:env.id,revision:3,canApprove:true,canRun:true,...over})));
  const button=text=>[...el.querySelectorAll('button')].find(b=>b.textContent===text);
  const click=async text=>{assert.ok(button(text),text);await act(async()=>{button(text).click();await new Promise(r=>setTimeout(r,20));});};
  try{await render();await run({state,initial,el,calls,mocked,render,button,click});}
  finally{await act(async()=>root.unmount());dom.window.close();Object.assign(globalThis,before);delete globalThis.IS_REACT_ACT_ENVIRONMENT;await env.db.close();}
}

test('publication screen shows exact success criteria and requires a deliberate delivery-OFF action',async()=>screen(async({initial,el,calls,click})=>{
  assert.match(el.textContent,/qualified signup.*target 39/);assert.match(el.textContent,/Personally builds GTM workflows/);
  assert.match(el.textContent,/Meta account 123456789/);assert.match(el.textContent,/2 ads.*4 exact media renditions/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0,'opening the screen cannot authorize or publish');
  await click('Publish in Meta with delivery OFF');
  const auth=calls.find(c=>c.url.endsWith('/authorize'));
  assert.equal(auth.body.fingerprint,initial.fingerprint);assert.equal(auth.body.expectedRevision,3);assert.equal(auth.body.personConfirmed,true);
  assert.equal(calls.filter(c=>c.url.endsWith('/run')).length,1);assert.equal(calls.find(c=>c.url.endsWith('/run')).body.authorizationId,authorization.id);
  assert.match(el.textContent,/Last verified with delivery OFF/);assert.equal([...el.querySelectorAll('button')].some(b=>/activate/i.test(b.textContent)),false);
  if(process.env.PUBLICATION_PREVIEW_HTML)writeFileSync(process.env.PUBLICATION_PREVIEW_HTML,'<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Publication fixture</title><style>'+readFileSync(new URL('../../src/app/globals.css',import.meta.url),'utf8')+'</style><body><main class="wrap"><p>LOCAL FIXTURE · no live Meta writes</p>'+el.innerHTML+'</main></body></html>');
}));

test('viewer and disconnected publication states cannot authorize a campaign',async()=>screen(async({state,el,calls,render,button})=>{
  await render({canApprove:false,canRun:false});assert.equal(button('Publish in Meta with delivery OFF'),undefined);
  state.connection={configured:false,enabled:false,operationallyVerified:false};
  await render({canApprove:true,revision:4});
  assert.equal(button('Publish in Meta with delivery OFF').disabled,true);assert.match(el.textContent,/not connected or enabled/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
}));

test('review screen shows the exact named event, sales objective, Advantage setting and attribution',async()=>screen(async({state,el,calls,render})=>{
  Object.assign(state.plan.profile,{objective:'OUTCOME_SALES',customEventType:'OTHER',customEventName:'YokeFormfill',
    attribution:[{event_type:'CLICK_THROUGH',window_days:7},{event_type:'VIEW_THROUGH',window_days:1},{event_type:'ENGAGED_VIDEO_VIEW',window_days:1}]});
  state.plan.profile.audience.advantageAudience=true;
  await render({revision:4});
  assert.match(el.textContent,/Objective: sales/);assert.match(el.textContent,/website YokeFormfill events/);
  assert.match(el.textContent,/Advantage audience ON/);assert.match(el.textContent,/suggested ages/);
  assert.match(el.textContent,/1-day engaged video view/);assert.doesNotMatch(el.textContent,/audience expansion OFF/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
}));

test('lost authorization response resumes the saved grant without another authorization or a replacement campaign',async()=>screen(async({mocked,calls,click})=>{
  mocked.failAuthorizationOnce=true;
  await click('Publish in Meta with delivery OFF');
  assert.equal(calls.filter(c=>c.url.endsWith('/authorize')).length,1);
  await click('Resume or verify saved publication');
  assert.equal(calls.filter(c=>c.url.endsWith('/authorize')).length,1);
  assert.equal(calls.filter(c=>c.url.endsWith('/run')).length,1);
}));

test('an old automatic placement plan stays blocked despite cropping acceptance and sampled preview evidence',async()=>screen(async({state,el,calls,render,button})=>{
  state.plan.profile.placementMode='automatic';state.plan.profile.placements=[];
  state.plan.profile.automaticPlacements={acceptProviderCropping:true,renderingReviewRef:'Fixture explicit rendering review',
    static:{defaultFormat:'feed45',overrides:[],previewFormats:['MOBILE_FEED_STANDARD']},motion:null};
  state.lastVerification={evidence:{matches:true,observedAt:new Date().toISOString(),campaignId:'1234567890',differences:[],ads:[],previewCoverage:'reviewed_sample'}};
  await render({revision:4});
  assert.match(el.textContent,/Automatic placements are blocked/);
  assert.match(el.textContent,/Cropping acceptance and sampled previews cannot satisfy this gate/);
  assert.equal(button('Publish in Meta with delivery OFF').disabled,true);
  assert.match(el.textContent,/Review other eligible placements in Ads Manager before activation/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
}));

test('unknown operation stops automatic continuation and directs the approver to reconciliation',async()=>screen(async({mocked,el,calls,button,click})=>{
  mocked.unknown=true;await click('Publish in Meta with delivery OFF');
  assert.equal(calls.filter(c=>c.url.endsWith('/run')).length,1);
  assert.match(el.textContent,/approver must reconcile/);assert.equal(button('Resume or verify saved publication').disabled,true);
}));
