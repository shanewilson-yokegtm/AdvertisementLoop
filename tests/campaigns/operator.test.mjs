import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { pgClient } from '../../supabase/tests/pgshim.mjs';

const root = path.resolve(import.meta.dirname,'../..'); const require = createRequire(import.meta.url); const cache = new Map();
function load(file) {
  file = path.resolve(root,file); if (cache.has(file)) return cache.get(file).exports;
  const module = {exports:{}}; cache.set(file,module);
  const code = ts.transpileModule(readFileSync(file,'utf8'), {fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  new Function('require','module','exports',code)(id => {
    if (!id.startsWith('.')) return require(id);
    const resolved = path.resolve(path.dirname(file),id);
    for (const candidate of [resolved+'.ts',resolved+'.tsx',resolved+'.js']) if (existsSync(candidate)) return load(candidate);
    return require(resolved);
  },module,module.exports); return module.exports;
}
const { briefSchema, metricBatchSchema, commandSchema } = load('src/lib/campaigns/contracts.ts');
const { planFingerprint, deploymentPlan, memoMarkdown } = load('src/lib/campaigns/playbook.ts');
const { applyCommand } = load('src/lib/campaigns/workflow.ts');
const { report, closeout, auditPlan } = load('src/lib/campaigns/reporting.ts');
const { handleCampaign } = load('src/lib/server/campaign-api.ts');
const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname,'brief.fixture.json')));
const CREATOR='00000000-0000-0000-0000-000000000001', OTHER='00000000-0000-0000-0000-000000000002', ADMIN='00000000-0000-0000-0000-000000000003', VIEWER='00000000-0000-0000-0000-000000000004';
const creator={user_id:CREATOR,role:'creator',email:'one@yokegtm.com',display_name:'One'};
const other={...creator,user_id:OTHER,email:'two@yokegtm.com'};
const admin={...creator,user_id:ADMIN,role:'admin',email:'admin@yokegtm.com'};
const viewer={...creator,user_id:VIEWER,role:'viewer',email:'viewer@yokegtm.com'};
const initial={schemaVersion:1,id:'yc_123456789012345678901234',ownerId:CREATOR,title:'Test',revision:1,status:'draft',playbookVersion:'yoke-campaigns-v1',planningNotes:'',brief:null,approval:null,launch:null};
const now=new Date('2026-11-01T00:00:00Z');
const row={date:'2026-11-03',channel:'meta',accountId:'fixture-account',platformAdId:'ad-1',conceptId:'workflow_relief',audienceId:'gtme_builders',versionId:'fixture-asset_v1',configurationRef:null,spend:10,impressions:1000,linkClicks:20,platformResults:3,firstPartyOutcomes:2};
const batch=(rows=[row])=>({sourceKey:'meta_daily',sourceRef:'Local CSV fixture',currency:'USD',timezone:fixture.timezone,firstPartyAssignment:'deduplicated_single_deployment',outcome:fixture.primaryOutcome,attribution:'7d_click_no_view',observedAt:'2026-11-04T00:00:00Z',windowStart:'2026-11-03',windowEnd:'2026-11-03',rows});

