import test from 'node:test';
import assert from 'node:assert/strict';
import { setup,fakeMeta,creator,admin,viewer,profile } from './publication.fixture.mjs';
import { load } from './load.mjs';
const { hostingHash }=load('src/lib/campaigns/hosting.ts');
const { metaPublicationGraph,publicationConfig,adsetPayload,creativePayload,publicationOperationKey,MetaPublicationError }=load('src/lib/server/meta-publication.ts');
const { metaPublicationProfileSchema }=load('src/lib/campaigns/publication-contracts.ts');
const { publishPaused }=load('src/lib/server/campaign-publication.ts');

const v3Profile={...profile,objective:'OUTCOME_SALES',instagramUserId:'222222222',customEventType:'OTHER',customEventName:'YokeFormfill',smartPseEnabled:false,
  attribution:[{event_type:'CLICK_THROUGH',window_days:7},{event_type:'VIEW_THROUGH',window_days:1},{event_type:'ENGAGED_VIDEO_VIEW',window_days:1}],
  audience:{...profile.audience,ageMin:25,advantageAudience:true,geoLocationTypes:['frequently_in','home','recent'],excludedAudienceIds:['23860669544430335']},
  placements:['facebook','instagram'].flatMap(platform=>['feed','story','reels'].map(position=>({platform,position,format:position==='feed'?'feed45':'vertical'})))};

test('V3 sales publication preserves named event, Advantage controls, exclusions, placements and three attribution windows through restart and readback',async()=>{
  const env=await setup({countries:['US','CA']});try{
    await env.send(admin,3,'save-v3-controls',{type:'save_publication_profile',profile:v3Profile});
    const p=await env.pub(admin,'GET',[]);assert.equal(p.ready,true);assert.equal(p.plan.compilerVersion,'meta-paused-v5');
    const a=await env.pub(admin,'POST',['authorize'],{expectedRevision:p.sourceRevision,requestKey:'authorize-v3-controls',fingerprint:p.fingerprint,personConfirmed:true});
    const meta=fakeMeta({page:{instagram_business_account:{id:v3Profile.instagramUserId}}});
    assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:2})).status,'in_progress');
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(out.status,'published_paused');assert.equal(out.previewRefs.length,12);
    assert.equal(meta.writes().filter(x=>x.path.endsWith('/campaigns')).length,1);
    assert.equal(meta.writes().find(x=>x.path.endsWith('/campaigns')).params.objective,'OUTCOME_SALES');
    const adset=meta.writes().find(x=>x.path.endsWith('/adsets')).params;
    assert.deepEqual(adset.promoted_object,{pixel_id:profile.pixelId,custom_event_type:'OTHER',custom_event_str:'YokeFormfill',smart_pse_enabled:false});
    assert.deepEqual(adset.attribution_spec,v3Profile.attribution);
    assert.deepEqual(adset.targeting,{geo_locations:{countries:['CA','US'],location_types:['frequently_in','home','recent']},age_min:25,age_max:65,age_range:[25,65],
      targeting_automation:{advantage_audience:1},excluded_custom_audiences:[{id:'23860669544430335'}],publisher_platforms:['facebook','instagram'],
      facebook_positions:['facebook_reels','feed','story'],instagram_positions:['reels','story','stream']});
    // A later read must detect a provider dropping any of the fixed V3 controls.
    const record=[...meta.objects.values()].find(x=>x.edge==='adsets');
    delete record.promoted_object.custom_event_str;record.targeting.targeting_automation.advantage_audience=0;record.attribution_spec=record.attribution_spec.slice(0,2);
    const drift=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(drift.status,'blocked');assert.equal(drift.delivery,'NOT_VERIFIED');
    for(const field of ['custom_event_str','advantage_audience','attribution_spec'])assert.ok(drift.differences.some(x=>x.includes(field)),field);
    assert.equal(meta.writes().filter(x=>x.path.endsWith('/campaigns')).length,1);
  }finally{await env.db.close();}
});

