// Stage 1 SMS transport. No provider calls or environment loading at import time.
const { normalizePhone } = require('./receiptAuthorization')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SID = /^SM[0-9a-f]{32}$/i
const STATUS = new Set(['accepted','queued','sending','sent','delivered','undelivered','failed'])
function config(env) {
  if (env.CRM_CHAT_ENABLED !== 'true') return null
  const validUrl = (value, path) => {
    try { const u = new URL(value); return u.protocol === 'https:' && u.pathname === path && !u.search && !u.hash && !u.username && !u.password } catch { return false }
  }
  if (!UUID.test(env.ORG_ID || '') || !/^AC[0-9a-f]{32}$/i.test(env.TWILIO_ACCOUNT_SID || '') || !env.TWILIO_AUTH_TOKEN ||
      !env.TWILIO_PHONE_NUMBER || normalizePhone(env.TWILIO_PHONE_NUMBER) !== env.TWILIO_PHONE_NUMBER ||
      !validUrl(env.TWILIO_SMS_WEBHOOK_URL, '/api/webhooks/twilio/sms') ||
      !validUrl(env.CRM_CHAT_STATUS_URL, '/api/webhooks/twilio/chat-status') ||
      (env.CRM_CHAT_TEST_NUMBER && normalizePhone(env.CRM_CHAT_TEST_NUMBER) !== env.CRM_CHAT_TEST_NUMBER)) throw new Error('Invalid CRM chat configuration')
  return { org: env.ORG_ID, account: env.TWILIO_ACCOUNT_SID, token: env.TWILIO_AUTH_TOKEN,
    from: env.TWILIO_PHONE_NUMBER, inboundUrl: env.TWILIO_SMS_WEBHOOK_URL, statusUrl: env.CRM_CHAT_STATUS_URL,
    testNumber: env.CRM_CHAT_TEST_NUMBER || null,
    sending: env.CRM_CHAT_SEND_ENABLED === 'true' && env.CRM_CHAT_WORKER_ENABLED === 'true' }
}
function canChat(auth) { return auth && (auth.role === 'admin' && auth.crmAdmin === true) }
async function rpc(getClient, name, args) {
  const { data, error } = await getClient().rpc(name, args).abortSignal(AbortSignal.timeout(10000))
  if (error || data == null) throw new Error('Chat database unavailable')
  return data
}
function createHandlers({ getClient, getConfig, validateRequest, associateMessage=async()=>{} }) {
  // Projection failures must never turn a durable send/receive into a retry.
  const project=async(org,id)=>{if(id) {try {await associateMessage(org,id)} catch { /* recovery job retries */ }}}
  const unavailable = res => res.status(503).json({ error: 'Chat unavailable. Check status before retrying the same request.' })
  const scoped = (req, c) => c && req.auth?.orgId === c.org && canChat(req.auth)
  return {
    async capabilities(req, res) {
      res.set('Cache-Control','no-store')
      if (!canChat(req.auth)) return res.status(403).json({ error: 'CRM messaging permission required' })
      try {
        const c = getConfig()
        if (!c) return res.json({ enabled: false, sendingEnabled: false })
        if (!scoped(req,c)) return res.status(403).json({ error: 'Organization denied' })
        return res.json({ enabled: true, sendingEnabled: c.sending, testOnly: !!c.testNumber })
      } catch { return unavailable(res) }
    },
    async enqueue(req,res) {
      res.set('Cache-Control','no-store')
      try {
        const c = getConfig()
        if (!scoped(req,c)) return res.status(403).json({ error: 'CRM messaging permission required' })
        if (!c.sending) return res.status(503).json({ error: 'Chat sending is disabled' })
        const b = req.body || {}
        if (Object.keys(b).some(k => !['customerId','idempotencyKey','message','orgId'].includes(k)) ||
          !UUID.test(b.customerId || '') || !UUID.test(b.idempotencyKey || '') || typeof b.message !== 'string' ||
          !b.message.trim() || b.message.length>1600) return res.status(400).json({ error: 'Customer, request ID and text (up to 1600 characters) required' })
        const result = await rpc(getClient,'crm_chat_enqueue',{ p_org:c.org,p_actor:req.auth.userId,p_customer:b.customerId,
          p_key:b.idempotencyKey,p_body:b.message.trim(),p_account:c.account,p_from:c.from,p_test_number:c.testNumber })
        if (result.error) {
          const code = { forbidden:403,customer_unavailable:404,invalid_phone:400,test_number_only:403,opted_out:403,rate_limit:429,idempotency_conflict:409 }[result.error] || 400
          return res.status(code).json({ error: result.error })
        }
        await project(c.org,result.id)
        return res.status(result.duplicate ? 200 : 202).json({ id:result.id,status:result.status,queued:true,duplicate:result.duplicate })
      } catch { return unavailable(res) }
    },
    async requestStatus(req,res) {
      res.set('Cache-Control','no-store')
      try {
        const c=getConfig()
        if (!scoped(req,c)) return res.status(403).json({error:'CRM messaging permission required'})
        if (!UUID.test(req.params.key || '')) return res.status(400).json({error:'Invalid request ID'})
        const {data,error}=await getClient().from('customer_messages').select('id,status,body,created_at')
          .eq('organization_id',c.org).eq('origin','chat').eq('requested_by_auth_id',req.auth.userId)
          .eq('idempotency_key',req.params.key).maybeSingle().abortSignal(AbortSignal.timeout(10000))
        if(error) throw error
        return res.json({message:data})
      } catch {return unavailable(res)}
    },
    async inbound(req,res) {
      try {
        const c=getConfig(), b=req.body || {}
        if (!c) return res.status(503).send('Chat disabled')
        if (Object.keys(req.query || {}).length || !validateRequest(c.token,req.headers['x-twilio-signature'] || '',c.inboundUrl,b)) return res.status(403).send('Invalid signature')
        if (b.AccountSid!==c.account || b.To!==c.from || normalizePhone(b.From)!==b.From || !b.From ||
          !/^(SM|MM)[0-9a-f]{32}$/i.test(b.MessageSid || '') || typeof b.Body!=='string' || b.Body.length>5000) return res.status(400).send('Invalid envelope')
        const mediaCount=Number(b.NumMedia || 0)
        if(!Number.isInteger(mediaCount) || mediaCount<0 || mediaCount>10) return res.status(400).send('Invalid media count')
        const media=[]
        for(let i=0;i<mediaCount;i++) {
          if(typeof b[`MediaUrl${i}`]!=='string' || typeof b[`MediaContentType${i}`]!=='string') return res.status(400).send('Invalid media')
          media.push({url:b[`MediaUrl${i}`],contentType:b[`MediaContentType${i}`]})
        }
        const keyword=b.Body.trim().toUpperCase()
        const optout=['STOP','START','HELP'].includes(b.OptOutType) ? b.OptOutType
          : ['STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT','REVOKE','OPTOUT'].includes(keyword) ? 'STOP'
          : ['START','UNSTOP'].includes(keyword) ? 'START' : ''
        const result=await rpc(getClient,'crm_chat_inbound',{p_org:c.org,p_account:c.account,p_sid:b.MessageSid,
          p_from:b.From,p_to:b.To,p_body:b.Body,p_optout:optout,p_media:media})
        await project(c.org,result.id)
        // Acknowledge only after both message and consent transaction committed.
        return res.type('text/xml').send('<Response></Response>')
      } catch {return res.status(503).send('Message persistence unavailable')}
    },
    async status(req,res) {
      try {
        const c=getConfig(), b=req.body || {}, id=req.query?.id
        if (!c) return res.status(503).send('Chat disabled')
        if(!UUID.test(id || '') || Object.keys(req.query).length!==1) return res.status(400).send('Invalid reference')
        const url=`${c.statusUrl}?id=${id}`
        if(!validateRequest(c.token,req.headers['x-twilio-signature'] || '',url,b)) return res.status(403).send('Invalid signature')
        if(b.AccountSid!==c.account || b.From!==c.from || !SID.test(b.MessageSid || '') || !STATUS.has(b.MessageStatus) ||
          !b.To || normalizePhone(b.To)!==b.To) return res.status(400).send('Invalid envelope')
        const result=await rpc(getClient,'crm_chat_status',{p_org:c.org,p_id:id,p_account:c.account,p_sid:b.MessageSid,
          p_status:b.MessageStatus,p_from:b.From,p_to:b.To,p_error:/^\d{1,8}$/.test(b.ErrorCode || '') ? b.ErrorCode : null})
        if(result.error) return res.status(409).send('Message mismatch')
        return res.sendStatus(204)
      } catch {return res.status(503).send('Status persistence unavailable')}
    },
  }
}
function createWorker({ getClient, c, send, campaign=false, log=console }) {
  let running=false
  const finish=async (row,status,error) => {
    const {error:dbError}=await getClient().from('customer_messages').update({status,error_message:error})
      .eq('id',row.id).eq('organization_id',c.org).eq('origin','chat').eq('status','processing')
      .is('twilio_message_sid',null).abortSignal(AbortSignal.timeout(10000))
    if(dbError) throw dbError
  }
  return { async tick() {
    if(running || !c?.sending) return
    running=true
    try {
      let expiry=getClient().from('customer_messages').update({status:'uncertain',error_message:'worker_interrupted'})
        .eq('organization_id',c.org).eq('origin','chat').eq('direction','outbound').eq('status','processing')
        .eq('attempts',1).eq('provider_account_sid',c.account).eq('from_phone',c.from)
        .lt('updated_at',new Date(Date.now()-15*60000).toISOString())
      if(c.testNumber) expiry=expiry.eq('to_phone',c.testNumber)
      const {error}=await expiry.abortSignal(AbortSignal.timeout(10000)); if(error) throw error
      const claimed=await rpc(getClient,campaign?'crm_campaign_claim':'crm_chat_claim',campaign
        ? {p_org:c.org,p_account:c.account,p_from:c.from,p_test:c.testNumber}
        : {p_org:c.org,p_account:c.account,p_from:c.from,p_test_number:c.testNumber})
      const rows=campaign?(claimed.id?[claimed]:[]):claimed
      if(!Array.isArray(rows) || rows.length>1) throw new Error('Invalid claim')
      const row=rows[0]; if(!row) return
      if(row.organization_id!==c.org || row.origin!=='chat' || row.direction!=='outbound' || row.channel!=='sms' ||
        row.status!=='processing' || row.attempts!==1 || row.provider_account_sid!==c.account || row.from_phone!==c.from ||
        !UUID.test(row.id || '') || !row.to_phone || normalizePhone(row.to_phone)!==row.to_phone ||
        (c.testNumber && row.to_phone!==c.testNumber) || !row.body || row.body.length>1600) {
        throw new Error('Claim scope mismatch')
      }
      if(await rpc(getClient,campaign?'crm_campaign_eligible':'crm_chat_eligible',campaign
        ? {p_org:c.org,p_message:row.id}:{p_org:c.org,p_id:row.id})!==true) {
        await finish(row,'cancelled','customer_or_consent_changed'); return
      }
      let message
      try { message=await send({from:c.from,to:row.to_phone,body:row.body,statusCallback:`${c.statusUrl}?id=${row.id}`}) }
      catch(e) {
        const definite=Number.isInteger(e.status) && e.status>=400 && e.status<500 && e.status!==408
        await finish(row,definite?'failed':'uncertain',definite?'provider_rejected':'provider_outcome_unknown'); return
      }
      if(!SID.test(message?.sid || '')) {await finish(row,'uncertain','missing_provider_confirmation');return}
      const result=await rpc(getClient,'crm_chat_status',{p_org:c.org,p_id:row.id,p_account:c.account,p_sid:message.sid,
        p_status:STATUS.has(message.status)?message.status:'accepted',p_from:c.from,p_to:row.to_phone,p_error:null})
      if(result.error) throw new Error('Outcome not persisted')
    } catch {log.warn('[CRMChat] Processing interrupted; check stored status. No automatic resend.')}
    finally {running=false}
  } }
}
function startWorker(env,getClient) {
  let c
  try {c=config(env)} catch {console.warn('[CRMChat] Disabled: invalid configuration');return}
  if(!c?.sending) {console.info('[CRMChat] Sending disabled');return}
  const client=require('twilio')(c.account,c.token,{autoRetry:false,timeout:30000})
  const worker=createWorker({getClient,c,send:payload=>client.messages.create(payload)})
  const timer=setInterval(()=>void worker.tick(),5000);timer.unref();void worker.tick()
  console.info('[CRMChat] Worker enabled', {testOnly:!!c.testNumber})
}
module.exports={config,canChat,createHandlers,createWorker,startWorker}
