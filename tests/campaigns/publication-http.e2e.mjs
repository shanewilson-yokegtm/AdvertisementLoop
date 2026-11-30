// Actual localhost HTTP, personal token authentication, campaign router, every migration, Postgres journal,
// and real Graph transport encoding. Meta and Storage remain explicit local stand-ins; no live writes occur.
import http from 'node:http';
import assert from 'node:assert/strict';
import {setup,fakeMeta,creator,admin} from './publication.fixture.mjs';
import {load} from './load.mjs';
const {authenticate,ApiError}=load('src/lib/server/api.ts');
const {handleCampaign}=load('src/lib/server/campaign-api.ts');
const env=await setup(),meta=fakeMeta();let checks=0;
const check=(label,fn)=>{fn();checks++;console.log('PASS '+label);};
async function token(actor) {
  await env.db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:actor.user_id,role:'authenticated'})]);
  const result=await env.db.query("select token from api_token_create('publication-e2e')");
  await env.db.exec("select set_config('request.jwt.claims','',false)");return result.rows[0].token;
}
const tokens={creator:await token(creator),admin:await token(admin)};
const server=http.createServer(async(req,res)=>{
  try {
    const actor=await authenticate(env.client,req.headers.authorization||null);
    const url=new URL(req.url,'http://local');
    const prefix='/api/v1/campaigns/';if(!url.pathname.startsWith(prefix))throw new ApiError(404,'not_found','Unknown route');
    const chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks).toString();
    const result=await handleCampaign(env.client,actor,req.method,url.pathname.slice(prefix.length).split('/').filter(Boolean),raw?JSON.parse(raw):null,url.searchParams,{graph:meta.graph,maxEffects:3});
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
  }catch(e){res.writeHead(e instanceof ApiError?e.status:500,{'Content-Type':'application/json'}).end(JSON.stringify({error:e.code||'error',message:e instanceof ApiError?e.message:'Test server error'}));}
});
try {
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const base=`http://127.0.0.1:${server.address().port}/api/v1/campaigns/${env.id}`;
  async function request(who,method,path,body) {
    const r=await fetch(base+path,{method,headers:{...(who?{Authorization:'Bearer '+tokens[who]}:{}),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    return {status:r.status,data:await r.json()};
  }
  const anonymous=await request(null,'GET','/publication');
  check('anonymous publication request is rejected',()=>{assert.equal(anonymous.status,401);});
  const plan=await request('admin','GET','/publication');
  check('authenticated plan preserves measurement and exact rendition count',()=>{assert.equal(plan.status,200);assert.equal(plan.data.plan.measurement.target,39);assert.equal(plan.data.plan.ads[0].media.length,2);});
  const body={expectedRevision:3,requestKey:'http-explicit-publish',fingerprint:plan.data.fingerprint,personConfirmed:true};
  assert.equal((await request('creator','POST','/publication/authorize',body)).status,403);checks++;console.log('PASS creator cannot authorize publication');
  const authorized=await request('admin','POST','/publication/authorize',body);
  check('approver receives a delivery-OFF authorization',()=>{assert.equal(authorized.status,200);assert.equal(authorized.data.authorization.mode,'publish_paused');});
  const replay=await request('admin','POST','/publication/authorize',body);
  check('lost authorization response can be replayed without a second grant',()=>{assert.equal(replay.data.repeated,true);assert.equal(replay.data.authorization.id,authorized.data.authorization.id);});
  let out;
  for(let i=0;i<8;i++){
    out=await request('creator','POST','/publication/run',{authorizationId:authorized.data.authorization.id});
    assert.equal(out.status,200);if(out.data.status==='published_paused')break;
    assert.equal(out.data.status,'in_progress');
  }
  check('resumable authenticated HTTP run verifies a mixed-media hierarchy OFF',()=>{assert.equal(out.data.status,'published_paused');assert.equal(out.data.delivery,'OFF');assert.equal(out.data.ads.length,2);assert.equal(out.data.previewRefs.length,4);});
  const writes=meta.writes().length;
  await request('creator','POST','/publication/run',{authorizationId:authorized.data.authorization.id});
  check('retry produces no duplicate Meta objects',()=>{assert.equal(meta.writes().length,writes);});
  const resumed=await request('creator','GET','/publication');
  check('another authenticated read retrieves the same saved verification and grant',()=>{assert.equal(resumed.data.lastVerification.evidence.matches,true);assert.equal(resumed.data.authorization.id,authorized.data.authorization.id);});
  assert.equal((await request('admin','POST','/publication/activate',{authorizationId:authorized.data.authorization.id})).status,404);
  check('there is no native activation endpoint or active create request',()=>{for(const c of meta.writes().filter(c=>['campaigns','adsets','ads'].some(e=>c.path.endsWith('/'+e))))assert.equal(c.params.status,'PAUSED');});
  console.log(`\n${checks} publication HTTP checks passed; no live Meta calls.`);
}finally{await new Promise(resolve=>server.close(resolve));await env.db.close();}
