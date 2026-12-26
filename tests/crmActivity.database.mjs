// In-memory PostgreSQL; no production connection or SMS provider.
import {readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {PGlite} from '../artifacts/crm-db-offline/node_modules/@electric-sql/pglite/dist/index.js'
const db=new PGlite()
const org='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222'
const customer='33333333-3333-4333-8333-333333333333',other='55555555-5555-4555-8555-555555555555'
const key=n=>`44444444-4444-4444-8444-${String(n).padStart(12,'0')}`
const account='AC'+'a'.repeat(32),local='+17025550001',remote='+17025550002'
const rpc=async(name,args)=>(await db.query(`SELECT public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args)).rows[0].r
const run=async name=>db.exec(await readFile(new URL('../database/'+name,import.meta.url),'utf8'))
try{
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
 CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
 CREATE TABLE auth.users(id uuid PRIMARY KEY,raw_app_meta_data jsonb);
 CREATE TABLE organizations(id uuid PRIMARY KEY,name text); CREATE TABLE locations(id uuid PRIMARY KEY);
 CREATE TABLE users(id uuid PRIMARY KEY,organization_id uuid,auth_user_id uuid,first_name text,last_name text);
 CREATE TABLE customers(id uuid PRIMARY KEY,organization_id uuid,first_name text,phone text,phone_normalized text,
 marketing_consent boolean DEFAULT false,archived boolean DEFAULT false);
 CREATE TABLE receipt_queue(id uuid PRIMARY KEY,organization_id uuid,status text,attempts integer,provider_message_id text,
 channel text,purpose text,recipient text,requested_at timestamptz,requested_by_auth_user_id uuid,message_body text);
 ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon,authenticated,service_role;
 ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon,authenticated;
 INSERT INTO organizations VALUES('${org}','Fixture store'),('${other}','Other');
 INSERT INTO auth.users VALUES('${actor}','{"org_id":"${org}","backend_role":"admin","crm_admin":true}'),
 ('${other}','{"org_id":"${org}","backend_role":"admin","crm_admin":true}');
 INSERT INTO users VALUES('${actor}','${org}','${actor}','Test','Admin');
 INSERT INTO customers(id,organization_id,first_name,phone) VALUES('${customer}','${org}','Alice','${remote}');`)
 await run('migration_sms_phase1.sql');await run('migration_crm_chat_stage1.sql');await run('migration_crm_chat_admin_only.sql')
 await run('migration_crm_conversation_foundation.sql');await run('migration_crm_conversation_backend.sql')
 await run('migration_crm_conversation_activity.sql');await run('migration_crm_server_campaigns.sql')
 const verified=(await run('verify_crm_activity.sql')).flatMap(r=>r.rows||[])
 assert.equal(verified.filter(r=>r.signature).length,11)
 for(const row of verified.filter(r=>r.signature||r.table_name))for(const [k,v] of Object.entries(row))
   if(!['signature','table_name'].includes(k))assert.equal(v,true,k)
 for(const table of ['crm_receipt_routes','crm_conversation_reads','crm_campaigns','crm_campaign_recipients']){
   for(const role of ['anon','authenticated'])assert.equal((await db.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') p",[role,table])).rows[0].p,false)
 }
 for(const role of ['anon','authenticated']){
   await db.exec(`SET ROLE ${role}`)
   await assert.rejects(()=>rpc('crm_campaign_create',[org,actor,key(1),'Fixture','Hello',[customer],new Date().toISOString(),remote,account,local]),/permission denied/)
   await assert.rejects(()=>rpc('crm_conversation_mark_read',[org,actor,key(1),[key(1)]]),/permission denied/)
   await db.exec('RESET ROLE')
 }
 const incoming=await rpc('crm_chat_inbound',[org,account,'SM'+'1'.repeat(32),remote,local,'Hello','START','[]'])
 await rpc('crm_conversations_associate',[org,incoming.id,50])
 const list=await rpc('crm_conversations_activity_page',[org,actor,51,null,null]),cid=list.items[0].id
 assert.equal(list.items[0].unread_count,1)
 const history=await rpc('crm_conversation_activity',[org,actor,cid,51,null,null]),eid=history.items[0].id
 assert.equal((await rpc('crm_conversation_mark_read',[other,actor,cid,[eid]])).error,'forbidden')
 assert.equal((await rpc('crm_conversation_mark_read',[org,actor,cid,[key(99)]])).error,'invalid_events')
 assert.equal((await rpc('crm_conversation_mark_read',[org,actor,cid,[eid]])).marked,1)
 assert.equal((await rpc('crm_conversation_mark_read',[org,actor,cid,[eid]])).marked,0)
 assert.equal((await rpc('crm_conversations_activity_page',[org,actor,51,null,null])).items[0].unread_count,0)
 assert.equal((await rpc('crm_conversations_activity_page',[org,other,51,null,null])).items[0].unread_count,1)
 console.log('PASS per-actor reads, replay, tenant isolation and broad-default permissions')
 await db.query(`INSERT INTO receipt_queue VALUES($1,$2,'processing',1,NULL,'sms','receipt',$3,now(),$4,'Receipt fixture')`,[key(2),org,remote,actor])
 assert.equal(await rpc('crm_receipt_record_route',[org,key(2),account,local]),true)
 assert.equal(await rpc('crm_receipt_record_route',[org,key(2),account,local]),true)
 await assert.rejects(()=>rpc('crm_receipt_record_route',[org,key(2),account,'+17025550009']),/mismatch/)
 await db.query("UPDATE receipt_queue SET status='sent' WHERE id=$1",[key(2)])
 const receipt=(await rpc('crm_conversation_activity',[org,actor,cid,51,null,null])).items.find(e=>e.message.origin==='receipt')
 assert.equal(receipt.message.author_name,'Test Admin');assert.equal(receipt.message.status,'sent')
 console.log('PASS receipt routing recorded once, mismatch rejected, source status and author displayed')
 const when=new Date().toISOString()
 const args=[org,actor,key(3),'Fixture','Hi {first_name}',[customer],when,remote,account,local]
 assert.equal((await rpc('crm_campaign_create',args)).status,'scheduled')
 assert.equal((await rpc('crm_campaign_create',args)).duplicate,true)
 assert.equal((await rpc('crm_campaign_claim',[org,account,'+17025550009',remote])).id,undefined)
 assert.equal((await rpc('crm_campaign_create',[...args.slice(0,4),'Changed',...args.slice(5)])).error,'idempotency_conflict')
 await db.exec('SET ROLE service_role')
 const claimed=await rpc('crm_campaign_claim',[org,account,local,remote])
 assert.equal(claimed.status,'processing');assert.equal(claimed.attempts,1)
 assert.match(claimed.body,/Hi Alice/);assert.match(claimed.body,/Reply STOP/)
 assert.equal((await db.query('SELECT * FROM crm_chat_claim($1,$2,$3,$4)',[org,account,local,remote])).rows.length,0)
 assert.equal((await rpc('crm_campaign_claim',[org,account,local,remote])).id,undefined)
 assert.equal(await rpc('crm_campaign_eligible',[org,claimed.id]),true)
 await rpc('crm_conversations_associate',[org,claimed.id,50])
 assert.equal((await rpc('crm_conversation_unified',[org,actor,cid,51,null,null])).items.find(e=>e.message.id===claimed.id).message.origin,'campaign')
 await rpc('crm_campaign_cancel',[org,actor,key(3)])
 assert.equal(await rpc('crm_campaign_eligible',[org,claimed.id]),false)
 await db.exec('RESET ROLE')
 const future=[org,actor,key(4),'Future','Hello',[customer],new Date(Date.now()+3600000).toISOString(),remote,account,local]
 await rpc('crm_campaign_create',future)
 assert.equal((await rpc('crm_campaign_claim',[org,account,local,remote])).id,undefined)
 await db.query("UPDATE customers SET sms_consent_status='unknown' WHERE id=$1",[customer])
 assert.equal((await rpc('crm_campaign_create',[org,actor,key(5),'Denied','Hello',[customer],when,remote,account,local])).error,'recipient_not_eligible')
 assert.equal((await rpc('crm_campaign_page',[other,actor,null,null])).error,'forbidden')
 assert.equal((await rpc('crm_campaign_page',[org,actor,null,null])).items.length,2)
 await db.query('DELETE FROM customers WHERE id=$1',[customer])
 assert.equal((await db.query('SELECT count(*)::int n FROM crm_campaign_recipients WHERE customer_id IS NULL')).rows[0].n,2)
 assert.equal((await rpc('crm_conversation_unified',[org,actor,cid,51,null,null])).items.some(e=>e.message.origin==='campaign'),true)
 console.log('PASS durable schedules, duplicate protection, atomic claims, cancellation, opt-in and unified campaign history')
}finally{await db.close()}