test('V2 campaign budget, English locales and suggested ages survive publication and drift checks',async()=>{
  const env=await setup({countries:['US','CA']});try{
    const exact={...v3Profile,objective:'OUTCOME_LEADS',customEventType:'CONTENT_VIEW',customEventName:null,budgetLevel:'campaign',
      audience:{...v3Profile.audience,suggestedAgeRange:[25,64],locales:[6,24]}};
    await env.send(admin,3,'save-v2-exact-controls',{type:'save_publication_profile',profile:exact});
    const p=await env.pub(admin,'GET',[]);assert.equal(p.ready,true);
    const a=await env.pub(admin,'POST',['authorize'],{expectedRevision:p.sourceRevision,requestKey:'authorize-v2-exact-controls',fingerprint:p.fingerprint,personConfirmed:true});
    const meta=fakeMeta({page:{instagram_business_account:{id:exact.instagramUserId}}});
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
    assert.equal(out.status,'published_paused');
    const campaign=meta.writes().find(x=>x.path.endsWith('/campaigns')).params;
    const adset=meta.writes().find(x=>x.path.endsWith('/adsets')).params;
    const budgetKey=p.plan.budget.type==='daily'?'daily_budget':'lifetime_budget';
    assert.equal(String(campaign[budgetKey]),String(p.plan.budget.amountMinor));
    assert.equal(campaign.bid_strategy,'LOWEST_COST_WITHOUT_CAP');
    assert.equal(adset[budgetKey],undefined);assert.equal(adset.bid_strategy,undefined);
    assert.equal(adset.targeting.age_max,65);assert.deepEqual(adset.targeting.age_range,[25,64]);
    assert.deepEqual(adset.targeting.locales,[6,24]);
    [...meta.objects.values()].find(x=>x.edge==='adsets').targeting.locales=[6];
    const drift=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
    assert.equal(drift.status,'blocked');assert.ok(drift.differences.includes('adset.targeting.locales'));
    assert.equal(meta.writes().filter(x=>x.path.endsWith('/campaigns')).length,1);
    for(const audience of [{...exact.audience,suggestedAgeRange:[25,66]},{...exact.audience,suggestedAgeRange:[24,64]},
      {...exact.audience,advantageAudience:false},{...exact.audience,locales:[6,6]}])
      assert.equal(metaPublicationProfileSchema.safeParse({...exact,audience}).success,false);
  }finally{await env.db.close();}
});

test('event and attribution contracts reject ambiguous substitutions while preserving the V2 CONTENT_VIEW proxy',()=>{
  for(const change of [{customEventName:null},{customEventType:'LEAD'},{customConversionId:'333333333'},
    {attribution:[...v3Profile.attribution,{event_type:'VIEW_THROUGH',window_days:1}]},
    {attribution:[{event_type:'ENGAGED_VIDEO_VIEW',window_days:7}]}])
    assert.equal(metaPublicationProfileSchema.safeParse({...v3Profile,...change}).success,false,JSON.stringify(change));
  const parsed=metaPublicationProfileSchema.parse({...profile,customEventType:'CONTENT_VIEW'});
  const payload=adsetPayload({profile:parsed,countries:['US'],schedule:{},budget:null,campaignLabel:'V2 fixture'},'444444444','fixture');
  assert.deepEqual(payload.promoted_object,{pixel_id:profile.pixelId,custom_event_type:'CONTENT_VIEW'});
  assert.equal(payload.targeting.targeting_automation.advantage_audience,0);
});

