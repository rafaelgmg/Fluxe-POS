import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, RefreshCw, Send, UserRound } from 'lucide-react'
import './crmMessaging.css'

export const messageStatus = status => ({queued:'Queued',processing:'Processing',accepted:'Provider accepted',sending:'Sending',sent:'Sent · delivery unconfirmed',delivered:'Delivered',failed:'Failed',undelivered:'Not delivered',uncertain:'Unconfirmed · do not resend',cancelled:'Cancelled',received:'Received',dry_run:'Simulation'})[status] || status
export function mergeMessages(previous, incoming) {
  return [...new Map([...previous,...incoming].map(m=>[m.id,m])).values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||(a.eventId||a.id).localeCompare(b.eventId||b.id))
}
function dayLabel(value) {
  const date=new Date(value), today=new Date(), yesterday=new Date()
  yesterday.setDate(today.getDate()-1)
  return date.toDateString()===today.toDateString()?'Today':date.toDateString()===yesterday.toDateString()?'Yesterday':date.toLocaleDateString()
}
export default function CRMConversation({customer,onGetSMSHistory,onSendSMS,messagingNotice,onProfile,onExpand,onUpdateSmsConsent,onMarkRead}) {
  const [rows,setRows]=useState([]),[text,setText]=useState(''),[busy,setBusy]=useState(false)
  const [loading,setLoading]=useState(false),[error,setError]=useState(''),[sendError,setSendError]=useState('')
  const [older,setOlder]=useState(false),[more,setMore]=useState(false),[newMessages,setNewMessages]=useState(false)
  const [consentBusy,setConsentBusy]=useState(false)
  const [readBusy,setReadBusy]=useState(false)
  async function markRead(){
    const ids=rows.filter(m=>m.eventId&&m.direction==='inbound'&&!m.read_by_me).slice(-100).map(m=>m.eventId)
    if(!ids.length||readBusy||document.visibilityState==='hidden')return
    setReadBusy(true)
    try{await onMarkRead(ids);if(alive.current)setRows(prev=>prev.map(m=>ids.includes(m.eventId)?{...m,read_by_me:true}:m))}
    catch(e){if(alive.current)setError(e.message)}finally{if(alive.current)setReadBusy(false)}
  }
  async function changeConsent(status) {
    setConsentBusy(true)
    try { await onUpdateSmsConsent(customer,status) }
    catch { setSendError('Unable to update SMS consent.') }
    finally { if(alive.current)setConsentBusy(false) }
  }
  const viewport=useRef(null), input=useRef(null), refresh=useRef(null), lock=useRef(false), initial=useRef(true)
  const nearBottom=useRef(true), scroll=useRef(null), alive=useRef(true)
  const cursor=useRef(null),paged=useRef(false)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  useEffect(()=>{
    let active=true,running=false
    const load=async()=>{
      if(running||document.visibilityState==='hidden'||!onGetSMSHistory)return
      running=true;setLoading(true)
      try {
        const result=await onGetSMSHistory(customer)
        const page=Array.isArray(result)?result:result.items
        if(!active)return
        if(initial.current){paged.current=!Array.isArray(result);cursor.current=result.nextCursor??null;setMore(paged.current?!!cursor.current:page.length===50);scroll.current='bottom';initial.current=false}
        else if(nearBottom.current)scroll.current='bottom'
        setRows(prev=>{
          if(!nearBottom.current && page.some(m=>!prev.some(p=>p.id===m.id)))setNewMessages(true)
          return mergeMessages(prev,page)
        });setError('')
      }catch(e){if(active)setError(`Unable to refresh messages. ${e.message||'Your loaded history is preserved.'}`)}
      finally{running=false;if(active)setLoading(false)}
    }
    refresh.current=load;void load()
    const timer=setInterval(load,10000)
    document.addEventListener('visibilitychange',load)
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',load)}
  },[customer.id,onGetSMSHistory])
  useLayoutEffect(()=>{
    const el=viewport.current
    if(!el||!scroll.current)return
    if(scroll.current==='bottom'){el.scrollTop=el.scrollHeight;nearBottom.current=true;setNewMessages(false)}
    else el.scrollTop=el.scrollHeight-scroll.current.height+scroll.current.top
    scroll.current=null
  },[rows])
  useLayoutEffect(()=>{if(input.current){input.current.style.height='auto';input.current.style.height=Math.min(input.current.scrollHeight,140)+'px'}},[text])
  async function loadOlder(){
    if(older||!rows.length)return
    setOlder(true)
    try{
      const result=await onGetSMSHistory(customer,{before:paged.current?cursor.current:rows[0]})
      const page=Array.isArray(result)?result:result.items
      if(!alive.current)return
      const el=viewport.current
      scroll.current={height:el.scrollHeight,top:el.scrollTop}
      if(!Array.isArray(result))cursor.current=result.nextCursor
      setRows(prev=>mergeMessages(prev,page));setMore(Array.isArray(result)?page.length===50:!!result.nextCursor);setError('')
    }catch{if(alive.current)setError('Unable to load older messages. Try again.')}
    finally{if(alive.current)setOlder(false)}
  }
  const blocked=!onSendSMS||customer.smsConsentStatus==='opted_out'||customer.archived
  async function send(){
    if(blocked||lock.current||!text.trim()||text.length>1600)return
    lock.current=true;setBusy(true);setSendError('')
    try{
      const result=await onSendSMS(customer,text.trim(),'sms')
      if(!alive.current)return
      scroll.current='bottom';nearBottom.current=true
      setRows(prev=>mergeMessages(prev,[{id:result.id||result.sid,body:result.body||text.trim(),direction:'outbound',status:result.status||'queued',createdAt:new Date().toISOString()}]))
      setText('');void refresh.current?.()
    }catch(e){if(alive.current)setSendError(e.message||'Send not confirmed. Keep the same text to check its status.')}
    finally{lock.current=false;if(alive.current)setBusy(false)}
  }
  return <section className="crm-conversation" aria-label="Customer conversation">
    <header className="crm-chat-header"><span className="crm-avatar">{customer.firstName?.[0]}{customer.lastName?.[0]}</span><div className="crm-grow"><strong>{customer.firstName} {customer.lastName}</strong><small>{customer.phone} · SMS {customer.smsConsentStatus||'unknown'}</small></div>
      <button title="Refresh messages" aria-label="Refresh messages" onClick={()=>refresh.current?.()} disabled={loading}><RefreshCw size={17}/></button>
      {onProfile&&<button title="View customer profile" aria-label="View customer profile" onClick={onProfile}><UserRound size={17}/></button>}
      {onExpand&&<button onClick={onExpand}>Open in Inbox</button>}
      {onMarkRead&&<button onClick={markRead} disabled={readBusy||!rows.some(m=>m.eventId&&m.direction==='inbound'&&!m.read_by_me)}>Mark loaded messages read</button>}
      {onUpdateSmsConsent&&<button disabled={consentBusy} onClick={()=>changeConsent(customer.smsConsentStatus==='opted_in'?'opted_out':'opted_in')}>{customer.smsConsentStatus==='opted_in'?'Opt Out':'Opt In'}</button>}
    </header>
    {error&&<p role="alert" className="crm-warning">{error}</p>}
    <div className="crm-history" ref={viewport} onScroll={()=>{const el=viewport.current;nearBottom.current=el.scrollHeight-el.scrollTop-el.clientHeight<80;if(nearBottom.current)setNewMessages(false)}}>
      {more&&<button className="crm-older" disabled={older} onClick={loadOlder}>{older?'Loading…':'Load older messages'}</button>}
      {!rows.length&&<p className="crm-empty">{loading?'Loading messages…':'No messages yet. Start the conversation below.'}</p>}
      {rows.map((m,i)=><div key={m.id}>
        {(i===0||dayLabel(rows[i-1].createdAt)!==dayLabel(m.createdAt))&&<div className="crm-date">{dayLabel(m.createdAt)}</div>}
        <article className={`crm-bubble ${i>0&&rows[i-1].direction===m.direction&&new Date(m.createdAt)-new Date(rows[i-1].createdAt)<300000?'grouped':''} ${m.direction==='outbound'?'outbound':'inbound'} ${['failed','undelivered','uncertain'].includes(m.status)?'failed':''}`}>
          <div>{m.body}</div>{m.media?.length>0&&<small>{m.media.length} attachment(s) · preview unavailable</small>}
          <footer><span>{m.origin==='receipt'?'Receipt':m.origin==='campaign'?'Campaign':m.direction==='inbound'?'Customer':'Chat'}{m.author_name?` · ${m.author_name}`:''}</span><time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</time><span>{messageStatus(m.status)}</span></footer>
        </article></div>)}
    </div>
    {newMessages&&<button className="crm-new" onClick={()=>{viewport.current.scrollTop=viewport.current.scrollHeight;nearBottom.current=true;setNewMessages(false)}}><ArrowDown size={15}/> New messages</button>}
    <div className="crm-composer">
      {messagingNotice&&<p className="crm-notice">{messagingNotice}</p>}
      {customer.smsConsentStatus==='opted_out'&&<p className="crm-warning">Customer opted out. SMS sending is blocked.</p>}
      {!onSendSMS&&!messagingNotice&&<p className="crm-notice">Sign in as an authorized administrator to send.</p>}
      {sendError&&<p role="alert" className="crm-warning">{sendError}</p>}
      <div className="crm-compose-row"><textarea ref={input} aria-label="Message" placeholder="Type a message..." value={text} maxLength={1600} rows={1} disabled={busy} onChange={e=>setText(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send()}}}/><button className="crm-send" aria-label="Send SMS" title="Send SMS" disabled={blocked||busy||!text.trim()} onClick={send}>{busy?'Sending…':<Send size={20}/>}</button></div>
      <small>{text.length}/1600 · Enter to send · Shift + Enter for a new line</small>
    </div>
  </section>
}
