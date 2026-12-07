import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setup, fakeMeta, admin, creator } from './publication.fixture.mjs';
import { load } from './load.mjs';
const { publishPaused } = load('src/lib/server/campaign-publication.ts');
const { handleCreativePackages } = load('src/lib/server/creative-packages.ts');

test('changed media blocks before the first Meta mutation, including campaign creation', async () => {
  const env = await setup(); try {
    const a = await env.authorize(), meta = fakeMeta();
    const file = env.client.objects.get('fixture_cost_vertical/media');
    file.bytes = Buffer.from('unapproved replacement'); file.size = file.bytes.length;
    const out = await publishPaused(env.client, env.id, a.authorization.id, { graph: meta.graph, maxEffects: 20 });
    assert.equal(out.status, 'blocked'); assert.match(out.detail, /actual bytes differ/);
    assert.equal(meta.writes().length, 0);
    assert.equal((await env.db.query('select count(*)::int n from campaign_publication_operations')).rows[0].n, 0);
  } finally { await env.db.close(); }
});

test('revoked approval of a folder member blocks even when that shape is not selected for delivery', async () => {
  const env = await setup(); try {
    const a = await env.authorize(), meta = fakeMeta();
    await env.db.query("update reviews set status='changes' where version_id='fixture_work_square_v1'");
    const plan = await env.pub(admin, 'GET', []);
    assert.equal(plan.ready, false); assert.match(plan.blockers.join(' '), /complete approved asset/);
    const out = await publishPaused(env.client, env.id, a.authorization.id, { graph: meta.graph });
    assert.equal(out.status, 'blocked'); assert.equal(meta.writes().length, 0);
  } finally { await env.db.close(); }
});

test('folder approval inspects actual dimensions and refuses a portrait file labeled as a feed export', async () => {
  const env = await setup(); try {
    const bytes = readFileSync(new URL('./media-fixtures/vertical.png', import.meta.url));
    const hash = createHash('sha256').update(bytes).digest('hex');
    await env.db.query('insert into assets(id,concept_name,kind,format,created_by,owner_id) values($1,$2,$3,$4,$5,$5)', ['forged_feed', 'Forged feed', 'static', 'feed45', creator.user_id]);
    await env.db.query(`insert into versions(id,asset_id,version,file_path,width,height,content_type,sha256,render,created_by) values('forged_feed_v1','forged_feed',1,'forged_feed/media',1080,1350,'image/png',$1,'{"state":"ready"}',$2)`, [hash, creator.user_id]);
    await env.db.query("insert into reviews(version_id,status,reviewer) values('forged_feed_v1','approved',$1)", [admin.user_id]);
    env.client.objects.set('forged_feed/media', { bytes, size: bytes.length, mimetype: 'image/png' });
    const p = await handleCreativePackages(env.client, creator, 'POST', [], { name: 'Forged dimensions', kind: 'static',versionId:'forged_feed_v1' });
    await handleCreativePackages(env.client, admin, 'POST', [p.id, 'approve-concept'], {});
    for (const format of ['square', 'feed45', 'vertical', 'reels']) await handleCreativePackages(env.client, creator, 'POST', [p.id, 'renditions'], {
      format, versionId: format === 'feed45' ? 'forged_feed_v1' : `fixture_work_${format}_v1`,
    });
    await assert.rejects(handleCreativePackages(env.client, admin, 'POST', [p.id, 'approve'], {}), /actual encoding or dimensions/);
    const saved = await env.client.from('creative_package_readiness').select('*').eq('id', p.id).maybeSingle();
    assert.equal(saved.data.state, 'production'); assert.equal(saved.data.ready, false);
  } finally { await env.db.close(); }
});

test('the API cannot accept a client supplied successful inspection or approve a missing rendition', async () => {
  const env = await setup(); try {
    const p = (await env.client.rpc('create_creative_package',{p_name:'Incomplete',p_kind:'static',p_actor:creator.user_id})).data;
    await env.client.rpc('set_creative_concept',{p_id:p.id,p_version:'fixture_work_feed45_v1',p_actor:creator.user_id});
    await handleCreativePackages(env.client, admin, 'POST', [p.id, 'approve-concept'], {});
    await assert.rejects(handleCreativePackages(env.client, admin, 'POST', [p.id, 'approve'], { inspected: true }), { status: 400, code: 'invalid' });
    await assert.rejects(handleCreativePackages(env.client, admin, 'POST', [p.id, 'approve'], {}), { status: 409, code: 'folder_incomplete' });
  } finally { await env.db.close(); }
});
