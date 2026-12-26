// Persistent campaign orchestration; transport reuses the tested chat worker.
const chat=require('./crmChat')
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function createCampaigns({getClient,getConfig,isEnabled,workerEnabled=()=>false}) {
  const call=async(name,args)=>{
    const {data,error}=await getClient().rpc(name,args).abortSignal(AbortSignal.timeout(10000))
    if(error||data==null) throw new Error('Campaign persistence unavailable')
    return data
  }
  function handler(action){return async(req,res)=>{
    res.set('Cache-Control','no-store')
    try{
      if(!chat.canChat(req.auth))return res.status(403).json({error:'CRM administrator required'})
      const c=getConfig()
      if(!c||req.auth.orgId!==c.org)return res.status(403).json({error:'Organization denied'})
      if(action==='config')return res.json({enabled:isEnabled(),sendingEnabled:isEnabled()&&c.sending,workerEnabled:workerEnabled(),testOnly:!!c.testNumber})
      if(!isEnabled())return res.status(503).json({error:'Server campaigns disabled'})
      const b=req.body||{},q=req.query||{},args={p_org:c.org,p_actor:req.auth.userId}
      let result
      if(action==='create'){
        if(!c.sending)return res.status(503).json({error:'Sending disabled'})
        if(Object.keys(b).some(k=>!['id','name','body','customerIds','scheduledAt','orgId'].includes(k))||
          !UUID.test(b.id||'')||typeof b.name!=='string'||typeof b.body!=='string'||
          !Array.isArray(b.customerIds)||b.customerIds.length<1||b.customerIds.length>500||b.customerIds.some(id=>!UUID.test(id||''))||
          typeof b.scheduledAt!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(b.scheduledAt)||!Number.isFinite(Date.parse(b.scheduledAt)))
          return res.status(400).json({error:'Invalid campaign'})
        result=await call('crm_campaign_create',{...args,p_id:b.id,p_name:b.name,p_body:b.body,p_customers:b.customerIds,
          p_when:b.scheduledAt,p_test:c.testNumber,p_account:c.account,p_from:c.from})
      }else if(action==='cancel'){
        if(!UUID.test(req.params.id||''))return res.status(400).json({error:'Invalid campaign'})
        result=await call('crm_campaign_cancel',{...args,p_id:req.params.id})
      }else{
        if(Object.keys(q).some(k=>!['beforeAt','beforeId'].includes(k))||((q.beforeAt===undefined)!==(q.beforeId===undefined))||
          (q.beforeId!==undefined&&(!UUID.test(q.beforeId)||typeof q.beforeAt!=='string'||!Number.isFinite(Date.parse(q.beforeAt)))))
          return res.status(400).json({error:'Invalid cursor'})
        result=await call('crm_campaign_page',{...args,p_before:q.beforeAt??null,p_id:q.beforeId??null})
        if(!result.error){const more=result.items.length>50;result.items=result.items.slice(0,50);const last=result.items.at(-1)
          result.nextCursor=more?{beforeAt:last.created_at,beforeId:last.id}:null}
      }
      return res.status(result.error?({forbidden:403,not_found:404,idempotency_conflict:409}[result.error]||400):action==='create'?202:200).json(result)
    }catch{return res.status(503).json({error:'Campaign result unconfirmed. Retry the same request; do not create a second campaign.'})}
  }}
  return {config:handler('config'),list:handler('list'),create:handler('create'),cancel:handler('cancel')}
}
function startWorker(env,getClient){
  if(env.CRM_SERVER_CAMPAIGNS_ENABLED!=='true'||env.CRM_CAMPAIGN_WORKER_ENABLED!=='true')return
  let c;try{c=chat.config(env)}catch{return}
  if(!c?.sending)return
  const client=require('twilio')(c.account,c.token,{autoRetry:false,timeout:30000})
  const worker=chat.createWorker({getClient,c,campaign:true,send:payload=>client.messages.create(payload)})
  const timer=setInterval(()=>void worker.tick(),5000);timer.unref();void worker.tick()
}
module.exports={createCampaigns,startWorker}
