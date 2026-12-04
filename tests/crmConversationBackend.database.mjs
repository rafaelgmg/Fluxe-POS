// Actual SQL on in-memory PostgreSQL. No production connection or provider.
import {readFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
const {createConversations}=createRequire(import.meta.url)('../server/crmConversations.js')
const {PGlite}=await import(process.env.PGLITE_MODULE ? pathToFileURL(process.env.PGLITE_MODULE).href
 : '../artifacts/crm-db-offline/node_modules/@electric-sql/pglite/dist/index.js')
const db=new PGlite()
const org='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222'
const actor='33333333-3333-4333-8333-333333333333',machine='44444444-4444-4444-8444-444444444444'
const ac='AC'+'a'.repeat(32)
const rpc=async(name,args)=>(await db.query(`SELECT public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) AS r`,args)).rows[0].r
const run=async file=>db.exec(await readFile(new URL('../database/'+file,import.meta.url),'utf8'))
try {
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
 CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY,raw_app_meta_data jsonb);
 CREATE TABLE organizations(id uuid PRIMARY KEY);
 CREATE TABLE customer_messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,origin text,
 channel text,provider_account_sid text,direction text,from_phone text,to_phone text,
 created_at timestamptz DEFAULT '2026-12-01 00:00:00.123456+00',status text,body text,
 customer_id uuid,requested_by_auth_id uuid,media jsonb DEFAULT '[]');
 CREATE TABLE receipt_queue(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),status text);
 INSERT INTO organizations VALUES ('${org}'),('${other}');
 INSERT INTO auth.users VALUES ('${actor}','{"org_id":"${org}","backend_role":"admin","crm_admin":true}'),('${machine}','{"org_id":"${org}"}');
 ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon,authenticated,service_role;
 ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon,authenticated;
 INSERT INTO customer_messages(organization_id,origin,channel,provider_account_sid,direction,from_phone,to_phone,status,body)
 SELECT '${org}','chat','sms','${ac}','inbound','+17025550002','+17025550001','received','Fixture '||i FROM generate_series(1,7) i;
 INSERT INTO customer_messages(organization_id,origin,channel,provider_account_sid,direction,from_phone,to_phone,status,body)
 VALUES ('${other}','chat','sms','${ac}','inbound','+17025550002','+17025550001','received','Other tenant'),
 ('${org}','legacy','sms','${ac}','inbound','+17025550002','+17025550001','received','Legacy'),
 ('${org}','chat','sms','${ac}','inbound',NULL,'+17025550001','received','Invalid route');
 INSERT INTO receipt_queue(status) VALUES ('sent');`)
 await run('migration_crm_chat_admin_only.sql')
 await run('migration_crm_conversation_foundation.sql')
 await run('migration_crm_conversation_backend.sql')
 const verified=(await run('verify_crm_conversation_backend.sql')).flatMap(x=>x.rows??[])
 assert.equal(verified.filter(x=>x.signature).length,3)
 for(const row of verified) for(const [k,v] of Object.entries(row)) if(k!=='signature') assert.equal(v,true,k)
 for(const role of ['anon','authenticated']) {
  await db.exec(`SET ROLE ${role}`)
  await assert.rejects(()=>rpc('crm_conversations_associate',[org,null,50]),/permission denied/)
  await assert.rejects(()=>rpc('crm_conversations_page',[org,actor,51,null,null]),/permission denied/)
  await assert.rejects(()=>rpc('crm_conversation_history',[org,actor,org,51,null,null]),/permission denied/)
  await db.exec('RESET ROLE')
 }
 const snapshot=(await db.query('SELECT * FROM customer_messages ORDER BY id')).rows
 await db.exec('SET ROLE service_role')
 assert.equal((await rpc('crm_conversations_associate',[org,null,3])).linked,3)
 assert.equal((await rpc('crm_conversations_associate',[org,null,3])).linked,3)
 assert.equal((await rpc('crm_conversations_associate',[org,null,3])).linked,1)
 assert.equal((await rpc('crm_conversations_associate',[org,null,3])).linked,0)
 assert.equal((await rpc('crm_conversations_page',[org,machine,51,null,null])).error,'forbidden')
 assert.equal((await rpc('crm_conversations_page',[other,actor,51,null,null])).error,'forbidden')
 assert.equal((await rpc('crm_conversation_history',[org,actor,other,51,null,null])).error,'not_found')
 const list=await rpc('crm_conversations_page',[org,actor,51,null,null])
 assert.equal(list.items.length,1)
 const cid=list.items[0].id, ids=[]
 // Exercise the actual backend handler against actual SQL (not a canned RPC response).
 // Named PostgREST arguments need not have SQL positional order; use named SQL here.
 const actualService=createConversations({getClient:()=>({rpc:(name,args)=>({abortSignal:async()=>({data:(await db.query(
   `SELECT public.${name}(${Object.keys(args).map((k,i)=>`${k} => $${i+1}`).join(',')}) AS r`,Object.values(args))).rows[0].r})})}),
   getConfig:()=>({org}),isEnabled:()=>true})
 const response=()=>({code:200,set(){},status(n){this.code=n;return this},json(body){this.body=body;return this}})
 const req={auth:{orgId:org,userId:actor,role:'admin',crmAdmin:true},params:{id:cid},query:{limit:'2'}}
 const first=response();await actualService.history(req,first)
 assert.equal(first.code,200);assert.equal(first.body.items.length,2);assert.ok(first.body.nextCursor)
 const second=response();await actualService.history({...req,query:{limit:'2',...first.body.nextCursor}},second)
 assert.equal(second.code,200)
 assert.equal(new Set([...first.body.items,...second.body.items].map(x=>x.id)).size,4)
 let cursor=[null,null]
 for(let i=0;i<4;i++) {
  const page=await rpc('crm_conversation_history',[org,actor,cid,2,...cursor])
  ids.push(...page.items.map(x=>x.message.id))
  const last=page.items.at(-1)
  if(last) cursor=[last.occurred_at,last.id]
 }
 assert.equal(ids.length,7); assert.equal(new Set(ids).size,7)
 assert.equal((await rpc('crm_conversation_history',[org,actor,cid,2,...cursor])).items.length,0)
 assert.ok(cursor[0].includes('123456'))
 await db.exec('RESET ROLE')
 assert.deepEqual((await db.query('SELECT * FROM customer_messages ORDER BY id')).rows,snapshot)
 // Later provider status changes are read from the source, not stale copied state.
 await db.query("UPDATE customer_messages SET status='delivered' WHERE id=$1",[ids[0]])
 assert.equal((await rpc('crm_conversation_history',[org,actor,cid,50,null,null])).items.find(x=>x.message.id===ids[0]).message.status,'delivered')
 const add=(remote)=>db.query(`INSERT INTO customer_messages(organization_id,origin,channel,provider_account_sid,direction,from_phone,to_phone,status,body)
 VALUES ($1,'chat','sms',$2,'outbound','+17025550001',$3,'queued','Later') RETURNING id`,[org,ac,remote])
 const newId=(await add('+17025550003')).rows[0].id
 // Simulated association failure: new source is durable and later recovered.
 await db.exec(`CREATE FUNCTION reject_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture unavailable'; END $$;
 CREATE TRIGGER reject_projection BEFORE INSERT ON crm_conversation_events FOR EACH ROW EXECUTE FUNCTION reject_projection();`)
 await assert.rejects(()=>rpc('crm_conversations_associate',[org,newId,1]),/fixture unavailable/)
 assert.equal((await db.query('SELECT count(*)::int n FROM customer_messages WHERE id=$1',[newId])).rows[0].n,1)
 await db.exec('DROP TRIGGER reject_projection ON crm_conversation_events')
 assert.equal((await rpc('crm_conversations_associate',[org,null,50])).linked,1)
 assert.equal((await rpc('crm_conversations_associate',[org,newId,1])).linked,0)
 await add('+17025550004'); await rpc('crm_conversations_associate',[org,null,50])
 // Tied creation timestamps: keyset pagination must still traverse every conversation.
 await db.exec('ALTER TABLE crm_conversations DISABLE TRIGGER crm_conversations_immutable')
 await db.exec("UPDATE crm_conversations SET created_at='2026-12-01 00:00:00.123456+00'")
 await db.exec('ALTER TABLE crm_conversations ENABLE TRIGGER crm_conversations_immutable')
 const convs=[];cursor=[null,null]
 for(let i=0;i<3;i++) {
  const page=await rpc('crm_conversations_page',[org,actor,1,...cursor])
  assert.equal(page.items.length,1);convs.push(page.items[0].id)
  cursor=[page.items[0].created_at,page.items[0].id]
 }
 assert.equal(new Set(convs).size,3)
 assert.equal((await rpc('crm_conversations_page',[org,actor,1,...cursor])).items.length,0)
 assert.equal((await db.query('SELECT status FROM receipt_queue')).rows[0].status,'sent')
 console.log('PASS SQL: service-only RPCs, admin/tenant isolation, batches, deduplication, timestamp ties, live statuses, durable source + recovery, receipts/legacy excluded.')
} catch(e) {console.error(e.message);process.exitCode=1}
finally {await db.close()}
