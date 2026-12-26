const {test}=require('node:test')
const assert=require('node:assert/strict')
const express=require('express')
const twilio=require('twilio')
const {config,createHandlers,createWorker}=require('./crmChat')
const org='11111111-1111-4111-8111-111111111111', id='22222222-2222-4222-8222-222222222222'
const account='AC'+'a'.repeat(32), sid='SM'+'b'.repeat(32)
const env={CRM_CHAT_ENABLED:'true',CRM_CHAT_SEND_ENABLED:'true',CRM_CHAT_WORKER_ENABLED:'true',ORG_ID:org,
  TWILIO_ACCOUNT_SID:account,TWILIO_AUTH_TOKEN:'fixture-secret',TWILIO_PHONE_NUMBER:'+17025551234',
  TWILIO_SMS_WEBHOOK_URL:'https://fixture.invalid/api/webhooks/twilio/sms',
  CRM_CHAT_STATUS_URL:'https://fixture.invalid/api/webhooks/twilio/chat-status',CRM_CHAT_TEST_NUMBER:'+17025555678'}
const c=config(env)
const response=()=>({code:200,set(){},status(n){this.code=n;return this},json(body){this.body=body;return this},
  type(){return this},send(body){this.body=body;return this},sendStatus(n){this.code=n;return this}})
test('chat disabled by default; invalid routing fails closed and send needs both gates',()=>{
  assert.equal(config({}),null)
  for(const patch of [{CRM_CHAT_STATUS_URL:'http://invalid'}, {TWILIO_PHONE_NUMBER:'7025551234'}, {CRM_CHAT_TEST_NUMBER:'invalid'}, {TWILIO_SMS_WEBHOOK_URL:'https://fixture.invalid/wrong'}]) assert.throws(()=>config({...env,...patch}))
  assert.equal(config({...env,CRM_CHAT_SEND_ENABLED:'false'}).sending,false)
  assert.equal(config({...env,CRM_CHAT_WORKER_ENABLED:'false'}).sending,false)
})
test('inbound waits for durable commit; database failures return 503; full signed form retained',async()=>{
  let release,called=false
  const client={rpc(name,args){assert.equal(name,'crm_chat_inbound');assert.equal(args.p_optout,'STOP');called=true
    return {abortSignal:()=>new Promise(resolve=>{release=()=>resolve({data:{id}})})}}}
  const h=createHandlers({getClient:()=>client,getConfig:()=>c,validateRequest:()=>true})
  const req={headers:{},query:{},body:{AccountSid:account,MessageSid:sid,From:c.testNumber,To:c.from,Body:'stop',NumMedia:'0'}}
  const res=response();const pending=h.inbound(req,res)
  assert.equal(called,true);assert.equal(res.body,undefined);release();await pending
  assert.equal(res.body,'<Response></Response>')
  const failed=createHandlers({getClient:()=>({rpc:()=>({abortSignal:async()=>({error:{code:'offline'}})})}),getConfig:()=>c,validateRequest:()=>true})
  const bad=response();await failed.inbound(req,bad);assert.equal(bad.code,503)
})
test('real Twilio signatures: valid inbound accepted; tampering, wrong account/number and unsigned callbacks rejected',async()=>{
  const calls=[]
  const h=createHandlers({getClient:()=>({rpc:(name,args)=>({abortSignal:async()=>{calls.push({name,args});return {data:{id}}}})}),getConfig:()=>c,validateRequest:twilio.validateRequest})
  const app=express();app.use(express.urlencoded({extended:false}));app.post('/in',h.inbound);app.post('/status',h.status)
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r))
  const base=`http://127.0.0.1:${server.address().port}`
  const send=async(path,signatureUrl,body,override)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',
    'X-Twilio-Signature':override || twilio.getExpectedTwilioSignature(c.token,signatureUrl,body)},body:new URLSearchParams(body)})
  try {
    const body={AccountSid:account,MessageSid:sid,From:c.testNumber,To:c.from,Body:'Hello',NumMedia:'0',NewProviderField:'keep-for-signature'}
    assert.equal((await send('/in',c.inboundUrl,body)).status,200)
    assert.equal((await send('/in',c.inboundUrl,{...body,Body:'tampered'},twilio.getExpectedTwilioSignature(c.token,c.inboundUrl,body))).status,403)
    assert.equal((await send('/in',c.inboundUrl,{...body,AccountSid:'AC'+'c'.repeat(32)})).status,400)
    assert.equal((await send('/in',c.inboundUrl,{...body,To:'+17025559999'})).status,400)
    const callback={AccountSid:account,MessageSid:sid,MessageStatus:'delivered',From:c.from,To:c.testNumber}
    assert.equal((await send(`/status?id=${id}`,`${c.statusUrl}?id=${id}`,callback)).status,204)
    assert.equal((await send(`/status?id=${id}`,`${c.statusUrl}?id=${id}`,callback,'invalid')).status,403)
    assert.equal(calls.length,2)
  } finally {server.closeAllConnections();await new Promise(r=>server.close(r))}
})
test('enqueue derives actor/org/server number; rejects phone/body overrides and unauthorized agents',async()=>{
  const calls=[]
  const h=createHandlers({getClient:()=>({rpc:(name,args)=>({abortSignal:async()=>{calls.push({name,args});return {data:{id,status:'queued'}}}})}),getConfig:()=>c,validateRequest:()=>true})
  const req={auth:{orgId:org,userId:id,role:'admin',crmAdmin:true},body:{customerId:id,idempotencyKey:id,message:'Hello'}}
  const res=response();await h.enqueue(req,res);assert.equal(res.code,202)
  assert.equal(calls[0].args.p_actor,id);assert.equal(calls[0].args.p_from,c.from)
  for(const body of [{...req.body,phone:'+17025559999'},{...req.body,message:'x'.repeat(1601)}]) {
    const r=response();await h.enqueue({...req,body},r);assert.equal(r.code,400)
  }
  for(const auth of [{...req.auth,role:'machine'},{...req.auth,orgId:id}]) {
    const r=response();await h.enqueue({...req,auth},r);assert.equal(r.code,403)
  }
  assert.equal(calls.length,1)
})
function fixture(options={}) {
  const row={id,organization_id:org,origin:'chat',direction:'outbound',channel:'sms',provider_account_sid:account,
    from_phone:c.from,to_phone:c.testNumber,body:'Fixture',status:'queued',attempts:0,twilio_message_sid:null}
  let sends=0
  const client={from(){let patch,filters=[];return {update(p){patch=p;return this},eq(k,v){filters.push([k,v]);return this},is(k,v){filters.push([k,v]);return this},
    lt(){filters.push(['expired',true]);return this},async abortSignal(){
      if(!filters.some(([k])=>k==='expired') && filters.every(([k,v])=>row[k]===v))Object.assign(row,patch)
      return {error:null}
    }}},rpc(name,args){return {async abortSignal(){
      if(name==='crm_chat_claim'||name==='crm_campaign_claim') {
        if(row.status!=='queued' || row.attempts!==0)return {data:[]}
        row.status='processing';row.attempts=1;return {data:name==='crm_campaign_claim'?{...row}:[{...row}]}
      }
      if(name==='crm_chat_eligible'||name==='crm_campaign_eligible')return {data:options.eligible!==false}
      if(options.persistenceFailure)return {error:{code:'offline'}}
      row.status=args.p_status;row.twilio_message_sid=args.p_sid;return {data:{id}}
    }}}}
  const make=()=>createWorker({getClient:()=>client,c,campaign:options.campaign===true,log:{warn(){}},send:async payload=>{
    sends++;assert.equal(payload.to,c.testNumber);assert.equal(payload.statusCallback,`${c.statusUrl}?id=${id}`)
    if(options.error)throw options.error
    return options.reply || {sid,status:'queued'}
  }})
  return {row,make,count:()=>sends}
}

