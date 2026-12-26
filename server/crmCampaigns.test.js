const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createCampaigns}=require('./crmCampaigns')
const {createConversations}=require('./crmConversations')
const id='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222'
const auth={orgId:id,userId:actor,role:'admin',crmAdmin:true}
const response=()=>({code:200,set(){},status(n){this.code=n;return this},json(body){this.body=body;return this}})
test('campaign API authenticates, enforces pilot and rejects routing overrides',async()=>{
 const calls=[]
 const h=createCampaigns({getClient:()=>({rpc:(name,args)=>({abortSignal:async()=>{calls.push({name,args});return {data:{id,status:'scheduled'}}}})}),
 getConfig:()=>({org:id,sending:true,testNumber:'+17025550001'}),isEnabled:()=>true})
 const req={auth,body:{id,name:'Fixture',body:'Hello',customerIds:[id],scheduledAt:'2026-12-06T12:00:00Z'}}
 for(const candidate of [{...req,auth:{...auth,crmAdmin:false}},{...req,auth:{...auth,orgId:actor}}]){
   const r=response();await h.create(candidate,r);assert.equal(r.code,403)
 }
 const invalid=response();await h.create({...req,body:{...req.body,from:'+17025559999'}},invalid);assert.equal(invalid.code,400)
 const valid=response();await h.create(req,valid);assert.equal(valid.code,202);assert.equal(calls.length,1)
 assert.equal(calls[0].args.p_actor,actor);assert.equal(calls[0].args.p_test,'+17025550001')
})
test('read mutation uses verified actor and rejects foreign event payload shapes',async()=>{
 const calls=[]
 const h=createConversations({getClient:()=>({rpc:(name,args)=>({abortSignal:async()=>{calls.push({name,args});return {data:{marked:1}}}})}),
 getConfig:()=>({org:id}),isEnabled:()=>true,activityEnabled:()=>true})
 const req={auth,params:{id},body:{eventIds:[id]}}
 const res=response();await h.markRead(req,res);assert.equal(res.code,200);assert.equal(calls[0].args.p_actor,actor)
 for(const body of [{eventIds:[]},{eventIds:[id],actorId:id},{eventIds:Array(101).fill(id)}]){
   const r=response();await h.markRead({...req,body},r);assert.equal(r.code,400)
 }
 assert.equal(calls.length,1)
})
