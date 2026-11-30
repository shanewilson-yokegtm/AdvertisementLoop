import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveFixture } from './creative-package-archive.fixture.mjs';
import { load } from '../../tests/campaigns/load.mjs';

test('archive endpoint validates exact intent and delegates actor permissions to the real database', async () => {
  const f=await archiveFixture();const {db,client,owner,admin,other,folder,versions,actor}=f;
  const {handleCreativePackages}=load('src/lib/server/creative-packages.ts');
  const {assertCreativePackageReady}=load('src/lib/server/creative-package-gate.ts');
  const call=(who,body,id=folder)=>handleCreativePackages(client,who,'POST',[id,'archive'],body);
  try {
    for(const body of [undefined,{}, {archived:'true'}, {archived:true,owner_id:other}])
      await assert.rejects(call(actor(owner),body),error=>error.status===400);
    await assert.rejects(call(actor(other,'admin'),{archived:true}),error=>error.status===403,'a claimed admin role does not override the stored membership');
    const removed=await call(actor(owner),{archived:true});
    assert.equal(removed.folder.id,folder);assert.equal(removed.folder.ready,false);assert.equal(removed.folder.archived_by,owner);
    await assert.rejects(assertCreativePackageReady(client,Object.values(versions),owner),error=>error.status===409 && error.code==='asset_package_not_ready');
    const retry=await call(actor(owner),{archived:true});assert.equal(retry.folder.archived_at,removed.folder.archived_at);
    const restored=await call(actor(admin,'admin'),{archived:false});
    assert.equal(restored.folder.archived_at,null);assert.equal(restored.folder.ready,true);assert.equal(restored.folder.archived_by,owner);
    await assert.rejects(call(actor(owner),{archived:true},'00000000-0000-4000-8000-000000009999'),error=>error.status===404);
    assert.equal((await db.query('select count(*)::int n from app_private.creative_package_archive_history')).rows[0].n,2);
  } finally {await db.close();}
});
