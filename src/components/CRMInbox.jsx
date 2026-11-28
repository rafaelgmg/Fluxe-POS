import { useEffect, useMemo, useState, useRef } from 'react'
import { fetchMessageActivity } from '../services/supabaseCRM'
import { getOrgId } from '../services/supabaseRead'
import CRMConversation from './CRMConversation'

export default function CRMInbox({customers,initialCustomer,onProfile,...chat}) {
  const initialized=useRef(false)
  const [selected,setSelected]=useState(initialCustomer||null),[activity,setActivity]=useState([])
  const [search,setSearch]=useState(''),[create,setCreate]=useState(false),[info,setInfo]=useState(false)
  const [error,setError]=useState(''),[cursor,setCursor]=useState(null),[more,setMore]=useState(false),[busy,setBusy]=useState(false)
  useEffect(()=>{
    let active=true,running=false
    async function refresh(){
      if(running||document.visibilityState==='hidden')return
      running=true
      try{
        const rows=await fetchMessageActivity(await getOrgId())
        if(active){setActivity(prev=>[...new Map([...prev,...rows].map(r=>[r.id,r])).values()]);if(!initialized.current){setCursor(rows.at(-1));setMore(rows.length===100);initialized.current=true;}setError('')}
      }catch{if(active)setError('Unable to refresh conversations.')}
      finally{running=false}
    }
    void refresh();const timer=setInterval(refresh,10000)
    document.addEventListener('visibilitychange',refresh)
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',refresh)}
  },[])
  async function older(){
    setBusy(true)
    try{const rows=await fetchMessageActivity(await getOrgId(),cursor);setActivity(prev=>[...new Map([...prev,...rows].map(r=>[r.id,r])).values()]);setCursor(rows.at(-1)||cursor);setMore(rows.length===100);setError('')}
    catch{setError('Unable to load older conversations.')}
    finally{setBusy(false)}
  }
  const latest=useMemo(()=>{
    const map=new Map()
    for(const row of activity)if(row.customerId&&(!map.has(row.customerId)||map.get(row.customerId).createdAt<row.createdAt))map.set(row.customerId,row)
    return map
  },[activity])
  const list=customers.filter(c=>!c.archived&&(create||latest.has(c.supabaseId))&&(`${c.firstName} ${c.lastName} ${c.phone}`.toLowerCase().includes(search.toLowerCase()) || (search.replace(/\D/g,'').length>0&&(c.phone||'').replace(/\D/g,'').includes(search.replace(/\D/g,'')))))
    .sort((a,b)=>(latest.get(b.supabaseId)?.createdAt||'').localeCompare(latest.get(a.supabaseId)?.createdAt||''))
  const customer=customers.find(c=>c.id===selected?.id)||selected
  return <div className={`crm-inbox ${customer?'has-selection':''}`}>
    <aside className="crm-conversations"><header><h2>Messages</h2><button onClick={()=>setCreate(!create)}>{create?'All conversations':'+ New conversation'}</button></header>
      <input aria-label="Search conversations" placeholder="Search name or phone" value={search} onChange={e=>setSearch(e.target.value)}/>
      {error&&<p role="alert" className="crm-warning">{error}</p>}
      <div className="crm-conversation-list">{list.map(c=>{const last=latest.get(c.supabaseId);return <button key={c.id} className={`crm-conversation-item ${c.id===customer?.id?'selected':''}`} onClick={()=>{setSelected(c);setCreate(false)}}><span className="crm-avatar">{c.firstName?.[0]}{c.lastName?.[0]}</span><span className="crm-grow"><strong>{c.firstName} {c.lastName}</strong><small>{last?.body||'Start a conversation'}</small></span>{last&&<time>{new Date(last.createdAt).toLocaleDateString([],{month:'short',day:'numeric'})}</time>}</button>})}
      {!list.length&&<p className="crm-empty">{create?'No matching customers.':'No conversations in the loaded activity. Start a new conversation or load older activity.'}</p>}
      {more&&!create&&<button disabled={busy} onClick={older}>{busy?'Loading…':'Load older conversations'}</button>}</div>
      <small className="crm-notice">Conversations from loaded SMS activity. Read/unread tracking is not enabled.</small>
    </aside>
    <main className="crm-chat-main">{customer?<><nav className="crm-chat-nav"><button onClick={()=>setSelected(null)}>← Conversations</button><button onClick={()=>setInfo(!info)}>{info?'Hide details':'Customer details'}</button></nav><CRMConversation key={customer.id} customer={customer} {...chat} onProfile={()=>onProfile(customer)}/></>:<div className="crm-empty">Select a conversation to view messages</div>}</main>
    {info&&customer&&<aside className="crm-customer-info"><button onClick={()=>setInfo(false)}>Close details</button><h3>{customer.firstName} {customer.lastName}</h3><p>{customer.phone}</p><p>Total spent: ${(customer.purchases||[]).reduce((sum,p)=>sum+Number(p.total||0),0).toFixed(2)}</p><p>Purchases: {customer.purchases?.length||0}</p><p>Last purchase: {(customer.purchases||[]).map(p=>p.date).filter(Boolean).sort().at(-1)||'None'}</p><p>Preferences: {(customer.fragrancePreferences||[]).join(', ')||'None'}</p><p>SMS: {customer.smsConsentStatus||'unknown'}</p><h4>Notes</h4><p style={{whiteSpace:'pre-wrap'}}>{customer.notes||'No notes'}</p><button onClick={()=>onProfile(customer)}>View full customer profile</button></aside>}
  </div>
}
