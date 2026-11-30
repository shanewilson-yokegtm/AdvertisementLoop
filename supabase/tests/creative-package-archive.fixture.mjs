import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { pgClient } from './pgshim.mjs';

export async function archiveFixture() {
  const db = new PGlite();
  const owner='00000000-0000-0000-0000-000000000101', admin='00000000-0000-0000-0000-000000000102', other='00000000-0000-0000-0000-000000000103';
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid$$;
    grant usage on schema auth,public to anon,authenticated,service_role;
    grant execute on function auth.uid() to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant all on sequences to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort())
    await db.exec(readFileSync(new URL(name,directory),'utf8').split('-- @supabase-only')[0].replace(/^alter publication.*$/gm,''));
  await db.exec(`insert into role_grants values('archive-admin@yokegtm.com','admin');
    insert into auth.users(id,email) values('${owner}','archive-owner@yokegtm.com'),('${admin}','archive-admin@yokegtm.com'),('${other}','archive-other@yokegtm.com');`);
  const as = async (actor,sql,params=[]) => {
    await db.query('select set_config($1,$2,false)', ['request.jwt.claims',JSON.stringify({sub:actor,role:'authenticated'})]);
    await db.exec('set role authenticated');
    try { return await db.query(sql,params); }
    finally { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); }
  };
  const sha='d'.repeat(64), versions={};
  for (const [format,width,height] of [['square',1080,1080],['feed45',1080,1350],['vertical',1080,1920],['reels',1080,1920]]) {
    const asset='archive-'+format;
    await db.query('insert into assets(id,concept_name,kind,format,owner_id,created_by) values($1,$1,$2,$3,$4,$4)',[asset,'static',format==='reels'?'vertical':format,owner]);
    await db.query(`insert into versions(id,asset_id,version,file_path,content_type,width,height,sha256,size_bytes,render,qa)
      values('ignored',$1,0,$2,'image/png',$3,$4,$5,250000,'{"state":"ready"}','[]')`,[asset,asset+'/media.png',width,height,sha]);
    versions[format]=asset+'_v1';
    await db.query("insert into reviews(version_id,status,reviewer) values($1,'approved',$2)",[versions[format],admin]);
    await db.query('select creative_package_record_inspection($1,$2,$3,$4,$5)',[versions[format],sha,width,height,'image/png']);
  }
  const folder=(await as(owner,'select * from create_creative_package($1,$2)',['Ready archive fixture','static'])).rows[0].id;
  await as(owner,'select set_creative_concept($1,$2)',[folder,versions.feed45]);
  await as(admin,'select approve_creative_concept($1)',[folder]);
  for (const [format,version] of Object.entries(versions)) await as(owner,'select set_creative_rendition($1,$2,$3)',[folder,format,version]);
  await as(admin,'select approve_creative_package($1)',[folder]);
  const archive = async (actor,archived,id=folder) => (await as(actor,'select archive_creative_package($1,$2) result',[id,archived])).rows[0].result;
  const read = async () => (await db.query('select to_jsonb(r) result from creative_package_readiness r where id=$1',[folder])).rows[0].result;
  const actor = (id,role='creator') => ({user_id:id,role,email:'fixture@yokegtm.com',display_name:'Fixture'});
  return {db,client:pgClient(db),owner,admin,other,folder,versions,as,archive,read,actor};
}
