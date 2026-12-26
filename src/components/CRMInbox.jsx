import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchConversations, fetchConversationHistory, markConversationRead, conversationCustomer, sameSMSPhone } from '../services/crmConversations'
import { getCRMAdminToken } from '../services/crmAdminSession'
import CRMConversation from './CRMConversation'

const merge=(prev,next)=>[...new Map([...prev,...next].map(c=>[c.id,c])).values()]
  .sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id))
const emptyHistory=async()=>({items:[],nextCursor:null})

export default function CRMInbox(props) {
  // Authentication owner remains mounted in the CRM header.
  const [session,setSession]=useState(()=>getCRMAdminToken())
  useEffect(()=>{
    const check=()=>setSession(getCRMAdminToken())
    const timer=setInterval(check,1000);document.addEventListener('visibilitychange',check)
    return()=>{clearInterval(timer);document.removeEventListener('visibilitychange',check)}
  },[])
  if(!session)return <div className="crm-empty" role="status">Sign in through Messaging access to view conversations.</div>
  return <InboxSession key={session} {...props}/>
}

function InboxSession({customers,initialCustomer,onProfile,onSendSMS,onUpdateSmsConsent,messagingNotice}) {
  const [selected,setSelected]=useState(null),[draft,setDraft]=useState(initialCustomer||null)
  const [conversations,setConversations]=useState([]),[search,setSearch]=useState('')
  const [create,setCreate]=useState(false),[info,setInfo]=useState(false)
  const [error,setError]=useState(''),[cursor,setCursor]=useState(null),[busy,setBusy]=useState(false)
  const initialized=useRef(false),alive=useRef(true),olderLock=useRef(false),refresh=useRef(null)
  const initialResolved=useRef(false)
  const olderLoaded=useRef(false)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  useEffect(()=>{
    let active=true,running=false
    async function load(){
      if(running||document.visibilityState==='hidden')return
      running=true
      try {
        const result=await fetchConversations()
        if(active){setConversations(prev=>merge(prev,result.items));if(!olderLoaded.current)setCursor(result.nextCursor);initialized.current=true;setError('')}
      }catch(e){if(active)setError(e.message)}finally{running=false}
    }
    refresh.current=load;void load();const timer=setInterval(load,10000)
    document.addEventListener('visibilitychange',load)
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',load)}
  },[])
  // Select by stored customer ID, never guess a link from a phone number.
  useEffect(()=>{
    if(initialResolved.current||!initialized.current||!initialCustomer||draft?.id!==initialCustomer.id)return
    initialResolved.current=true
    if(!draft?.supabaseId)return
    const matches=conversations.filter(c=>c.latest_message?.customer_id===draft.supabaseId)
    if(matches.length===1){setSelected(matches[0].id);setDraft(null)}
  },[draft,conversations,initialCustomer])
  async function older(){
    if(olderLock.current||!cursor)return
    olderLock.current=true;olderLoaded.current=true;setBusy(true)
    try {const result=await fetchConversations(cursor);if(alive.current){setConversations(prev=>merge(prev,result.items));setCursor(result.nextCursor);setError('')}}
    catch(e){if(alive.current)setError(e.message)}finally{olderLock.current=false;if(alive.current)setBusy(false)}
  }
  const conversation=conversations.find(c=>c.id===selected)
  const customer=conversation?conversationCustomer(conversation,customers):customers.find(c=>c.id===draft?.id)||draft
  const history=useCallback((_customer,options)=>conversation?fetchConversationHistory(conversation.id,options?.before):emptyHistory(),[conversation?.id])
  const markRead=useCallback(async ids=>{await markConversationRead(conversation.id,ids);void refresh.current?.()},[conversation?.id])
  const entries=useMemo(()=>conversations.map(c=>({conversation:c,customer:conversationCustomer(c,customers)})),[conversations,customers])
  const match=c=>`${c.firstName} ${c.lastName} ${c.phone}`.toLowerCase().includes(search.toLowerCase()) ||
    (search.replace(/\D/g,'').length>0&&(c.phone||'').replace(/\D/g,'').includes(search.replace(/\D/g,'')))
  const list=create?customers.filter(c=>!c.archived&&match(c)).map(c=>({customer:c})):entries.filter(e=>match(e.customer)||e.conversation.remote_phone.includes(search))
  const known=!!customer?.supabaseId
  const replyAllowed=known&&(!conversation||(conversation.channel==='sms'&&sameSMSPhone(customer.phone,conversation.remote_phone)))
  const restriction=!known?'This number is not linked to a customer. Replying is unavailable.':!replyAllowed?
    'This conversation uses a different number or channel. Open the customer profile to start a new SMS.':null
  const notice=[messagingNotice,restriction].filter(Boolean).join(' ')
  const send=useCallback(async(...args)=>{
    const result=await onSendSMS(...args)
    void refresh.current?.();return result
  },[onSendSMS])
  return <div className={`crm-inbox ${customer?'has-selection':''}`}>
    <aside className="crm-conversations"><header><h2>Messages</h2><button onClick={()=>setCreate(!create)}>{create?'All conversations':'+ New conversation'}</button></header>
      <input aria-label="Search conversations" placeholder="Search loaded conversations" value={search} onChange={e=>setSearch(e.target.value)}/>
      <button onClick={()=>refresh.current?.()}>Refresh conversations</button>
      {error&&<p role="alert" className="crm-warning">{error}</p>}
      <div className="crm-conversation-list">{list.map(({customer:c,conversation:conv})=>{
        const last=conv?.latest_message
        return <button key={conv?.id||c.id} className={`crm-conversation-item ${(conv?conv.id===selected:c.id===draft?.id)?'selected':''}`} onClick={()=>{setSelected(conv?.id||null);setDraft(conv?null:c);setCreate(false);setInfo(false)}}>
          <span className="crm-avatar">{c.firstName?.[0]}{c.lastName?.[0]}</span><span className="crm-grow"><strong>{c.firstName} {c.lastName}</strong>
          {conv&&<small>{conv.remote_phone} · {conv.channel.toUpperCase()}</small>}<small>{last?.body||'Start a conversation'}</small></span>
          {conv?.unread_count>0&&<span aria-label={`${conv.unread_count} unread messages`}>{conv.unread_count} unread</span>}
          {last&&<time>{new Date(last.created_at).toLocaleDateString([],{month:'short',day:'numeric'})}</time>}</button>
      })}
      {!list.length&&<p className="crm-empty">{create?'No matching customers.':'No matching conversations loaded. Refresh or load older conversations.'}</p>}
      {cursor&&!create&&<button disabled={busy} onClick={older}>{busy?'Loading…':'Load older conversations'}</button>}</div>
      <small className="crm-notice">Newest conversations first. Search covers loaded conversations. {conversations.some(c=>c.read_tracking)?'Unread counts are personal to your administrator account.':'Read/unread tracking is not enabled.'}</small>
    </aside>
    <main className="crm-chat-main">{customer?<><nav className="crm-chat-nav"><button onClick={()=>{setSelected(null);setDraft(null);setInfo(false)}}>← Conversations</button>
      {known&&<button onClick={()=>setInfo(!info)}>{info?'Hide details':'Customer details'}</button>}</nav>
      <CRMConversation key={conversation?.id||`draft:${customer.id}`} customer={conversation?{...customer,phone:conversation.remote_phone}:customer}
        onGetSMSHistory={history} onSendSMS={replyAllowed&&onSendSMS?send:null}
        onMarkRead={conversation?.read_tracking?markRead:undefined}
        messagingNotice={notice} onProfile={known?()=>onProfile(customer):undefined}
        onUpdateSmsConsent={known&&onUpdateSmsConsent?(_customer,status)=>onUpdateSmsConsent(customer,status):undefined}/>
      {draft&&<p className="crm-notice">Choose an existing conversation from the list to read its history. New messages appear after association.</p>}
    </>:<div className="crm-empty">Select a conversation to view messages</div>}</main>
    {info&&known&&customer&&<aside className="crm-customer-info"><button onClick={()=>setInfo(false)}>Close details</button><h3>{customer.firstName} {customer.lastName}</h3><p>{customer.phone}</p>
      <p>Total spent: ${(customer.purchases||[]).reduce((sum,p)=>sum+Number(p.total||0),0).toFixed(2)}</p><p>Purchases: {customer.purchases?.length||0}</p>
      <p>Last purchase: {(customer.purchases||[]).map(p=>p.date).filter(Boolean).sort().at(-1)||'None'}</p>
      <p>Preferences: {(customer.fragrancePreferences||[]).join(', ')||'None'}</p><p>SMS: {customer.smsConsentStatus||'unknown'}</p><h4>Notes</h4><p style={{whiteSpace:'pre-wrap'}}>{customer.notes||'No notes'}</p><button onClick={()=>onProfile(customer)}>View full customer profile</button></aside>}
  </div>
}