test('memo validation rejects broken measurement, schedules, budgets and platform ambiguity',()=>{
  assert.equal(briefSchema.parse(fixture).title,fixture.title);
  assert.equal(briefSchema.safeParse({...fixture,spendEndsAt:fixture.startsAt}).success,false);
  assert.equal(briefSchema.safeParse({...fixture,totalCeiling:1}).success,false);
  assert.equal(briefSchema.safeParse({...fixture,timezone:'Fake/Zone'}).success,false);
  assert.equal(briefSchema.safeParse({...fixture,channels:[...fixture.channels,...fixture.channels]}).success,false);
  assert.equal(metricBatchSchema.safeParse(batch([row,row])).success,false);
  assert.equal(commandSchema.safeParse({type:'authorize_launch',personConfirmed:false,fingerprint:'x'}).success,false);
});
test('approval binds to exact creative/settings; launch cannot silently become active',()=>{
  const draft=applyCommand(initial,{type:'save_brief',brief:fixture},creator,now);
  assert.throws(()=>applyCommand(draft,{type:'approve',fingerprint:planFingerprint(draft)},creator,now),/approver/);
  assert.throws(()=>applyCommand(draft,{type:'approve',fingerprint:'stale'},admin,now),/changed/);
  const approved=applyCommand(draft,{type:'approve',fingerprint:planFingerprint(draft)},admin,now);
  const launch=applyCommand(approved,{type:'authorize_launch',fingerprint:planFingerprint(approved),personConfirmed:true},admin,now);
  assert.throws(()=>applyCommand(launch,{type:'authorize_launch',fingerprint:planFingerprint(launch),personConfirmed:true},admin,now),/already authorized/);
  const blocked=applyCommand(launch,{type:'attempt_launch'},creator,now);
  assert.equal(blocked.status,'launch_blocked'); assert.match(blocked.launch.blockers.join(),/not connected/);
  const edited=applyCommand(approved,{type:'save_brief',brief:{...fixture,offer:'Different offer'}},other,now);
  assert.equal(edited.approval,null); assert.equal(edited.launch,null);
  assert.throws(()=>applyCommand(launch,{type:'attempt_launch'},creator,new Date('2026-11-03')),/Authorize/);
  assert.throws(()=>applyCommand(draft,{type:'close',note:'done'},creator,now),/analysis date/);
});
test('names, tags and asset identity survive repetitions and reused assets',()=>{
  const state={...initial,brief:fixture}; const a=deploymentPlan(state), b=deploymentPlan(state);
  assert.deepEqual(a,b); assert.match(a[0].campaignName,/^YOKE_yc_/);
  const u=new URL(a[0].creatives[0].destination); assert.equal(u.searchParams.get('utm_campaign'),state.id);
  assert.match(u.searchParams.get('utm_content'),/^asset_[a-f0-9]{24}$/);
  assert.match(memoMarkdown(fixture),/spend ends/);
  const changed={...state,brief:structuredClone(fixture)}; changed.brief.channels[0].creatives[0].conceptId='another_concept';
  assert.equal(deploymentPlan(changed)[0].creatives[0].utmContent,a[0].creatives[0].utmContent);
});
test('reporting replaces corrected ad/day rows and exposes missing or conflicting evidence',()=>{
  const state={...initial,brief:fixture};
  assert.equal(report(state,[]).state,'unavailable');
  const first={id:'1',created_at:'2026-11-04',data:batch()};
  const corrected={id:'2',created_at:'2026-11-05',data:batch([{...row,spend:12}])};
  assert.equal(report(state,[first,corrected]).rows[0].spend,12);
  const linkedin={...first,id:'li',data:{...batch([{...row,channel:'linkedin',accountId:'li-account'}]),sourceKey:'linkedin_daily',attribution:'30d_click'}};
  assert.equal(report(state,[first,linkedin]).rows.length,2);
  const conflict={...corrected,data:{...corrected.data,sourceKey:'second_source'}};
  assert.equal(report(state,[first,conflict]).state,'conflicting');
  const missing={...first,data:batch([{...row,firstPartyOutcomes:null,platformResults:null}])};
  assert.equal(report(state,[missing]).rows[0].firstPartyOutcomes,null);
  assert.equal(report(state,[missing]).rows[0].platformResults,null);
  const unknown={...first,data:batch([{...row,conceptId:null}])};
  assert.match(report(state,[unknown]).rows[0].label,/unclassified/);
  assert.equal(report(state,[first],'concept','2026-12-01').rows.length,0);
  assert.equal(closeout(state,[first],now).status,'not_due');
  assert.equal(closeout(state,[],new Date('2026-12-01')).status,'insufficient_evidence');
  assert.equal(closeout(state,[first],new Date('2026-12-01')).targetReached,false);
});
test('audit compares imported settings to a captured plan without rewriting intent',()=>{
  const observation={channel:'meta',accountId:'fixture-account',platformCampaignId:'manual-1',observedAt:now.toISOString(),externalActor:null,sourceRef:'Fixture export',settings:structuredClone(fixture.channels[0])};
  observation.settings.budget.amount=20;
  const result=auditPlan({...initial,brief:fixture},observation);
  assert.equal(result.status,'differs'); assert.equal(result.changes[0].field,'budget'); assert.equal(fixture.channels[0].budget.amount,10);
});