test('a corrected rejected creative preserves its failed receipt and resumes the same hierarchy; uncertain effects remain blocked',async()=>{
  for(const outcome of ['failed','unknown']) {
    const env=await setup();try{
      const p=await env.pub(admin,'GET',[]),a=await env.authorize(),meta=fakeMeta();
      assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:2})).status,'in_progress');
      const ad=p.plan.ads[0],key='creative:'+ad.key,id=publicationOperationKey(a.authorization.id,key),worker='00000000-0000-0000-0000-000000000099';
      assert.throws(()=>creativePayload(p.plan,ad,{},id.slice(-10)),/confirmed uploaded media identity/);
      const oldPayload={name:'Legacy invalid creative',asset_feed_spec:{images:[{adlabels:[{name:'rendition_feed45'}]}]}};
      const claim=await env.client.rpc('campaign_publication_claim',{p_id:id,p_campaign:env.id,p_authorization:a.authorization.id,p_fingerprint:p.fingerprint,
        p_key:key,p_kind:'creative',p_payload_hash:hostingHash(oldPayload),p_payload:oldPayload,p_worker:worker});
      assert.equal(claim.error,null);assert.equal(claim.data.claimed,true);
      assert.equal((await env.client.rpc('campaign_publication_finish',{p_id:id,p_worker:worker,p_status:outcome,p_provider:null,
        p_receipt:{code:outcome==='failed'?'graph_100':'network'}})).error,null);
      const result=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
      assert.equal(result.status,outcome==='failed'?'published_paused':'blocked');
      assert.equal(meta.writes().filter(x=>x.path.endsWith('/campaigns')).length,1);
      assert.equal(meta.writes().filter(x=>x.path.endsWith('/adsets')).length,1);
      const rows=(await env.db.query('select operation_key,status from campaign_publication_operations where kind=$1',['creative'])).rows;
      assert.ok(rows.some(r=>r.operation_key===key&&r.status===outcome));
      assert.equal(rows.some(r=>r.operation_key.startsWith(key+':corrected:')&&r.status==='succeeded'),outcome==='failed');
      const before=meta.writes().length;await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
      assert.equal(meta.writes().length,before);
    }finally{await env.db.close();}
  }
});

test('native publication preserves compiled names, separate destinations, exact versions, copy and measurement',async()=>{
  const env=await setup();try {
    const p=await env.pub(admin,'GET',[]);
    assert.equal(p.ready,true);assert.equal(p.plan.measurement.target,39);assert.equal(p.plan.ads.length,2);
    assert.equal(p.plan.ads[0].media.length,2);assert.equal(p.activationSupported,false);
    assert.equal(new URL(p.plan.ads.find(a=>a.key==='work').destination).pathname,'/work');
    assert.equal(new URL(p.plan.ads.find(a=>a.key==='cost').destination).pathname,'/cost');
    assert.equal(p.plan.ads[0].primaryText,env.prep.ads.find(a=>a.key===p.plan.ads[0].key).primaryText);
    const authorized=await env.authorize();const meta=fakeMeta();let out;
    for(let i=0;i<8;i++){out=await env.pub(creator,'POST',['run'],{authorizationId:authorized.authorization.id},{graph:meta.graph,maxEffects:3});if(out.status==='published_paused')break;assert.equal(out.status,'in_progress');}
    assert.equal(out.status,'published_paused');assert.equal(out.delivery,'OFF');assert.equal(out.ads.length,2);assert.equal(out.previewRefs.length,4);
    const writes=meta.writes();assert.equal(writes.length,10);
    for(const c of writes.filter(c=>['campaigns','adsets','ads'].some(e=>c.path.endsWith('/'+e))))assert.equal(c.params.status,'PAUSED');
    assert.equal(writes.find(c=>c.path.endsWith('/campaigns')).params.name,p.plan.campaignLabel);
    const count=writes.length;
    assert.equal((await env.pub(creator,'POST',['run'],{authorizationId:authorized.authorization.id},{graph:meta.graph})).status,'published_paused');
    assert.equal(meta.writes().length,count,'resuming must reuse every saved external effect');
    assert.equal(meta.writes().some(c=>!c.path.startsWith('act_'+profile.accountId+'/')),false);
    const log=await env.db.query('select status from campaign_publication_events');assert.ok(log.rows.some(r=>r.status==='video_ready'));
  }finally{await env.db.close();}
});

test('observed Meta creative-name suffixes are audited while wrong prefixes and changed video identities remain blocked',async()=>{
  const env=await setup();try{
    const a=await env.authorize();let wrongPrefix=false,changedVideo=false;
    const meta=fakeMeta({readback:row=>{
      if(row.edge!=='adcreatives')return;
      row.name=(wrongPrefix?'Unrelated creative':row.name.slice(0,99))+' 2026-11-09-'+'a'.repeat(32);
      if(changedVideo&&row.asset_feed_spec.videos?.length)row.asset_feed_spec.videos[0].video_id='777777777';
    }});
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
    assert.equal(out.status,'published_paused');assert.equal(out.creativeNameNormalizations.length,2);
    assert.ok(out.creativeNameNormalizations.every(n=>n.requested!==n.returned));const writes=meta.writes().length;
    changedVideo=true;
    const videoDrift=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
    assert.equal(videoDrift.status,'blocked');assert.ok(videoDrift.differences.some(d=>d.endsWith('.creative.asset_feed_spec.videos')));
    changedVideo=false;wrongPrefix=true;
    const nameDrift=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:30});
    assert.equal(nameDrift.status,'blocked');assert.equal(nameDrift.creativeNameNormalizations.length,0);
    assert.ok(nameDrift.differences.some(d=>d.endsWith('.creative.name')));assert.equal(meta.writes().length,writes);
  }finally{await env.db.close();}
});

