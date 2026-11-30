import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

test('approved folders require complete inspected reviewed assets and enforce ownership', async () => {
  const db = new PGlite();
  const creator='00000000-0000-0000-0000-000000000001', admin='00000000-0000-0000-0000-000000000002', other='00000000-0000-0000-0000-000000000003';
  try {
    await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
      create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
      create function auth.uid() returns uuid language sql stable as $$select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid$$;
      grant usage on schema auth,public to anon,authenticated,service_role;
      grant execute on function auth.uid() to anon,authenticated,service_role;
      alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
      alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
      alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
    const dir = new URL('../migrations/',import.meta.url);
    for (const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(f,dir),'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm,''));
    await db.exec(`insert into role_grants values('admin@yokegtm.com','admin'); insert into auth.users(id,email) values('${creator}','one@yokegtm.com'),('${admin}','admin@yokegtm.com'),('${other}','other@yokegtm.com');`);
    const as = async (actor, sql, params=[]) => {
      await db.query('select set_config($1,$2,false)', ['request.jwt.claims',JSON.stringify({sub:actor,role:'authenticated'})]);
      await db.exec('set role authenticated');
      try { return await db.query(sql,params); }
      finally { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); }
    };
    const make = async (label,kind='static') => (await as(creator,'select * from public.create_creative_package($1,$2)',[label,kind])).rows[0].id;
    const sha='a'.repeat(64);
    const p=await make('Complete concept');
    assert.equal((await as(creator,'select state from creative_packages where id=$1',[p])).rows[0].state,'concept');
    await assert.rejects(as(creator,"update creative_packages set state='approved' where id=$1",[p]),/permission denied/);
    await assert.rejects(as(creator,'select approve_creative_concept($1,$2)',[p,admin]),/Approver permission/);
    await assert.rejects(as(creator,'select approve_creative_package($1)',[p]),/Approver permission/);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[p]),/Approve the concept/);
    await assert.rejects(as(admin,'select approve_creative_concept($1)',[p]),/saved concept preview/);
    await assert.rejects(as(creator,'select create_creative_package_asset($1,$2,$3,$4)',[p,'Premature square','static','square']),/Approve the concept before creating/);
    const preview=await asset('preview','feed45',1080,1350);
    await assert.rejects(as(other,'select set_creative_concept($1,$2)',[p,preview]),/owner or admin/);
    await as(creator,'select set_creative_concept($1,$2)',[p,preview]);
    assert.equal((await as(creator,'select concept_version_id from creative_package_readiness where id=$1',[p])).rows[0].concept_version_id,preview);
    assert.equal((await as(creator,'select count(*)::int n from creative_package_assets where package_id=$1',[p])).rows[0].n,1);
    await assert.rejects(as(creator,'insert into creative_package_assets values($1,$2)',[p,'preview']),/permission denied/);
    const production=(await as(admin,'select approve_creative_concept($1) result',[p])).rows[0].result;
    assert.deepEqual(production.requirements.map(r=>[r.format,r.width,r.height]),[['square',1080,1080],['feed45',1080,1350],['stories',1080,1920],['reels',1080,1920]]);
    assert.equal(production.state,'production');
    assert.equal(production.conceptVersionId,preview);
    await assert.rejects(as(creator,'select set_creative_concept($1,$2)',[p,preview]),/immutable/);
    const generated=(await as(creator,'select * from create_creative_package_asset($1,$2,$3,$4)',[p,'Approved native square','static','square'])).rows[0];
    assert.equal(generated.owner_id,creator);
    assert.equal((await as(creator,'select asset_id from creative_package_assets where package_id=$1 and asset_id=$2',[p,generated.id])).rows[0].asset_id,generated.id);
    await assert.rejects(as(other,'select create_creative_package_asset($1,$2,$3,$4)',[p,'Unowned','static','square']),/owner or admin/);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[p]),/missing asset/);
    async function asset(id,format,w,h,mime='image/png',kind='static',qa=[],reviewed=true) {
      await db.query('insert into assets(id,concept_name,kind,format,owner_id,created_by) values($1,$1,$2,$3,$4,$4)',[id,kind,format,creator]);
      await db.query(`insert into versions(id,asset_id,version,file_path,content_type,width,height,sha256,render,qa) values('ignored',$1,0,$2,$3,$4,$5,$6,'{"state":"ready"}',$7::jsonb)`,[id,id+'/media',mime,w,h,sha,JSON.stringify(qa)]);
      if (reviewed && !qa.some(q=>q.status==='fail')) await db.query("insert into reviews(version_id,status,reviewer) values($1,'approved',$2)",[id+'_v1',admin]);
      return id+'_v1';
    }
    const square=await asset('square','square',1080,1080),feed=await asset('feed','feed45',1080,1350),vertical=await asset('vertical','vertical',1080,1920);
    for (const [format,id] of [['square',square],['feed45',feed],['vertical',vertical]]) {
      await assert.rejects(as(other,'select set_creative_rendition($1,$2,$3)',[p,format,id]),/owner or admin/);
      await as(creator,'select set_creative_rendition($1,$2,$3)',[p,format,id]);
    }
    await assert.rejects(as(creator,'insert into creative_package_renditions values($1,$2,$3)',[p,'square',square]),/permission denied/);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[p]),/server media inspection/);
    await assert.rejects(as(admin,'select creative_package_record_inspection($1,$2,1080,1080,$3)',[square,sha,'image/png']),/permission denied/);
    await assert.rejects(db.query('select creative_package_record_inspection($1,$2,1080,1350,$3)',[square,sha,'image/png']),/does not match/);
    for (const [id,h] of [[square,1080],[feed,1350],[vertical,1920]]) await db.query('select creative_package_record_inspection($1,$2,1080,$3,$4)',[id,sha,h,'image/png']);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[p]),/reels: missing asset/);
    await assert.rejects(as(creator,'select set_creative_rendition($1,$2,$3)',[p,'reels',vertical]),/unique/);
    const reels=await asset('reels','vertical',1080,1920);
    await as(creator,'select set_creative_rendition($1,$2,$3)',[p,'reels',reels]);
    await db.query('select creative_package_record_inspection($1,$2,1080,1920,$3)',[reels,sha,'image/png']);
    await as(admin,'select approve_creative_package($1)',[p]);
    const ready=(await as(creator,'select ready,blockers from creative_package_readiness where id=$1',[p])).rows[0];
    assert.equal(ready.ready,true); assert.deepEqual(ready.blockers,[]);
    assert.equal((await as(creator,'select creative_package_for_versions($1::jsonb) id',[JSON.stringify([feed,vertical])])).rows[0].id,p);
    for(const invalid of [[],[null],[''],[1]]) await assert.rejects(as(creator,'select creative_package_for_versions($1::jsonb)',[JSON.stringify(invalid)]),/Exact asset versions/);
    await assert.rejects(as(creator,'select set_creative_rendition($1,$2,$3)',[p,'square',square]),/immutable/);
    await assert.rejects(as(creator,'select link_creative_package_asset($1,$2)',[p,'preview']),/immutable/);
    await as(admin,"update reviews set status='changes' where version_id=$1",[vertical]);
    assert.equal((await as(creator,'select ready from creative_package_readiness where id=$1',[p])).rows[0].ready,false);
    await assert.rejects(as(creator,'select creative_package_for_versions($1::jsonb)',[JSON.stringify([feed])]),/complete approved/);
    await as(admin,"update reviews set status='approved' where version_id=$1",[vertical]);
    await as(creator,'update assets set archived=true where id=$1',['square']);
    assert.equal((await as(creator,'select ready from creative_package_readiness where id=$1',[p])).rows[0].ready,false);
    await as(creator,'update assets set archived=false where id=$1',['square']);
    const bad=await asset('wrongframe','feed45',1080,1440);
    await db.query('select creative_package_record_inspection($1,$2,1080,1440,$3)',[bad,sha,'image/png']);
    const incomplete=await make('Wrong feed dimensions');
    await as(creator,'select set_creative_concept($1,$2)',[incomplete,preview]);
    await as(admin,'select approve_creative_concept($1)',[incomplete]);
    for (const [format,id] of [['square',square],['feed45',bad],['vertical',vertical]]) await as(creator,'select set_creative_rendition($1,$2,$3)',[incomplete,format,id]);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[incomplete]),/incorrect dimensions/);
    await assert.rejects(as(creator,'select creative_package_for_versions($1::jsonb)',[JSON.stringify([feed,bad])]),/complete approved/);
    const low=await asset('lowresolution','square',100,100);
    await as(creator,'select set_creative_rendition($1,$2,$3)',[incomplete,'square',low]);
    await assert.rejects(as(admin,'select approve_creative_package($1)',[incomplete]),/incorrect dimensions/);
    assert.equal((await db.query('select count(*)::int n from creative_packages where state=\'approved\'')).rows[0].n,1);
    const failedPreview=await asset('failed-preview','feed45',1080,1350,'image/png','static',[{status:'fail',message:'clipped text'}]);
    const beforeFailed=(await db.query('select count(*)::int n from creative_packages')).rows[0].n;
    await assert.rejects(as(creator,'select submit_creative_concept($1,$2,$3)',['Unpolished concept','static',failedPreview]),/failed quality checks/);
    assert.equal((await db.query('select count(*)::int n from creative_packages')).rows[0].n,beforeFailed);

    // Approval and production setup commit together, preserving the original asset owner.
    const seed=await asset('approval-seed','feed45',1080,1350,'image/png','static',[],false);
    const approve=async(actor,assetId,versionId)=>(await as(actor,'select approve_asset_for_production($1,$2) result',[assetId,versionId])).rows[0].result;
    await assert.rejects(as(creator,'select approve_asset_for_production($1,$2,$3)',['approval-seed',seed,admin]),/Approver permission/);
    const flow=await approve(admin,'approval-seed',seed);
    assert.equal(flow.folder.owner_id,creator); assert.equal(flow.folder.state,'production');
    assert.equal(flow.folder.concept_version_id,seed); assert.equal(flow.folder.concept_approved_by,admin);
    assert.equal(flow.folder.approved_at,null); assert.deepEqual(flow.missingFormats,['square','stories','reels']);
    assert.deepEqual(flow.renditions.map(r=>[r.format,r.version_id]),[['feed45',seed]]);
    assert.equal((await db.query('select status,reviewer from reviews where version_id=$1',[seed])).rows[0].reviewer,admin);
    const folderCount=(await db.query('select count(*)::int n from creative_packages')).rows[0].n;
    const reviewCount=(await db.query('select count(*)::int n from review_history where version_id=$1',[seed])).rows[0].n;
    assert.equal((await approve(admin,'approval-seed',seed)).folder.id,flow.folder.id);
    assert.equal((await db.query('select count(*)::int n from creative_packages')).rows[0].n,folderCount);
    assert.equal((await db.query('select count(*)::int n from review_history where version_id=$1',[seed])).rows[0].n,reviewCount);
    await assert.rejects(approve(admin,'preview',seed),/does not belong/);

    // A rendition review reuses the folder without replacing its approved preview.
    const flowSquare=await asset('approval-square','square',1080,1080),flowVertical=await asset('approval-vertical','vertical',1080,1920,'image/png','static',[],false);
    for (const [format,version] of [['square',flowSquare],['stories',flowVertical],['reels',await asset('flow-reels','vertical',1080,1920)]]) await as(creator,'select set_creative_rendition($1,$2,$3)',[flow.folder.id,format,version]);
    const reviewedRendition=await approve(admin,'approval-vertical',flowVertical);
    assert.equal(reviewedRendition.folder.id,flow.folder.id); assert.equal(reviewedRendition.folder.concept_version_id,seed);
    assert.deepEqual(reviewedRendition.source,{assetId:'approval-seed',versionId:seed});
    assert.deepEqual(reviewedRendition.missingFormats,[]);
    for(const [version,h] of [[seed,1350],[flowSquare,1080],[flowVertical,1920],['flow-reels_v1',1920]]) await db.query('select creative_package_record_inspection($1,$2,1080,$3,$4)',[version,sha,h,'image/png']);
    await as(admin,'select approve_creative_package($1)',[flow.folder.id]);
    const finishedRepeat=await approve(admin,'approval-vertical',flowVertical);
    assert.equal(finishedRepeat.folder.state,'approved'); assert.equal(finishedRepeat.folder.concept_version_id,seed);

    // Existing explicit member files can be reused, but same-name files are never discovered.
    const reuseSeed=await asset('explicit-seed','feed45',1080,1350,'image/png','static',[],false);
    const reuseSquare=await asset('explicit-square','square',1080,1080,'image/png','static',[],false);
    await asset('unlinked-vertical','vertical',1080,1920);
    const existing=await make('An explicitly linked concept');
    for(const id of ['explicit-seed','explicit-square']) await as(creator,'select link_creative_package_asset($1,$2)',[existing,id]);
    await db.query("update members set role='approver' where user_id=$1",[other]);
    const reused=await approve(other,'explicit-seed',reuseSeed);
    assert.equal(reused.folder.id,existing); assert.equal(reused.folder.owner_id,creator);
    assert.deepEqual(reused.missingFormats,['stories','reels']);
    assert.equal(reused.renditions.find(r=>r.format==='square').version_id,reuseSquare);
    assert.equal((await db.query('select count(*)::int n from reviews where version_id=$1',[reuseSquare])).rows[0].n,0);

    // Invalid or ambiguous context leaves both review and production state unchanged.
    const badSeed=await asset('ambiguous-seed','feed45',1080,1350,'image/png','static',[],false);
    for(const name of ['First explicit folder','Second explicit folder']) {const id=await make(name);await as(creator,'select link_creative_package_asset($1,$2)',[id,'ambiguous-seed']);}
    await assert.rejects(approve(admin,'ambiguous-seed',badSeed),/multiple folders/);
    assert.equal((await db.query('select count(*)::int n from reviews where version_id=$1',[badSeed])).rows[0].n,0);
    const brokenSeed=await asset('broken-assignment-seed','feed45',1080,1350,'image/png','static',[],false);
    const brokenFolder=await make('Wrong native assignment');
    await as(creator,'select link_creative_package_asset($1,$2)',[brokenFolder,'broken-assignment-seed']);
    await db.query('insert into creative_package_renditions(package_id,format,version_id) values($1,$2,$3)',[brokenFolder,'feed45',bad]);
    await assert.rejects(approve(admin,'broken-assignment-seed',brokenSeed),/not a compatible ready native file/);
    assert.equal((await db.query('select state from creative_packages where id=$1',[brokenFolder])).rows[0].state,'concept');
    assert.equal((await db.query('select count(*)::int n from reviews where version_id=$1',[brokenSeed])).rows[0].n,0);
    const changed=await asset('changed-seed','feed45',1080,1350,'image/png','static',[],false);
    const pinned=await make('Pinned old exact preview'); await as(creator,'select set_creative_concept($1,$2)',[pinned,changed]);
    await db.query("insert into versions(id,asset_id,version,file_path,content_type,width,height,render) values('ignored','changed-seed',0,'changed-seed/v2','image/png',1080,1350,'{\"state\":\"ready\"}')");
    await assert.rejects(approve(admin,'changed-seed','changed-seed_v2'),/does not match/);
    assert.equal((await db.query('select state from creative_packages where id=$1',[pinned])).rows[0].state,'concept');
    assert.equal((await db.query('select count(*)::int n from reviews where version_id=$1',['changed-seed_v2'])).rows[0].n,0);
    const nonNative=await asset('non-native-seed','feed45',1080,1440,'image/png','static',[],false);
    const nonNativeFlow=await approve(admin,'non-native-seed',nonNative);
    assert.deepEqual(nonNativeFlow.missingFormats,['square','feed45','stories','reels']); assert.deepEqual(nonNativeFlow.renditions,[]);
    await assert.rejects(approve(admin,'failed-preview',failedPreview),/ready for approval/);

    // Legacy fingerprint recovery is technical-only, null-only and server-only.
    await db.query('insert into assets(id,concept_name,kind,format,owner_id,created_by) values($1,$1,$2,$3,$4,$4)',['legacy-metadata','static','feed45',creator]);
    await db.query(`insert into versions(id,asset_id,version,file_path,width,height,content_type,size_bytes,source,copy,render) values('ignored','legacy-metadata',0,'legacy-metadata/media',1080,1350,'image/png',12345,'{"source_note_sha256":"old-pre-tagging-note"}','{"headline":"Preserve me"}','{"state":"ready"}')`);
    await db.query("insert into reviews(version_id,status,reviewer) values('legacy-metadata_v1','approved',$1)",[admin]);
    const oldMedia=(await db.query("select * from versions where id='legacy-metadata_v1'")).rows[0];
    const oldReview=(await db.query("select * from reviews where version_id='legacy-metadata_v1'")).rows[0];
    const recoverArgs=['legacy-metadata_v1','legacy-metadata/media','c'.repeat(64),1080,1350,'image/png',12345];
    const recoverSql='select * from recover_version_media_metadata($1,$2,$3,$4,$5,$6,$7)';
    await assert.rejects(as(admin,recoverSql,recoverArgs),/permission denied/);
    await assert.rejects(db.query(recoverSql,[...recoverArgs.slice(0,1),'legacy-metadata/replacement',...recoverArgs.slice(2)]),/exact saved media path/);
    const recovered=(await db.query(recoverSql,recoverArgs)).rows[0];
    assert.equal(recovered.sha256,'c'.repeat(64));
    assert.deepEqual({...recovered,sha256:oldMedia.sha256},oldMedia);
    assert.deepEqual((await db.query("select * from reviews where version_id='legacy-metadata_v1'")).rows[0],oldReview);
    await db.query(recoverSql,recoverArgs);
    assert.equal((await db.query("select count(*)::int n from app_private.version_media_metadata_recoveries where version_id='legacy-metadata_v1'")).rows[0].n,1);
    for(const [index,value] of [[2,'d'.repeat(64)],[3,1920],[5,'image/jpeg'],[6,12346]]) {
      const changed=[...recoverArgs];changed[index]=value;
      await assert.rejects(db.query(recoverSql,changed),/existing saved fingerprint/);
    }
    await db.query("select set_config('app_private.media_metadata_recovery','legacy-metadata_v1',true)");
    await assert.rejects(db.query("update versions set copy='{}' where id='legacy-metadata_v1'"),/append-only/);
    await assert.rejects(db.query("update versions set sha256=$1 where id='legacy-metadata_v1'",['d'.repeat(64)]),/append-only/);
    await db.query("select set_config('app_private.media_metadata_recovery','',true)");
    await assert.rejects(db.query("delete from app_private.version_media_metadata_recoveries where version_id='legacy-metadata_v1'"),/immutable|append-only/);
  } finally { await db.close(); }
});