test('real Postgres + API: shared edits, exact assets, CAS, replay, imports and read permissions',async()=>{
  const db=new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth,public to anon,authenticated,service_role; grant execute on function auth.uid() to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
  for(const f of readdirSync(path.join(root,'supabase/migrations')).filter(x=>x.endsWith('.sql')).sort())
    await db.exec(readFileSync(path.join(root,'supabase/migrations',f),'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm,''));
  await db.exec(`insert into role_grants values('admin@yokegtm.com','admin'),('viewer@yokegtm.com','viewer');
    insert into auth.users(id,email) values('${CREATOR}','one@yokegtm.com'),('${OTHER}','two@yokegtm.com'),('${ADMIN}','admin@yokegtm.com'),('${VIEWER}','viewer@yokegtm.com');
    insert into assets(id,concept_name,kind,format,created_by,owner_id) values('fixture-asset','Fixture','static','square','${CREATOR}','${CREATOR}');
    insert into versions(id,asset_id,version,file_path,width,height,render,created_by) values('fixture-asset_v1','fixture-asset',1,'fixture.png',1080,1080,'{"state":"ready"}','${CREATOR}');
    insert into reviews(version_id,status,reviewer) values('fixture-asset_v1','approved','${ADMIN}');`);
  const client=pgClient(db); const q=new URLSearchParams(); const api=(a,m,p,b)=>handleCampaign(client,a,m,p,b,q);
  const router=load('src/lib/server/api.ts');
  assert.equal((await router.handle(client,viewer,'GET',['campaigns','playbook'],null,q,'https://example.test')).capabilities.length,2);
  const create={title:'GTME test',requestKey:'create-test-0001'};
  const created=await api(creator,'POST',[],create); const id=created.state.id;
  assert.equal((await api(creator,'POST',[],create)).repeated,true);
  await assert.rejects(api(viewer,'POST',[],{title:'x',requestKey:'viewer-test'}),/creator/);
  const send=(a,rev,key,command)=>api(a,'POST',[id,'commands'],{expectedRevision:rev,requestKey:key,command});
  // Keep the historical measurement rows in scope while exercising current launch authorization.
  const liveBrief = {...fixture, spendEndsAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
    analyzeAfter: new Date(Date.now() + 10 * 86400_000).toISOString()};
  let saved=await send(other,1,'save-brief-0001',{type:'save_brief',brief:liveBrief});
  assert.equal(saved.state.ownerId,CREATOR);
  await assert.rejects(send(creator,1,'stale-save-0001',{type:'save_brief',brief:liveBrief}),/changed/);
  await assert.rejects(send(creator,2,'bad-approve-0001',{type:'approve',fingerprint:saved.fingerprint}),/approver/);
  await db.exec("update reviews set status='changes' where version_id='fixture-asset_v1'");
  await assert.rejects(send(admin,2,'unready-approve-0001',{type:'approve',fingerprint:saved.fingerprint}),/approved, ready/);
  await db.exec("update reviews set status='approved' where version_id='fixture-asset_v1'");
  await db.exec("update assets set archived=true where id='fixture-asset'");
  await assert.rejects(send(admin,2,'archived-approve-0001',{type:'approve',fingerprint:saved.fingerprint}),/non-archived/);
  await db.exec("update assets set archived=false where id='fixture-asset'");
  const approved=await send(admin,2,'approve-plan-0001',{type:'approve',fingerprint:saved.fingerprint});
  assert.equal(approved.state.status,'approved');
  assert.equal((await send(admin,2,'approve-plan-0001',{type:'approve',fingerprint:saved.fingerprint})).repeated,true);
  await assert.rejects(send(admin,3,'approve-plan-0001',{type:'approve',fingerprint:'different'}),/already used/);
  const auth=await send(admin,3,'authorize-plan-0001',{type:'authorize_launch',fingerprint:approved.fingerprint,personConfirmed:true});
  const blocked=await send(creator,4,'attempt-plan-0001',{type:'attempt_launch'});
  assert.equal(blocked.state.status,'launch_blocked');
  assert.equal((await send(creator,4,'attempt-plan-0001',{type:'attempt_launch'})).state.launch.id,auth.state.launch.id);
  await send(creator,5,'import-metrics-001',{type:'import_metrics',batch:batch()});
  const performance=await api(viewer,'GET',[id,'report']); assert.equal(performance.rows[0].spend,10);
  await send(other,6,'observe-manual-001',{type:'observe',observation:{channel:'meta',accountId:'fixture-account',platformCampaignId:'manual-1',observedAt:now.toISOString(),externalActor:null,sourceRef:'Manual export',settings:{...fixture.channels[0],objective:'website_visits'}}});
  const audit=await api(viewer,'GET',[id,'observations']); assert.equal(audit.items[0].audit.status,'differs'); assert.equal(audit.items[0].provenance,'manual_import');
  assert.equal(audit.items[0].plan_snapshot.revision,6);
  await assert.rejects(db.exec(`update campaign_events set kind='forged'`),/append-only/);
  const claims=c=>`select set_config('request.jwt.claims','${JSON.stringify(c)}',false);`;
  await db.exec(claims({sub:VIEWER,role:'authenticated'})+'set role authenticated;');
  assert.equal((await db.query('select id from campaign_records')).rows.length,1);
  await assert.rejects(db.exec(`update campaign_records set revision=99`),/permission denied/);
  await assert.rejects(db.exec(`select campaign_commit('${id}',7,'${ADMIN}','approve','forged-key','x','{}')`),/permission denied/);
  await db.exec('reset role;'+claims({sub:VIEWER,role:'authenticated',client_id:'connector'} )+'set role authenticated;');
  assert.equal((await db.query('select id from campaign_records')).rows.length,0);
  await db.exec('reset role;'+claims({})+'set role anon;');
  await assert.rejects(db.query('select id from campaign_records'),/permission denied/);
  await db.exec('reset role;'+claims({}));
  assert.equal((await api(viewer,'GET',[id])).state.revision,7);
  // Two writers starting at the same revision: exactly one wins; the other gets a reload conflict.
  const race=await Promise.allSettled([send(creator,7,'race-save-0001',{type:'save_brief',brief:liveBrief}),send(other,7,'race-save-0002',{type:'save_brief',brief:liveBrief})]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(race.filter(r=>r.status==='rejected').length,1);
  const tools=new Map(); const {registerCampaignTools}=load('src/lib/campaigns/mcp.ts');
  registerCampaignTools({registerTool:(name,cfg,fn)=>tools.set(name,{cfg,fn})},client,viewer);
  assert.equal(tools.size,18);
  assert.equal(tools.get('campaign_publication_plan').cfg.annotations.readOnlyHint,true);
  assert.equal(tools.get('campaign_authorize_publication').cfg.annotations.readOnlyHint,false);
  assert.equal(tools.get('campaign_publish_paused').cfg.annotations.readOnlyHint,false);
  const reply=await tools.get('campaign_report').fn({campaignId:id}); assert.equal(reply.isError,undefined);
  const denied=await tools.get('campaign_create').fn({title:'No',requestKey:'viewer-mcp-0001'}); assert.equal(denied.isError,true);
  // Hosting is a draft preparation workflow; it reuses the real service-only CAS/event store, not launch permission.
  const {emptyHostingBrief}=load('src/lib/campaigns/hosting-contracts.ts');
  const preparation={...emptyHostingBrief('Test workflow messaging.'),requiredFormats:['square'],ads:[{
    key:'workflow_static',conceptKey:'workflow_relief',variantKey:'original',kind:'static',disposition:'included',
    primaryText:'Fixture only',headline:'Workflow relief',cta:'Learn more',
    renditions:[{format:'square',assetId:'fixture-asset',versionId:'fixture-asset_v1'}]}]};
  await assert.rejects(send(viewer,8,'host-viewer-0001',{type:'save_preparation',preparation}),/creator/);
  const hosted=await send(creator,8,'host-save-0001',{type:'save_preparation',preparation});
  assert.equal(hosted.state.status,'draft');assert.equal(hosted.state.launch,null);
  assert.equal(hosted.hostingPreparation.reviewPacket.readOnly,true);
  assert.equal(hosted.hostingPreparation.reviewPacket.mutatesCampaign,false);
  assert.equal(hosted.hostingPreparation.reviewPacket.computedOnDemand,true);
  assert.equal(hosted.hostingPreparation.reviewPacket.revision,hosted.state.revision);
  assert.equal((await send(creator,8,'host-save-0001',{type:'save_preparation',preparation})).repeated,true);
  await assert.rejects(send(other,8,'host-stale-0001',{type:'save_preparation',preparation}),/changed/);
  const compiled=await api(viewer,'GET',[id,'preparation']);assert.equal(compiled.manifest.externalExecution,'not_performed');
  const creative = await handleCampaign(client,viewer,'GET',['creative-context'],null,new URLSearchParams({campaignIds:id}));
  assert.equal(creative.campaigns[0].state.revision,hosted.state.revision);
  assert.equal(creative.assets.length,1);
  assert.equal(creative.assets[0].versionId,'fixture-asset_v1');
  assert.equal(creative.assets[0].approved,true);
  assert.equal(creative.assets[0].youCanManage,false);
  assert.equal(creative.assets[0].version.editable_source.status,'missing');
  assert.equal(creative.assets[0].processing,undefined);
  assert.ok((await api(viewer,'GET',[id])).memo.includes(preparation.memo));
  assert.equal(tools.get('campaign_creative_context').cfg.annotations.readOnlyHint,true);
  await assert.rejects(handleCampaign(client,{...viewer,role:'none'},'GET',['creative-context'],null,new URLSearchParams({campaignIds:id})),/membership/);
  assert.equal(hosted.displayName,compiled.manifest.campaignLabel);
  assert.equal((await api(viewer,'GET',[id])).displayName,compiled.manifest.campaignLabel);
  assert.equal((await api(viewer,'GET',[])).items.find(r=>r.state.id===id).displayName,compiled.manifest.campaignLabel);
  assert.equal(compiled.manifest.ads[0].media[0].libraryStatus,'approved');
  assert.equal((await api(viewer,'GET',[id,'preparation'])).manifest.manifestHash,compiled.manifest.manifestHash);
  const forbidden=await tools.get('campaign_hosting_save').fn({campaignId:id,expectedRevision:9,requestKey:'mcp-host-denied',preparation});assert.equal(forbidden.isError,true);
  const compiledTool=await tools.get('campaign_prepare').fn({campaignId:id});assert.equal(compiledTool.isError,undefined);
  assert.equal(tools.get('campaign_prepare').cfg.annotations.readOnlyHint,true);
  const afterCompile=await api(viewer,'GET',[id]);
  assert.deepEqual(afterCompile.state,hosted.state,'read-only compilation must not change the saved campaign');
  const discovered=await api(viewer,'GET',['hosting-assets']);assert.equal(discovered.items[0].versionId,'fixture-asset_v1');
  // Another chat saves v2 without approval. The campaign still selects and approves only the exact v1.
  await db.exec(`insert into versions(id,asset_id,version,file_path,width,height,render,created_by)
    values('fixture-asset_v2','fixture-asset',2,'fixture-v2.png',1080,1080,'{"state":"ready"}','${CREATOR}');`);
  const pinned=await api(viewer,'GET',[id,'preparation']);
  assert.equal(pinned.manifest.ads[0].media[0].versionId,'fixture-asset_v1');
  assert.equal(pinned.manifest.ads[0].media[0].libraryStatus,'approved');
  const missingSource=await handleCampaign(client,viewer,'GET',['creative-context'],null,new URLSearchParams({campaignIds:id}));
  assert.equal(missingSource.assets[0].versionId,'fixture-asset_v1');
  assert.equal(missingSource.assets[0].version.editable_source.status,'missing');
  assert.equal(missingSource.assets[0].approved,true);
  await db.exec("update reviews set status='changes' where version_id='fixture-asset_v1'");
  const revoked=await api(viewer,'GET',[id,'preparation']);assert.notEqual(revoked.manifest.manifestHash,compiled.manifest.manifestHash);
  assert.ok(revoked.manifest.issues.some(i=>i.id.endsWith('.approval')));
  await db.close();
});