for(const kind of ['creative','ad'])test(`an approver can retry a definitive ${kind} rejection without changing payload or duplicating objects`,async()=>{
  const env=await setup();try{
    const a=await env.authorize(),meta=fakeMeta();let rejected=true;
    const graph={...meta.graph,create:async(edge,payload)=>{
      if(edge===(kind==='creative'?'adcreatives':'ads')&&rejected)throw new MetaPublicationError('graph_100','Meta rejected the request (subcode 2859024).',true);
      return meta.graph.create(edge,payload);
    }};
    const failed=await env.pub(admin,'POST',['run'],{authorizationId:a.authorization.id},{graph,maxEffects:30});
    assert.equal(failed.status,'blocked');assert.ok(failed.operationId);
    const retryKey=kind==='creative'?'retryRejectedCreative':'retryRejectedAd';
    const input={authorizationId:a.authorization.id,[retryKey]:{operationId:failed.operationId,
      requestKey:'retry-after-policy-review',note:'Fixture approver confirms review of external configuration; retry this rejected operation with unchanged media and copy.',personConfirmed:true}};
    await assert.rejects(env.pub(creator,'POST',['run'],input,{graph}),/approver/);
    await assert.rejects(env.pub(admin,'POST',['run'],{authorizationId:a.authorization.id,
      [kind==='creative'?'retryRejectedAd':'retryRejectedCreative']:input[retryKey]},{graph}),/definitively rejected/);
    rejected=false;
    const out=await env.pub(admin,'POST',['run'],input,{graph,maxEffects:30});assert.equal(out.status,'published_paused');
    const count=meta.writes().length;
    assert.equal((await env.pub(admin,'POST',['run'],input,{graph,maxEffects:30})).status,'published_paused');
    assert.equal((await env.pub(creator,'POST',['run'],{authorizationId:a.authorization.id},{graph,maxEffects:30})).status,'published_paused');
    assert.equal(meta.writes().length,count);
    await assert.rejects(env.pub(admin,'POST',['run'],{...input,[retryKey]:{...input[retryKey],note:'Changed confirmation under an existing request key.'}},{graph}),/another confirmation/);
    await assert.rejects(env.pub(admin,'POST',['run'],{...input,[retryKey]:{...input[retryKey],requestKey:'another-retry-original'}},{graph}),/existing retry/);
    const ops=(await env.db.query('select * from campaign_publication_operations where kind=$1',[kind])).rows;
    assert.ok(ops.some(o=>o.id===failed.operationId&&o.status==='failed'));
    assert.ok(ops.some(o=>o.operation_key.includes(':retry:')&&o.status==='succeeded'));
    assert.equal(meta.writes().filter(w=>w.path.endsWith('/campaigns')).length,1);
    assert.equal(meta.writes().filter(w=>w.path.endsWith('/adsets')).length,1);
    assert.equal(meta.writes().filter(w=>w.path.endsWith('/adcreatives')).length,2);
    assert.equal(meta.writes().filter(w=>w.path.endsWith('/ads')).length,2);
  }finally{await env.db.close();}
});