test('projection failure after durable inbound/enqueue never requests another SMS send or loses acknowledgement',async()=>{
 const calls=[],links=[]
 const h=createHandlers({getClient:()=>({rpc:(name)=>({abortSignal:async()=>{
   calls.push(name);return {data:{id,status:'queued'}}
 }})}),getConfig:()=>c,validateRequest:()=>true,associateMessage:async(o,m)=>{
   links.push([o,m]);assert.ok(calls.length>0);throw new Error('association unavailable')
 }})
 const incoming=response();await h.inbound({headers:{},query:{},body:{AccountSid:account,MessageSid:sid,
   From:c.testNumber,To:c.from,Body:'Hello'}},incoming)
 assert.equal(incoming.code,200);assert.equal(incoming.body,'<Response></Response>')
 const outgoing=response();await h.enqueue({auth:{orgId:org,userId:id,role:'admin',crmAdmin:true},
   body:{customerId:id,idempotencyKey:id,message:'Hello'}},outgoing)
 assert.equal(outgoing.code,202)
 assert.deepEqual(calls,['crm_chat_inbound','crm_chat_enqueue'])
 assert.deepEqual(links,[[org,id],[org,id]])
})
test('worker competing claims send once; queue acceptance is not delivery',async()=>{
  const f=fixture();await Promise.all([f.make().tick(),f.make().tick()]);await f.make().tick()
  assert.equal(f.count(),1);assert.equal(f.row.status,'queued');assert.equal(f.row.attempts,1)
})
test('worker revalidates consent; rejection fails and ambiguous outcomes never retry',async()=>{
  const denied=fixture({eligible:false});await denied.make().tick();assert.equal(denied.count(),0);assert.equal(denied.row.status,'cancelled')
  for(const [opts,status] of [[{error:{status:400}},'failed'],[{error:{status:503}},'uncertain'],[{error:{status:408}},'uncertain'],[{reply:{}},'uncertain'],[{persistenceFailure:true},'processing']]) {
    const f=fixture(opts);await f.make().tick();await f.make().tick();assert.equal(f.count(),1);assert.equal(f.row.status,status)
  }
})
test('campaign transport uses its claim and eligibility gate; unknown provider outcomes are never retried',async()=>{
  const denied=fixture({campaign:true,eligible:false});await denied.make().tick();assert.equal(denied.count(),0)
  const unknown=fixture({campaign:true,error:{status:503}});await unknown.make().tick();await unknown.make().tick()
  assert.equal(unknown.count(),1);assert.equal(unknown.row.status,'uncertain')
})
