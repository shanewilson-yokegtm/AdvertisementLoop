import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pgClient } from '../../supabase/tests/pgshim.mjs';
import { load } from './load.mjs';
const { emptyHostingBrief } = load('src/lib/campaigns/hosting-contracts.ts');
const { handleCampaign } = load('src/lib/server/campaign-api.ts');
const { handlePublication } = load('src/lib/server/campaign-publication.ts');
const { metaPublicationGraph } = load('src/lib/server/meta-publication.ts');
const { handleCreativePackages } = load('src/lib/server/creative-packages.ts');
export const creator={user_id:'00000000-0000-0000-0000-000000000001',role:'creator',email:'one@yokegtm.com',display_name:'One'};
export const admin={user_id:'00000000-0000-0000-0000-000000000002',role:'admin',email:'admin@yokegtm.com',display_name:'Admin'};
export const viewer={...creator,role:'viewer'};
export const profile={accountId:'123456789',pageId:'987654321',instagramUserId:null,objective:'OUTCOME_LEADS',optimizationGoal:'OFFSITE_CONVERSIONS',
  pixelId:'111111111',customConversionId:null,customEventType:'LEAD',conversionEvidenceRef:'Fixture accepted signup receipt',
  attribution:[{event_type:'CLICK_THROUGH',window_days:7}],audience:{ageMin:18,ageMax:65,customAudienceIds:[],excludedAudienceIds:[],interestIds:[]},
  placements:[{platform:'facebook',position:'feed',format:'feed45'},{platform:'facebook',position:'story',format:'vertical'}]};
export function preparation() {
  const iso=n=>new Date(Date.now()+n*86400_000).toISOString();
  return {...emptyHostingBrief('Fixture only: preserve 39 qualified signups; compare Work and Cost with unchanged copy.'),decisionsCurrent:true,
    initiativeKey:'fixture_test',campaignKey:'work_cost',channel:'meta',hypothesis:'Compare work and cost messages.',
    audienceKey:'gtm_builders',audienceDefinition:'People building GTM workflows',offer:'Join the waitlist',primaryOutcome:'qualified_signup',countries:['CA'],
    destination:null,budget:{currency:'CAD',amountMinor:150000,type:'lifetime',ceilingMinor:150000},timezone:'America/Vancouver',startsAt:iso(1),spendEndsAt:iso(7),analyzeAfter:iso(8),
    measurement:{primaryMeasure:'qualified_signup',target:39,qualificationRule:'Personally builds GTM workflows.',evaluationWindow:{startsAt:iso(1),endsAt:iso(8),timezone:'America/Vancouver'},secondaryMeasures:['qualified CPL']},
    requiredFormats:['feed45','vertical'],experiment:{kind:'creative_comparison',allocation:'platform_optimized',arms:[
      {key:'work',destination:'https://example.test/work',weight:50},{key:'cost',destination:'https://example.test/cost',weight:50}],assignmentEvidenceRef:null},
    ads:['work','cost'].map((key,index)=>({key,conceptKey:key,variantKey:'original',armKey:key,kind:index?'motion':'static',disposition:'included',
      primaryText:`Original ${key} copy. Preserve exactly.`,headline:`Original ${key} headline`,cta:'Learn more',
      renditions:['feed45','vertical'].map(format=>({format,assetId:`fixture_${key}_${format}`,versionId:`fixture_${key}_${format}_v1`}))}))};
}
export async function setup(prepChanges={}) {
  const db=new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth,public to anon,authenticated,service_role; grant execute on function auth.uid() to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
  const dir=new URL('../../supabase/migrations/',import.meta.url);
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm,''));
  await db.exec(`insert into role_grants values('admin@yokegtm.com','admin'); insert into auth.users(id,email) values('${creator.user_id}','${creator.email}'),('${admin.user_id}','${admin.email}');`);
  const client=pgClient(db),q=new URLSearchParams();
  const prep={...preparation(),...prepChanges};
  for(const ad of prep.ads) {
   const allRenditions = [...ad.renditions];
   for (const format of ['square','feed45','vertical','reels']) if (!allRenditions.some(r => r.format === format)) allRenditions.push({format,assetId:`fixture_${ad.key}_${format}`,versionId:`fixture_${ad.key}_${format}_v1`});
   for(const r of allRenditions) {
    const mediaFormat = r.format === 'reels' ? 'vertical' : r.format;
    const bytes=readFileSync(new URL(`./media-fixtures/${mediaFormat}.${ad.kind==='static'?'png':'mp4'}`,import.meta.url)),sha=createHash('sha256').update(bytes).digest('hex'),mime=ad.kind==='static'?'image/png':'video/mp4';
    await db.query('insert into assets(id,concept_name,kind,format,created_by,owner_id) values($1,$2,$3,$4,$5,$5)',[r.assetId,ad.key,ad.kind,mediaFormat,creator.user_id]);
    await db.query(`insert into versions(id,asset_id,version,file_path,width,height,content_type,sha256,render,created_by) values($1,$2,1,$3,1080,$4,$5,$6,'{"state":"ready"}',$7)`,
      [r.versionId,r.assetId,r.assetId+'/media',r.format==='square'?1080:r.format==='feed45'?1350:1920,mime,sha,creator.user_id]);
    await db.query("insert into reviews(version_id,status,reviewer) values($1,'approved',$2)",[r.versionId,admin.user_id]);
    client.objects.set(r.assetId+'/media',{bytes,size:bytes.length,mimetype:mime});
   }
   const created = await client.rpc('create_creative_package',{p_name:ad.key,p_kind:ad.kind,p_actor:creator.user_id});
   if(created.error)throw new Error(created.error.message);
   const packageId=created.data.id;
   const preview=await client.rpc('set_creative_concept',{p_id:packageId,p_version:allRenditions[0].versionId,p_actor:creator.user_id});
   if(preview.error)throw new Error(preview.error.message);
   const approvedConcept=await client.rpc('approve_creative_concept',{p_id:packageId,p_actor:admin.user_id});
   if(approvedConcept.error)throw new Error(approvedConcept.error.message);
   for(const r of allRenditions) {
    const attached=await client.rpc('set_creative_rendition',{p_id:packageId,p_format:r.format,p_version:r.versionId,p_actor:creator.user_id});
    if(attached.error)throw new Error(attached.error.message);
   }
   await handleCreativePackages(client,admin,'POST',[packageId,'approve'],{});
  }
  const api=(a,m,p,b)=>handleCampaign(client,a,m,p,b,q);
  let saved=await api(creator,'POST',[],{title:'Fixture publication',requestKey:'fixture-create-publish'}); const id=saved.state.id;
  const send=(a,revision,key,command)=>api(a,'POST',[id,'commands'],{expectedRevision:revision,requestKey:key,command});
  saved=await send(creator,1,'fixture-save-preparation',{type:'save_preparation',preparation:prep});
  saved=await send(admin,2,'fixture-save-profile',{type:'save_publication_profile',profile});
  const pub=async(a,m,path,b,deps={})=>handleCampaign(client,a,m,[id,'publication',...path],b,q,deps);
  const authorize=async()=>{const p=await pub(admin,'GET',[]);return pub(admin,'POST',['authorize'],{expectedRevision:3,requestKey:'fixture-authorize-pub',fingerprint:p.fingerprint,personConfirmed:true});};
  return {db,client,id,prep,api,send,pub,authorize};
}