for(const kind of ['creative','ad'])test(`an uncertain ${kind} effect cannot be explicitly retried`,async()=>{
  const env=await setup();try{
    const a=await env.authorize(),meta=fakeMeta({dropResponseFor:kind==='creative'?'adcreatives':'ads'});
    const out=await env.pub(admin,'POST',['run'],{authorizationId:a.authorization.id},{graph:meta.graph,maxEffects:30});
    assert.equal(out.status,'needs_reconciliation');const count=meta.writes().length;
    await assert.rejects(env.pub(admin,'POST',['run'],{authorizationId:a.authorization.id,[kind==='creative'?'retryRejectedCreative':'retryRejectedAd']:{operationId:out.operationId,
      requestKey:'never-retry-unknown',note:'Fixture explicit confirmation must not make an unknown effect safe to repeat.',personConfirmed:true}},{graph:meta.graph}),/definitively rejected/);
    assert.equal(meta.writes().length,count);
  }finally{await env.db.close();}
});

test('measurement changes require an explicit revision and are audited without altering creative',async()=>{
  const env=await setup();try{
    const current=(await env.api(admin,'GET',[env.id])).state;
    const changed=structuredClone(current.preparation);changed.measurement.target=100;
    await assert.rejects(env.send(creator,3,'silent-metric-change',{type:'save_preparation',preparation:changed}),/Measurement is locked/);
    const next=await env.send(creator,3,'explicit-metric-change',{type:'revise_measurement',measurement:changed.measurement,
      previousHash:hostingHash(current.preparation.measurement),reason:'Fixture user explicitly revised the signup target.',personConfirmed:true});
    assert.equal(next.state.preparation.measurement.target,100);assert.deepEqual(next.state.preparation.ads,current.preparation.ads);
    const events=await env.api(admin,'GET',[env.id,'events']);assert.match(events.items[0].note,/explicitly revised/);
    await assert.rejects(env.send(creator,4,'stale-metric-change',{type:'revise_measurement',measurement:changed.measurement,
      previousHash:hostingHash(current.preparation.measurement),reason:'Stale choice',personConfirmed:true}),/Measurement changed/);
  }finally{await env.db.close();}
});

test('publication authorization is exact, explicit, role controlled and safe to replay',async()=>{
  const env=await setup();try{
    const p=await env.pub(admin,'GET',[]);const input={expectedRevision:3,requestKey:'exact-publication-auth',fingerprint:p.fingerprint,personConfirmed:true};
    await assert.rejects(env.pub(creator,'POST',['authorize'],input),/approver/);
    await assert.rejects(env.pub(admin,'POST',['authorize'],{...input,personConfirmed:false}));
    await assert.rejects(env.pub(admin,'POST',['authorize'],{...input,fingerprint:'a'.repeat(64)}),/changed/);
    const a=await env.pub(admin,'POST',['authorize'],input);assert.equal(a.authorization.mode,'publish_paused');
    const again=await env.pub(admin,'POST',['authorize'],input);assert.equal(again.repeated,true);assert.equal(again.authorization.id,a.authorization.id);
    await assert.rejects(env.pub(viewer,'POST',['run'],{authorizationId:a.authorization.id},{graph:fakeMeta().graph}),/creator/);
    const meta=fakeMeta();assert.equal((await publishPaused(env.client,env.id,'00000000-0000-0000-0000-000000000000',{graph:meta.graph})).status,'blocked');
    assert.equal(meta.writes().length,0);
  }finally{await env.db.close();}
});

test('reporting credentials never enable publication; transport refuses active status and object updates',async()=>{
  assert.equal(publicationConfig({META_ACCESS_TOKEN:'read-only',META_AD_ACCOUNT_ID:'123456789',META_API_VERSION:'v26.0'}),null);
  const meta=fakeMeta();
  await assert.rejects(meta.graph.create('campaigns',{name:'No',status:'ACTIVE'}),/delivery OFF/);
  await assert.rejects(meta.graph.create('../123/status',{status:'ACTIVE'}),/Invalid Meta resource path/);
  const disabled=metaPublicationGraph({...meta.config,enabled:false},async()=>{throw new Error('must not fetch');});
  await assert.rejects(disabled.create('campaigns',{status:'PAUSED'}),/disabled/);
  assert.equal(meta.writes().length,0);
});

