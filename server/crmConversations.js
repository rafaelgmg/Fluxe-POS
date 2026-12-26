// Conversation projection only: never calls a sending/claim RPC or a provider.
const {canChat}=require('./crmChat')
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/
function createConversations({getClient,getConfig,isEnabled,activityEnabled=()=>false,campaignsEnabled=()=>false,log=console}) {
  let running=false
  const call=async(name,args,timeout=5000)=>{
    const {data,error}=await getClient().rpc(name,args).abortSignal(AbortSignal.timeout(timeout))
    if(error || data==null) throw new Error('Conversation database unavailable')
    return data
  }
  async function associate(org,id) {
    try {
      if(!isEnabled()) return
      const c=getConfig()
      if(!c || c.org!==org || !UUID.test(org) || !UUID.test(id || '')) return
      await call('crm_conversations_associate',{p_org:c.org,p_message:id,p_limit:1},2000)
    } catch {log.warn('[CRMConversations] Association deferred; original message preserved.')}
  }
  async function tick() {
    if(running || !isEnabled()) return
    running=true
    try {
      const c=getConfig(); if(!c || !UUID.test(c.org)) return
      const result=await call('crm_conversations_associate',{p_org:c.org,p_message:null,p_limit:50})
      if(result.linked>0) log.info('[CRMConversations] Pending associations completed',{linked:result.linked})
    } catch {log.warn('[CRMConversations] Association recovery deferred; no messages resent.')}
    finally {running=false}
  }
  function start() {
    if(!isEnabled()) return ()=>{}
    const timer=setInterval(()=>void tick(),30000);timer.unref();void tick()
    return ()=>clearInterval(timer)
  }
  function handler(history) {
    return async(req,res)=>{
      res.set('Cache-Control','no-store')
      try {
        if(!canChat(req.auth)) return res.status(403).json({error:'CRM messaging permission required'})
        if(!isEnabled()) return res.status(503).json({error:'Conversation integration disabled'})
        const c=getConfig()
        if(!c || req.auth.orgId!==c.org || !UUID.test(req.auth.userId || ''))
          return res.status(403).json({error:'Organization or actor denied'})
        const q=req.query || {}, conversation=history?req.params.id:null
        if(history && !UUID.test(conversation || '')) return res.status(400).json({error:'Invalid conversation ID'})
        const limit=q.limit===undefined?50:Number(q.limit)
        if(Object.keys(q).some(k=>!['limit','beforeAt','beforeId'].includes(k)) ||
          (q.limit!==undefined && (typeof q.limit!=='string' || !/^\d+$/.test(q.limit))) ||
          !Number.isInteger(limit) || limit<1 || limit>100 ||
          ((q.beforeAt===undefined)!==(q.beforeId===undefined)) ||
          (q.beforeAt!==undefined && (typeof q.beforeAt!=='string' || !TIME.test(q.beforeAt) ||
            !Number.isFinite(Date.parse(q.beforeAt)) || typeof q.beforeId!=='string' || !UUID.test(q.beforeId))))
          return res.status(400).json({error:'Invalid page parameters'})
        const args={p_org:c.org,p_actor:req.auth.userId,p_limit:limit+1,
          p_before_at:q.beforeAt??null,p_before_id:q.beforeId??null}
        if(history) args.p_conversation=conversation
        const result=await call(activityEnabled()
          ? (history?(campaignsEnabled()?'crm_conversation_unified':'crm_conversation_activity'):'crm_conversations_activity_page')
          : (history?'crm_conversation_history':'crm_conversations_page'),args)
        if(result.error) return res.status(({forbidden:403,not_found:404,invalid_cursor:400})[result.error] || 503)
          .json({error:result.error})
        if(!Array.isArray(result.items)) throw new Error('Invalid page')
        const more=result.items.length>limit,items=result.items.slice(0,limit),last=items.at(-1)
        // Preserve PostgreSQL microseconds; never round cursor timestamps via Date.
        return res.json({items,nextCursor:more?{beforeAt:last[history?'occurred_at':'created_at'],beforeId:last.id}:null,
          order:history?'occurred_at_desc':'created_at_desc'})
      } catch {return res.status(503).json({error:'Conversation history unavailable'})}
    }
  }
  async function markRead(req,res) {
    res.set('Cache-Control','no-store')
    try {
      const c=getConfig(),b=req.body||{}
      if(!canChat(req.auth)||!c||req.auth.orgId!==c.org||!UUID.test(req.auth.userId||''))
        return res.status(403).json({error:'CRM messaging permission required'})
      if(!isEnabled()||!activityEnabled()) return res.status(503).json({error:'Read tracking disabled'})
      if(!UUID.test(req.params.id||'')||Object.keys(b).some(k=>!['eventIds','orgId'].includes(k))||
        !Array.isArray(b.eventIds)||!b.eventIds.length||b.eventIds.length>100||b.eventIds.some(id=>typeof id!=='string'||!UUID.test(id)))
        return res.status(400).json({error:'Invalid events'})
      const result=await call('crm_conversation_mark_read',{p_org:c.org,p_actor:req.auth.userId,
        p_conversation:req.params.id,p_events:b.eventIds})
      return res.status(result.error?({forbidden:403,not_found:404}[result.error]||400):200).json(result)
    }catch{return res.status(503).json({error:'Read status unavailable'})}
  }
  return {associate,tick,start,markRead,list:handler(false),history:handler(true)}
}
module.exports={createConversations}