/** Exercises the real HTTP encoding/transport with an in-memory Graph server; no account or provider is contacted. */
export function fakeMeta(fault={}) {
  const objects=new Map(),calls=[];let sequence=1000000000;let ready=true;let dropped=false;
  const config={token:'fixture-secret-not-for-output',accountId:profile.accountId,pageId:profile.pageId,version:'v26.0',enabled:true};
  const response=data=>new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
  const fetcher=async(url,opts)=>{
    const u=new URL(url),path=u.pathname.split('/').slice(2).join('/');
    const params=opts.method==='POST'?Object.fromEntries(new URLSearchParams(opts.body)):Object.fromEntries(u.searchParams);
    const decoded=Object.fromEntries(Object.entries(params).map(([k,v])=>{try{return [k,JSON.parse(v)];}catch{return [k,v];}}));
    calls.push({method:opts.method,path,params:decoded});
    if(opts.method==='GET') {
      if(path===`act_${profile.accountId}`)return response({id:path,currency:'CAD',timezone_name:'America/Vancouver',account_status:1,user_tasks:['ADVERTISE'],...fault.account});
      if(path==='me/permissions')return response({data:fault.permissions||[{permission:'ads_management',status:'granted'}]});
      if(path===profile.pageId)return response({id:profile.pageId,...fault.page});
      if(path.endsWith('/adspixels'))return response({data:[{id:profile.pixelId}]});
      if(path.endsWith('/previews'))return response({data:[{body:'<iframe>Fixture preview</iframe>'}]});
      const found=objects.get(path);
      if(!found) return new Response(JSON.stringify({error:{code:100}}),{status:400});
      const result=structuredClone(found);
      if(result.edge==='advideos')result.status={video_status:ready?'ready':'processing'};
      if(fault.readback)fault.readback(result);
      return response(result);
    }
    const edge=path.split('/')[1];const id=String(++sequence);
    if(edge==='adimages')return response({images:{upload:{hash:'image_hash_'+id}}});
    const record={...decoded,id,account_id:profile.accountId,edge};
    if(record.creative){record.creative={id:String(record.creative.creative_id)};record.campaign_id=String(objects.get(String(record.adset_id)).campaign_id);}
    objects.set(id,record);
    if(fault.onCreate)await fault.onCreate(edge,record);
    if(fault.dropResponseFor===edge&&!dropped){dropped=true;throw new Error('network response lost');}
    return response({id});
  };
  return {graph:metaPublicationGraph(config,fetcher),objects,calls,setVideoReady:v=>{ready=v;},config,
    writes:()=>calls.filter(c=>c.method==='POST')};
}