test('lost Meta response stays unknown and retries never create a duplicate',async()=>{
  const env=await setup();try{
    const a=await env.authorize();const meta=fakeMeta({dropResponseFor:'ads'});let out;
    for(let i=0;i<4;i++){out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});if(out.status!=='in_progress')break;}
    assert.equal(out.status,'needs_reconciliation');assert.ok(out.operationId);
    const count=meta.writes().length;
    const retry=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(retry.status,'needs_reconciliation');assert.equal(meta.writes().length,count);
    assert.equal([...meta.objects.values()].filter(o=>o.edge==='ads').length,1);
    await assert.rejects(env.send(admin,4,'change-during-unknown',{type:'save_publication_profile',profile}),/external effects/);
    await assert.rejects(env.db.exec('delete from campaign_publication_operations'),/append-only/);
    const candidate=[...meta.objects.values()].find(o=>o.edge==='ads');
    const recovery={operationId:out.operationId,providerId:candidate.id,note:'Fixture human checked this exact ad and its parent/creative after the lost response.',personConfirmed:true};
    await assert.rejects(env.pub(creator,'POST',['reconcile'],recovery,{graph:meta.graph}),/approver/);
    const wrong=[...meta.objects.values()].find(o=>o.edge==='campaigns');
    await assert.rejects(env.pub(admin,'POST',['reconcile'],{...recovery,providerId:wrong.id},{graph:meta.graph}),/differs/);
    const resolved=await env.pub(admin,'POST',['reconcile'],recovery,{graph:meta.graph});
    assert.equal(resolved.operation.status,'succeeded');
    assert.equal((await env.pub(admin,'POST',['reconcile'],recovery,{graph:meta.graph})).repeated,true);
    const done=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(done.status,'published_paused');
    assert.equal([...meta.objects.values()].filter(o=>o.edge==='ads').length,2);
  }finally{await env.db.close();}
});

test('measurement may use a fixed post-delivery window; missing measurement blocks publication without blocking review',async()=>{
  const env=await setup({measurement:null});try{
    const packet=await env.api(creator,'GET',[env.id,'preparation']);assert.equal(packet.manifest.status,'ready_for_review');
    const p=await env.pub(admin,'GET',[]);assert.equal(p.ready,false);assert.match(p.blockers.join(' '),/primary measure/);
    const measurement={...env.prep.measurement,primaryMeasure:'qualified_signup',target:39,qualificationRule:'Builds GTM workflows',
      evaluationWindow:{anchor:'first_delivery',durationDays:7,timezone:'America/Vancouver'},secondaryMeasures:['CPL']};
    await env.send(creator,3,'save-relative-measurement',{type:'revise_measurement',measurement,previousHash:hostingHash(null),reason:'Preserve the agreed seven-day window after first delivery.',personConfirmed:true});
    const ready=await env.pub(admin,'GET',[]);assert.equal(ready.ready,true);assert.equal(ready.plan.measurement.evaluationWindow.durationDays,7);
  }finally{await env.db.close();}
});

test('concurrent publication workers never duplicate the campaign',async()=>{
  const env=await setup();try{
    const a=await env.authorize();let release;const gate=new Promise(r=>{release=r;});
    const meta=fakeMeta({onCreate:async edge=>{if(edge==='campaigns')await gate;}});
    const first=publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:1});
    for(let i=0;i<100&&!meta.writes().length;i++)await new Promise(r=>setTimeout(r,5));
    const second=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:1});
    assert.equal(second.status,'in_progress');assert.match(second.detail,/Another worker/);
    release();assert.equal((await first).status,'in_progress');assert.equal(meta.writes().filter(c=>c.path.endsWith('/campaigns')).length,1);
  }finally{await env.db.close();}
});

test('expired publication authority can be explicitly renewed on the same journal without duplicating effects',async()=>{
  const env=await setup();try{
    const a=await env.authorize();const meta=fakeMeta();
    assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:1})).status,'in_progress');
    // Fault injection only: emulate returning to the saved campaign after the grant expired.
    await env.db.exec(`set session_replication_role=replica; update campaign_records set state=jsonb_set(state,'{publicationAuthorization,expiresAt}','"2020-01-01T00:00:00Z"') where id='${env.id}'; set session_replication_role=origin;`);
    const p=await env.pub(admin,'GET',[]);
    const renewed=await env.pub(admin,'POST',['authorize'],{expectedRevision:4,requestKey:'fixture-explicit-renewal',fingerprint:p.fingerprint,personConfirmed:true});
    assert.equal(renewed.authorization.id,a.authorization.id);
    assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20})).status,'published_paused');
    assert.equal(meta.writes().filter(c=>c.path.endsWith('/campaigns')).length,1);
  }finally{await env.db.close();}
});

