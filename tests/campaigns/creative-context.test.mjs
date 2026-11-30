import test from 'node:test';
import assert from 'node:assert/strict';
import {load} from './load.mjs';
const {campaignCreativeContext} = load('src/lib/server/campaign-creative-context.ts');
const actor={user_id:'viewer',role:'viewer',display_name:'Viewer'};
function fixture(count) {
  const refs=Array.from({length:count},(_,i)=>({assetId:'asset_'+i,versionId:'asset_'+i+'_v1'}));
  const tables={assets:refs.map(r=>({id:r.assetId,concept_name:'Existing concept',kind:'static',format:'square',owner_id:'owner',archived:false})),
    versions:refs.map(r=>({id:r.versionId,asset_id:r.assetId,version:1,file_path:r.assetId+'/media.png',source:{editable_path:r.assetId+'/source.zip'},copy:{headlines:['Existing headline']},render:{state:'ready'},qa:[]})),
    reviews:refs.map(r=>({version_id:r.versionId,status:'approved'})),members:[{user_id:'owner',display_name:'Owner'}],comments:[],version_sources:[]};
  const calls=[];let storageError=false;let migrationMissing=false;
  const db={from:table=>{
    calls.push(table);const builder={select:()=>builder,in:()=>builder,eq:()=>builder,order:()=>builder,limit:()=>builder,
      then:resolve=>Promise.resolve({data:tables[table],error:table==='version_sources'&&migrationMissing?{code:'42P01',message:'relation does not exist'}:null}).then(resolve)};return builder;
  },storage:{from:()=>({createSignedUrls:async paths=>{calls.push('storage');return storageError?{data:null,error:{message:'Unavailable'}}:{data:paths.map(path=>({path,signedUrl:'https://signed.test/'+path})),error:null};}})}};
  return {refs,tables,calls,db,failStorage:()=>{storageError=true;},omitMigration:()=>{migrationMissing=true;}};
}
test('exact media, saved copy and sources arrive in one read with constant database calls as the selection grows',async()=>{
  let baseline;
  for (const n of [1,20]) {
    const f=fixture(n);const result=await campaignCreativeContext(f.db,actor,[],f.refs);
    assert.equal(result.assets.length,n);assert.equal(result.assets[0].approved,true);
    assert.deepEqual(result.assets[0].version.copy,{headlines:['Existing headline']});
    assert.match(result.assets[0].version.editable_url,/source.zip$/);
    assert.equal(result.assets[0].version.editable_source.status,'available');
    assert.equal(result.assets[0].youCanManage,false);
    assert.equal(result.assets[0].processing,undefined);
    assert.equal(f.calls.includes('processing'),false);
    if (baseline) assert.deepEqual(f.calls,baseline); else baseline=f.calls;
  }
});
test('a reader deployed before the recovery migration preserves existing source and reports the deployment gap',async()=>{
  const f=fixture(1);f.omitMigration();
  const result=await campaignCreativeContext(f.db,actor,[],f.refs);
  assert.equal(result.assets[0].version.source_recovery_unavailable,true);
  assert.equal(result.assets[0].version.editable_source.status,'available');
  assert.match(result.assets[0].version.editable_url,/source.zip$/);
});
test('wrong asset/version joins stay missing; storage failure is unavailable, never fabricated source',async()=>{
  const f=fixture(1);f.failStorage();
  const unavailable=await campaignCreativeContext(f.db,actor,[],f.refs);
  assert.equal(unavailable.assets[0].version.editable_url,null);
  assert.equal(unavailable.assets[0].version.editable_source.status,'unavailable');
  const wrong=await campaignCreativeContext(f.db,actor,[],[{assetId:'wrong_asset',versionId:f.refs[0].versionId}]);
  assert.deepEqual(wrong.assets,[{assetId:'wrong_asset',versionId:f.refs[0].versionId,status:'missing',approved:false}]);
});
