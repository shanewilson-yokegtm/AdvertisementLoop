import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveFixture } from './creative-package-archive.fixture.mjs';

test('folder removal is reversible, audited, owner-scoped and blocks every final folder gate', async () => {
  const f=await archiveFixture(); const {db,owner,admin,other,folder,versions,as,archive,read}=f;
  try {
    const original=await read(); assert.equal(original.ready,true);
    const content=async()=>({
      members:(await db.query('select * from creative_package_assets where package_id=$1 order by asset_id',[folder])).rows,
      renditions:(await db.query('select * from creative_package_renditions where package_id=$1 order by format',[folder])).rows,
      versions:(await db.query('select * from versions order by id')).rows,
      reviews:(await db.query('select * from reviews order by version_id')).rows,
    });
    const originalContent=await content();
    await assert.rejects(archive(other,true),/owner or an admin/);
    await db.query("update members set role='approver' where user_id=$1",[other]);
    await assert.rejects(archive(other,true),/owner or an admin/,'approvers cannot remove another owner’s folder');
    await assert.rejects(as(other,'select archive_creative_package($1,true,$2)',[folder,admin]),/owner or an admin/,'authenticated callers cannot impersonate the supplied actor');
    await assert.rejects(as(owner,'update creative_packages set archived_at=now() where id=$1',[folder]),/permission denied/);
    await db.exec('set role anon');
    await assert.rejects(db.query('select archive_creative_package($1,true,$2)',[folder,admin]),/permission denied/);
    await db.exec('reset role');

    const removed=await archive(owner,true);
    assert.ok(removed.archived_at); assert.equal(removed.archived_by,owner);
    assert.equal(removed.state,'approved'); assert.equal(removed.ready,false); assert.deepEqual(removed.blockers,['folder: archived']);
    assert.equal(removed.approved_at,original.approved_at); assert.equal(removed.approved_by,original.approved_by);
    const beforeApproval=(await db.query('select count(*)::int n from review_history')).rows[0].n;
    await assert.rejects(as(admin,'select approve_asset_for_production($1,$2)',['archive-feed45',versions.feed45]),
      error=>error.code==='40001' && /Restore this folder from Removed folders before continuing production/.test(error.message));
    assert.deepEqual(await read(),removed,'the failed production continuation does not restore or mutate the removed folder');
    assert.equal((await db.query('select count(*)::int n from review_history')).rows[0].n,beforeApproval,'restore-first failure grants no new review');
    await assert.rejects(as(admin,'select approve_creative_package($1)',[folder]),/folder: archived/);
    await assert.rejects(as(owner,'select creative_package_for_versions($1::jsonb)',[JSON.stringify(Object.values(versions))]),/complete approved/);
    await assert.rejects(archive(other,false),/owner or an admin/);
    assert.equal((await archive(owner,true)).archived_at,removed.archived_at,'retrying removal does not rewrite its audit timestamp');
    assert.equal((await db.query('select count(*)::int n from app_private.creative_package_archive_history')).rows[0].n,1);
    assert.deepEqual(await content(),originalContent,'removal preserves exact files, memberships and reviews');

    const restored=await archive(admin,false);
    assert.equal(restored.archived_at,null); assert.equal(restored.archived_by,owner,'restore retains the original remover');
    assert.equal(restored.ready,true); assert.equal(restored.approved_by,original.approved_by); assert.equal(restored.approved_at,original.approved_at);
    assert.equal(restored.concept_approved_by,original.concept_approved_by); assert.equal(restored.concept_approved_at,original.concept_approved_at);
    assert.deepEqual(await content(),originalContent,'restore adds no asset or review versions');
    assert.deepEqual((await db.query('select archived,actor from app_private.creative_package_archive_history order by id')).rows,
      [{archived:true,actor:owner},{archived:false,actor:admin}]);
    await archive(admin,false);
    assert.equal((await db.query('select count(*)::int n from app_private.creative_package_archive_history')).rows[0].n,2,'restore retries do not duplicate audit events');
    await assert.rejects(db.exec('delete from app_private.creative_package_archive_history'),/append-only/);

    await archive(admin,true);
    await as(admin,"update reviews set status='changes' where version_id=$1",[versions.vertical]);
    const changed=await archive(owner,false);
    assert.equal(changed.ready,false,'restore recomputes current review readiness');
    assert.equal(changed.approved_by,original.approved_by); assert.equal(changed.approved_at,original.approved_at);
    assert.ok(changed.blockers.some(reason=>reason.includes('review approval required')));
    const concept=(await as(owner,'select * from create_creative_package($1,$2)',['Unapproved archive fixture','static'])).rows[0].id;
    await archive(owner,true,concept);const stillConcept=await archive(owner,false,concept);
    assert.equal(stillConcept.state,'concept'); assert.equal(stillConcept.approved_at,null);assert.equal(stillConcept.ready,false,'restoring a draft never approves it');
  } finally {await db.close();}
});