test('approval revocation between effects stops publication; restoring approval resumes the existing hierarchy',async()=>{
  const env=await setup();try{
    const a=await env.authorize();let revoked=false;
    const meta=fakeMeta({onCreate:async edge=>{if(edge==='campaigns'&&!revoked){revoked=true;await env.db.exec("update reviews set status='changes'");}}});
    const blocked=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(blocked.status,'blocked');assert.equal(meta.writes().length,1);
    await env.db.exec("update reviews set status='approved'");
    assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20})).status,'published_paused');
    assert.equal(meta.writes().filter(c=>c.path.endsWith('/campaigns')).length,1);
  }finally{await env.db.close();}
});

test('video processing pauses and resumes from the same upload without duplicating the campaign',async()=>{
  const env=await setup();try{
    const a=await env.authorize();const meta=fakeMeta();meta.setVideoReady(false);
    const waiting=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(waiting.status,'waiting_for_media');
    const uploadCount=meta.writes().filter(x=>x.path.endsWith('/advideos')).length;
    const again=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});assert.equal(again.status,'waiting_for_media');
    assert.equal(meta.writes().filter(x=>x.path.endsWith('/advideos')).length,uploadCount);
    meta.setVideoReady(true);
    const done=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});assert.equal(done.status,'published_paused');
    assert.equal(meta.writes().filter(x=>x.path.endsWith('/campaigns')).length,1);
  }finally{await env.db.close();}
});

test('readback drift and unverified permissions cannot be reported as published with delivery OFF',async()=>{
  const env=await setup();try{
    const a=await env.authorize();const denied=fakeMeta({permissions:[{permission:'ads_read',status:'granted'}]});
    assert.equal((await publishPaused(env.client,env.id,a.authorization.id,{graph:denied.graph})).status,'blocked');assert.equal(denied.writes().length,0);
    const meta=fakeMeta({readback:o=>{if(o.edge==='ads')o.status='ACTIVE';}});
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(out.status,'blocked');assert.equal(out.delivery,'NOT_VERIFIED');assert.ok(out.differences.some(s=>s.endsWith('.status')));
  }finally{await env.db.close();}
});

test('publication journal is service-only, member-readable, OAuth-table-blocked and immutable',async()=>{
  const env=await setup();try{
    const a=await env.authorize(),meta=fakeMeta();
    await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:1});
    await env.db.exec(`select set_config('request.jwt.claims','{"sub":"${creator.user_id}","role":"authenticated"}',false);set role authenticated;`);
    assert.equal((await env.db.query('select id from campaign_publication_operations')).rows.length,1);
    await assert.rejects(env.db.exec("update campaign_publication_operations set status='succeeded'"),/permission denied/);
    await assert.rejects(env.db.exec("select campaign_publication_video_ready('no')"),/permission denied/);
    await env.db.exec(`reset role;select set_config('request.jwt.claims','{"sub":"${creator.user_id}","role":"authenticated","client_id":"connector"}',false);set role authenticated;`);
    for(const table of ['campaign_publication_operations','campaign_publication_events','campaign_publication_verifications'])
      assert.equal((await env.db.query('select * from '+table)).rows.length,0);
    await env.db.exec("reset role;select set_config('request.jwt.claims','',false);");
    await assert.rejects(env.db.exec("update campaign_publication_events set status='forged'"),/append-only/);
  }finally{await env.db.close();}
});

test('changed source video bytes cannot be uploaded as the approved exact rendition',async()=>{
  const env=await setup();try{
    const a=await env.authorize(),meta=fakeMeta();
    const source=env.client.objects.get('fixture_cost_feed45/media');source.bytes = Buffer.from(source.bytes);
    source.bytes[source.bytes.length - 1] ^= 1;
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(out.status,'blocked');assert.match(out.detail,/actual bytes differ/);assert.equal(meta.writes().length,0);
    assert.equal(meta.writes().some(c=>c.path.endsWith('/advideos')),false);
  }finally{await env.db.close();}
});
