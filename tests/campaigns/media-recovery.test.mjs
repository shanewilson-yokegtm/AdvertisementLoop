import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {setup,creator,admin} from './publication.fixture.mjs';
import {load} from './load.mjs';
const {handleCreativePackages}=load('src/lib/server/creative-packages.ts');
const {readStoredMedia}=load('src/lib/server/stored-media.ts');
const {inspectStoredCreative}=load('src/lib/server/publication-media-gate.ts');
const bytesFor=f=>readFileSync(new URL(`./media-fixtures/${f}.png`,import.meta.url));

async function legacyFolder(env,{wrongHash=false,wrongGeometry=false}={}) {
  const versions=[];
  for(const format of ['square','feed45','vertical','reels']) {
    const mediaFormat = format === 'reels' ? 'vertical' : format;
    const id='legacy_'+format,bytes=bytesFor(wrongGeometry&&format==='feed45'?'vertical':mediaFormat);
    await env.db.query('insert into assets(id,concept_name,kind,format,owner_id,created_by) values($1,$1,$2,$3,$4,$4)',[id,'static',mediaFormat,creator.user_id]);
    await env.db.query(`insert into versions(id,asset_id,version,file_path,width,height,content_type,size_bytes,sha256,source,copy,render) values('ignored',$1,0,$2,1080,$3,'image/png',$4,$5,'{"source_note_sha256":"do-not-rewrite-this-note"}','{"headline":"Original copy"}','{"state":"ready"}')`,[id,id+'/media',format==='square'?1080:format==='feed45'?1350:1920,bytes.length,wrongHash&&format==='feed45'?'0'.repeat(64):null]);
    await env.db.query("insert into reviews(version_id,status,reviewer) values($1,'approved',$2)",[id+'_v1',admin.user_id]);
    env.client.objects.set(id+'/media',{bytes,size:bytes.length,mimetype:'image/png'});
    versions.push(id+'_v1');
  }
  const folder=await handleCreativePackages(env.client,creator,'POST',[],{name:'Legacy source metadata',kind:'static',versionId:versions[1]});
  await handleCreativePackages(env.client,admin,'POST',[folder.id,'approve-concept'],{});
  for(const [i,format] of ['square','feed45','vertical','reels'].entries()) await handleCreativePackages(env.client,creator,'POST',[folder.id,'renditions'],{format,versionId:versions[i]});
  return {folder,versions};
}

test('inspection recovers missing fingerprints from real stored files without changing approval or creative',async()=>{
  const env=await setup();try {
    const {folder,versions}=await legacyFolder(env);
    const before=(await env.db.query('select * from versions where id=any($1::text[]) order by id',[versions])).rows;
    const reviews=(await env.db.query('select * from reviews where version_id=any($1::text[]) order by version_id',[versions])).rows;
    await assert.rejects(handleCreativePackages(env.client,{...creator,user_id:'00000000-0000-0000-0000-000000000099'},'POST',[folder.id,'inspect'],{}),/owner or an approver/);
    const result=await handleCreativePackages(env.client,creator,'POST',[folder.id,'inspect'],{});
    assert.deepEqual(new Set(result.recoveredVersionIds),new Set(versions));
    assert.equal(result.folder.state,'production');assert.equal(result.folder.approved_at,null);assert.equal(result.folder.ready,false);
    const after=(await env.db.query('select * from versions where id=any($1::text[]) order by id',[versions])).rows;
    for(let i=0;i<after.length;i++) {
      const row=after[i];assert.equal(row.sha256,createHash('sha256').update(env.client.objects.get(row.file_path).bytes).digest('hex'));
      assert.deepEqual({...row,sha256:null},before[i]);
    }
    assert.deepEqual((await env.db.query('select * from reviews where version_id=any($1::text[]) order by version_id',[versions])).rows,reviews);
    assert.deepEqual((await handleCreativePackages(env.client,creator,'POST',[folder.id,'inspect'],{})).recoveredVersionIds,[]);
    const approved=await handleCreativePackages(env.client,admin,'POST',[folder.id,'approve'],{});
    assert.equal(approved.state,'approved');
  }finally{await env.db.close();}
});

test('existing non-null wrong hashes and false dimensions remain blocked during recovery',async()=>{
  for(const options of [{wrongHash:true},{wrongGeometry:true}]) {
    const env=await setup();try {
      const {folder}=await legacyFolder(env,options);
      await assert.rejects(handleCreativePackages(env.client,admin,'POST',[folder.id,'inspect'],{}),options.wrongHash?/actual bytes differ/:/actual encoding or dimensions/);
      const row=(await env.db.query("select sha256 from versions where id='legacy_feed45_v1'")).rows[0];
      assert.equal(row.sha256,options.wrongHash?'0'.repeat(64):null);
      const state=(await env.db.query('select state,approved_at from creative_packages where id=$1',[folder.id])).rows[0];
      assert.equal(state.state,'production');assert.equal(state.approved_at,null);
    }finally{await env.db.close();}
  }
});

test('metadata-bearing PNGs fingerprint final uploaded bytes while pixel content remains identical',async()=>{
  const original=bytesFor('feed45');
  const tagged=await sharp(original).withMetadata({exif:{IFD0:{Artist:'Embedded provenance test'}}}).png().toBuffer();
  assert.notEqual(createHash('sha256').update(original).digest('hex'),createHash('sha256').update(tagged).digest('hex'));
  assert.deepEqual(await sharp(original).raw().toBuffer(),await sharp(tagged).raw().toBuffer());
  const db={storage:{from:()=>({list:async()=>({data:[{name:'tagged.png',metadata:{size:tagged.length,mimetype:'image/png'}}],error:null}),download:async()=>({data:new Blob([tagged]),error:null})})}};
  const facts=await readStoredMedia(db,'asset/tagged.png','image/png',true);
  assert.equal(facts.sha256,createHash('sha256').update(tagged).digest('hex'));assert.equal(facts.width,1080);assert.equal(facts.height,1350);
  await assert.rejects(readStoredMedia(db,'asset/tagged.png','image/png',true,createHash('sha256').update(original).digest('hex')),/actual bytes differ/);
});

test('publication inspection never silently recovers a missing pinned fingerprint',async()=>{
  const env=await setup();try {
    const {folder}=await legacyFolder(env);
    await assert.rejects(inspectStoredCreative(env.client,{assetId:'legacy_feed45',versionId:'legacy_feed45_v1',format:'feed45',width:1080,height:1350,contentType:'image/png',sha256:null},'static','Pinned publication'),/checksum is missing/);
    assert.equal((await env.db.query("select sha256 from versions where id='legacy_feed45_v1'")).rows[0].sha256,null);
    assert.equal((await env.db.query('select state from creative_packages where id=$1',[folder.id])).rows[0].state,'production');
  }finally{await env.db.close();}
});
