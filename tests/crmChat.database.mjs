// Actual PostgreSQL (PGlite), in memory. No environment credentials or provider calls.
import {readFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const {PGlite}=await import(pathToFileURL(process.env.PGLITE_MODULE).href)
const db=new PGlite()
const org='11111111-1111-4111-8111-111111111111', actor='22222222-2222-4222-8222-222222222222', customer='33333333-3333-4333-8333-333333333333'
const account='AC'+'a'.repeat(32), local='+17025550001', remote='+17025550002'
const sid=n=>'SM'+String(n).padStart(32,'0'), key=n=>`44444444-4444-4444-8444-${String(n).padStart(12,'0')}`
const query=(s,a=[])=>db.query(s,a)
const rpc=async (name,args)=> (await query(`SELECT ${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) AS r`,args)).rows[0].r
const inbound=(n,body='Hello',opt='',from=remote)=>rpc('crm_chat_inbound',[org,account,sid(n),from,local,body,opt,JSON.stringify([])])
const enqueue=(n,body='Hello back',cust=customer,test=remote,who=actor)=>rpc('crm_chat_enqueue',[org,who,cust,key(n),body,account,local,test])
const claim=()=>query('SELECT * FROM crm_chat_claim($1,$2,$3,$4)',[org,account,local,remote])
const status=(id,n,s)=>rpc('crm_chat_status',[org,id,account,sid(n),s,local,remote,null])
try {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
    CREATE TABLE auth.users(id uuid PRIMARY KEY,raw_app_meta_data jsonb);
    CREATE TABLE organizations(id uuid PRIMARY KEY);
    CREATE TABLE locations(id uuid PRIMARY KEY);
    CREATE TABLE users(id uuid PRIMARY KEY,organization_id uuid);
    CREATE TABLE customers(id uuid PRIMARY KEY,organization_id uuid,phone text,phone_normalized text,
      marketing_consent boolean DEFAULT false,archived boolean DEFAULT false);`)
  await db.exec(await readFile(new URL('../database/migration_sms_phase1.sql',import.meta.url),'utf8'))
  await query('INSERT INTO organizations VALUES($1)',[org])
  await query('INSERT INTO auth.users VALUES($1,$2)',[actor,JSON.stringify({org_id:org,backend_role:'crm_agent'})])
  await query('INSERT INTO customers(id,organization_id,phone) VALUES($1,$2,$3)',[customer,org,remote])
  await query("INSERT INTO customer_messages(organization_id,customer_id,direction,body,status) VALUES($1,$2,'outbound','Legacy fixture','queued')",[org,customer])
  await db.exec(await readFile(new URL('../database/migration_crm_chat_stage1.sql',import.meta.url),'utf8'))
  assert.equal((await claim()).rows.length,0)
  console.log('PASS migration preserves old messages and never claims legacy queued rows')
  const incoming=await inbound(1)
  assert.ok(incoming.id); assert.equal((await inbound(1)).duplicate,true)
  assert.equal((await query("SELECT count(*)::int AS n FROM customer_messages WHERE origin='chat'")).rows[0].n,1)
  await inbound(2,'Unknown','', '+17025550003')
  assert.equal((await query('SELECT customer_id FROM customer_messages WHERE twilio_message_sid=$1',[sid(2)])).rows[0].customer_id,null)
  console.log('PASS inbound persisted once, unknown numbers retained')
  await db.exec(`CREATE FUNCTION reject_fixture_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.body='DBFAIL' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_fixture_message BEFORE INSERT ON customer_messages FOR EACH ROW EXECUTE FUNCTION reject_fixture_message();`)
  await assert.rejects(()=>inbound(30,'DBFAIL','STOP'))
  assert.equal((await query('SELECT count(*)::int AS n FROM crm_sms_events WHERE message_sid=$1',[sid(30)])).rows[0].n,0)
  assert.equal((await query('SELECT sms_consent_status FROM customers WHERE id=$1',[customer])).rows[0].sms_consent_status,'unknown')
  console.log('PASS failed persistence rolls back event and consent together')
  await inbound(31,'STOP','STOP','+17025550003')
  await query('INSERT INTO customers(id,organization_id,phone) VALUES($1,$2,$3)',[key(98),org,'+17025550003'])
  assert.equal((await enqueue(98,'Hello',key(98),'+17025550003')).error,'opted_out')
  console.log('PASS unknown-number opt-out survives later customer registration')
  await inbound(3,'STOP','STOP')
  assert.equal((await enqueue(1)).error,'opted_out')
  await inbound(4,'START','START')
  await inbound(3,'STOP','STOP') // old duplicate must not undo later opt-in
  assert.equal((await query('SELECT sms_consent_status FROM customers WHERE id=$1',[customer])).rows[0].sms_consent_status,'opted_in')
  const first=await enqueue(1)
  assert.equal(first.status,'queued');assert.equal((await enqueue(1)).id,first.id)
  assert.equal((await enqueue(1,'Changed')).error,'idempotency_conflict')
  assert.equal((await enqueue(2,'Hello',customer,'+17025559999')).error,'test_number_only')
  assert.equal((await enqueue(2,'Hello',customer,remote,org)).error,'forbidden')
  console.log('PASS consent, duplicate event replay, actor permission, pilot and request idempotency')
  const claims=(await claim()).rows
  assert.equal(claims.length,1); assert.equal(claims[0].attempts,1)
  assert.equal((await claim()).rows.length,0)
  assert.equal(await rpc('crm_chat_eligible',[org,first.id]),true)
  await inbound(5,'STOP','STOP')
  assert.equal(await rpc('crm_chat_eligible',[org,first.id]),false)
  await inbound(6,'START','START')
  console.log('PASS single claim and renewed consent validation')
  assert.ok((await status(first.id,10,'delivered')).id)
  await status(first.id,10,'queued'); await status(first.id,10,'sent'); await status(first.id,10,'delivered')
  assert.equal((await query('SELECT status FROM customer_messages WHERE id=$1',[first.id])).rows[0].status,'delivered')
  assert.equal((await status(first.id,11,'sent')).error,'message_mismatch')
  assert.equal((await enqueue(1)).status,'delivered')
  console.log('PASS callback-before-response, duplicate callbacks and status order cannot downgrade delivery')
  const second=await enqueue(2)
  await claim()
  await query("UPDATE customer_messages SET status='uncertain' WHERE id=$1",[second.id])
  await status(second.id,12,'delivered')
  assert.equal((await enqueue(2)).status,'delivered')
  assert.equal((await claim()).rows.length,0)
  console.log('PASS late callback resolves uncertain outcome without another send')
  // A second active customer with the same number must not steal the inbound.
  await query('INSERT INTO customers(id,organization_id,phone) VALUES($1,$2,$3)',[key(99),org,remote])
  const ambiguous=await inbound(20)
  assert.equal((await query('SELECT customer_id FROM customer_messages WHERE id=$1',[ambiguous.id])).rows[0].customer_id,null)
  await query('DELETE FROM customers WHERE id=$1',[customer])
  assert.ok((await query('SELECT id FROM customer_messages WHERE id=$1',[first.id])).rows.length)
  console.log('PASS duplicate contacts remain unlinked; deleting customer preserves history')
  for(const role of ['anon','authenticated']) {
    assert.equal((await query("SELECT has_function_privilege($1,'crm_chat_enqueue(uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE') AS allowed",[role])).rows[0].allowed,false)
    assert.equal((await query("SELECT has_table_privilege($1,'crm_sms_events','SELECT') AS allowed",[role])).rows[0].allowed,false)
  }
  console.log('PASS browser roles cannot invoke privileged chat functions or read raw webhook events')
} finally {await db.close()}
