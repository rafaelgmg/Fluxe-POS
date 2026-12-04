const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createConversations}=require('./crmConversations')
const {createApiGuard}=require('./security')
const express=require('express')
const org='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222'
const id='33333333-3333-4333-8333-333333333333'
const auth={orgId:org,userId:actor,role:'admin',crmAdmin:true}
const res=()=>({code:200,headers:{},set(k,v){this.headers[k]=v;return this},status(n){this.code=n;return this},json(b){this.body=b;return this}})
function fixture(reply={items:[]}) {
 const calls=[],logs=[]
 const state={enabled:true,reply}
 const client={rpc(name,args){calls.push({name,args});return {abortSignal:async signal=>{
  assert.ok(signal instanceof AbortSignal)
  if(state.reply instanceof Error) throw state.reply
  return {data:typeof state.reply==='function'?await state.reply(name,args):state.reply}
 }}}}
 const service=createConversations({getClient:()=>client,getConfig:()=>({org}),isEnabled:()=>state.enabled,
  log:{info:(...x)=>logs.push(x),warn:(...x)=>logs.push(x)}})
 return {service,state,calls,logs}
}
test('read endpoints reject machine, wrong org and disabled feature before querying database',async()=>{
 const f=fixture()
 for(const denied of [{...auth,role:'machine'},{...auth,crmAdmin:false},{...auth,orgId:actor}]) {
  const r=res();await f.service.list({auth:denied},r);assert.equal(r.code,403)
 }
 f.state.enabled=false;const r=res();await f.service.list({auth},r);assert.equal(r.code,503)
 await f.service.associate(org,id);await f.service.tick();assert.equal(f.calls.length,0)
})
test('page size, cursor and query injection rejected; actor and organization come from session',async()=>{
 const f=fixture()
 for(const query of [{limit:'101'},{limit:'0'},{limit:['2']},{orgId:actor},{beforeAt:'bad',beforeId:id},
   {beforeId:id},{beforeAt:'2026-12-01T00:00:00Z',beforeId:'id),true'}]) {
  const r=res();await f.service.list({auth,query},r);assert.equal(r.code,400)
 }
 const r=res();await f.service.history({auth,query:{limit:'2',beforeAt:'2026-12-01T00:00:00.123456+00:00',beforeId:id},params:{id}},r)
 assert.equal(r.code,200);assert.equal(r.headers['Cache-Control'],'no-store')
 assert.deepEqual(f.calls[0],{name:'crm_conversation_history',args:{p_org:org,p_actor:actor,p_limit:3,
  p_before_at:'2026-12-01T00:00:00.123456+00:00',p_before_id:id,p_conversation:id}})
})
test('lookahead yields bounded pages with microsecond cursor and hides database failures',async()=>{
 const items=[{id,occurred_at:'2026-12-01T00:00:00.123456+00:00'},{id:actor,occurred_at:'2026-12-01T00:00:00.123455+00:00'}]
 const f=fixture({items}),r=res()
 await f.service.history({auth,params:{id},query:{limit:'1'}},r)
 assert.equal(r.body.items.length,1);assert.equal(r.body.nextCursor.beforeAt,items[0].occurred_at)
 f.state.reply={error:'not_found'};const missing=res();await f.service.history({auth,params:{id}},missing);assert.equal(missing.code,404)
 f.state.reply=new Error('secret database details');const failed=res();await f.service.list({auth},failed)
 assert.equal(failed.code,503);assert.ok(!JSON.stringify(failed.body).includes('secret'))
})
test('association/recovery failure is contained; batch has no dispatch call and no overlapping ticks',async()=>{
 const f=fixture(new Error('offline'))
 await f.service.associate(org,id)
 assert.equal(f.logs.length,1);assert.equal(f.calls[0].name,'crm_conversations_associate')
 let release
 f.state.reply=()=>new Promise(resolve=>{release=()=>resolve({linked:2})})
 const first=f.service.tick();await f.service.tick();assert.equal(f.calls.length,2)
 release();await first
 assert.deepEqual(f.calls[1].args,{p_org:org,p_message:null,p_limit:50})
 await f.service.associate(actor,id);assert.equal(f.calls.length,2)
})
test('HTTP routes enforce validated individual admin session before conversation RPC',async()=>{
 const f=fixture()
 const guard=createApiGuard({getOrgId:()=>org,getClient:()=>({auth:{getUser:async token=>({data:{user:{id:actor,
  app_metadata:{org_id:token==='other'?actor:org,backend_role:'admin',crm_admin:token==='admin'}}}})}})})
 const app=express();app.use('/api',guard)
 app.get('/api/crm/conversations',f.service.list)
 app.get('/api/crm/conversations/:id/messages',f.service.history)
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r))
 try {
  const url=`http://127.0.0.1:${server.address().port}/api/crm/conversations`
  assert.equal((await fetch(url)).status,401)
  for(const token of ['machine','other']) assert.equal((await fetch(url,{headers:{Authorization:'Bearer '+token}})).status,403)
  assert.equal(f.calls.length,0)
  const ok=await fetch(url,{headers:{Authorization:'Bearer admin'}})
  assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store')
  assert.equal((await fetch(url+`/${id}/messages`,{headers:{Authorization:'Bearer admin'}})).status,200)
  assert.equal(f.calls.length,2)
 } finally {server.closeAllConnections();await new Promise(r=>server.close(r))}
})
