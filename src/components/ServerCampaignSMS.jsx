import {useEffect,useRef,useState} from 'react'
import {backendFetch} from '../services/backendApi'
import {getCRMAdminToken} from '../services/crmAdminSession'
import {useTheme} from '../theme/ThemeContext'
import './crmMessaging.css'

async function request(path,body){
  const token=getCRMAdminToken()
  if(!token)throw new Error('Sign in through Messaging access with your individual administrator account.')
  const response=await backendFetch('/api/crm/campaigns'+path,{method:body?'POST':'GET',
    headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)})
  if(getCRMAdminToken()!==token)throw new Error('Messaging session changed. Sign in again.')
  const data=await response.json()
  if(!response.ok){const error=new Error(data.error||'Campaign service unavailable');error.definite=response.status>=400&&response.status<500&&response.status!==408&&response.status!==409;throw error}
  return data
}
const withoutFooter=value=>(value||'').replace(/\s*Reply STOP to unsubscribe\.\s*$/i,'')
export default function ServerCampaignSMS({customers=[],initialSelected,initialMessage,legacyHistory,templates=[]}){
  const {tokens}=useTheme()
  const [name,setName]=useState(''),[body,setBody]=useState(withoutFooter(initialMessage)),[when,setWhen]=useState('')
  const [selected,setSelected]=useState(()=>new Set(initialSelected||[])),[search,setSearch]=useState('')
  const [rows,setRows]=useState([]),[cursor,setCursor]=useState(null),[config,setConfig]=useState(null)
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false)
  const [session,setSession]=useState(()=>getCRMAdminToken()),[uncertain,setUncertain]=useState(false)
  const pending=useRef(null),alive=useRef(true),lock=useRef(false),olderLoaded=useRef(false)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  useEffect(()=>{const timer=setInterval(()=>setSession(getCRMAdminToken()),1000);return()=>clearInterval(timer)},[])
  useEffect(()=>{
    let active=true
    setRows([]);setCursor(null);setConfig(null);olderLoaded.current=false
    async function load(){
      if(!session||document.visibilityState==='hidden')return
      try{const c=await request('/config');if(active)setConfig(c)
        if(c.enabled){const r=await request('');if(active){setRows(prev=>[...new Map([...prev,...r.items].map(x=>[x.id,x])).values()].sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id)));if(!olderLoaded.current)setCursor(r.nextCursor)}}
      }catch(e){if(active)setError(e.message)}
    }
    void load();const timer=setInterval(load,10000);return()=>{active=false;clearInterval(timer)}
  },[session])
  async function refresh(before){
    olderLoaded.current=!!before
    const q=before?'?'+new URLSearchParams(before):''
    const r=await request(q)
    if(alive.current){setRows(prev=>before?[...new Map([...prev,...r.items].map(x=>[x.id,x])).values()]:r.items);setCursor(r.nextCursor)}
  }
  const eligible=customers.filter(c=>c.supabaseId&&!c.archived&&c.smsConsentStatus==='opted_in')
  async function submit(){
    if(lock.current)return
    lock.current=true;setBusy(true);setError('');setNotice('')
    try{
      if(!pending.current)pending.current={id:crypto.randomUUID(),name,body,
        customerIds:eligible.filter(c=>selected.has(c.id)).map(c=>c.supabaseId),
        scheduledAt:when?new Date(when).toISOString():new Date().toISOString()}
      const result=await request('',pending.current)
      if(alive.current){setNotice(`Saved on server: ${result.id}. Closing this window does not cancel the schedule.`);setUncertain(false);pending.current=null;setSelected(new Set())}
      await refresh()
    }catch(e){if(e.definite)pending.current=null;if(alive.current){setError(e.message);setUncertain(!!pending.current)}}
    finally{lock.current=false;if(alive.current)setBusy(false)}
  }
  async function cancel(id){
    if(lock.current)return
    lock.current=true;setBusy(true)
    try{await request(`/${id}/cancel`,{});await refresh();setNotice('Pending recipients cancelled. Messages already in transport cannot be recalled.')}
    catch(e){setError(e.message)}finally{lock.current=false;if(alive.current)setBusy(false)}
  }
  return <section className="crm-server-campaigns" style={tokens}>
    <h2>SMS campaigns</h2>
    <p>Schedules are saved on the server. Only customers with SMS opt-in are eligible. Consent is checked again before sending.</p>
    {!session&&<p className="crm-warning">Sign in using Messaging access above.</p>}
    {config&&!config.enabled&&<p className="crm-warning">Server campaigns are not enabled yet.</p>}
    {config?.testOnly&&<p className="crm-warning">Test mode: only the configured test number can receive a campaign.</p>}
    {config?.enabled&&!config.workerEnabled&&<p className="crm-warning">Campaign worker paused. Saved schedules will wait for server activation.</p>}
    {error&&<p role="alert" className="crm-warning">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <fieldset disabled={busy||uncertain}>
      {!!templates.length&&<label>Template<select defaultValue="" onChange={e=>{const t=templates.find(t=>t.id===e.target.value);if(t){setBody(withoutFooter(t.body));setName(t.name)}}}>
        <option value="">Choose a template</option>{templates.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
      <label>Campaign name<input value={name} maxLength={100} onChange={e=>setName(e.target.value)}/></label>
      <label>Message<textarea value={body} maxLength={1560} rows={4} onChange={e=>setBody(e.target.value)}/></label>
      <small>{body.length}/1560 · Reply STOP to unsubscribe is appended. Variables: {'{first_name}, {store_name}, {seller_name}'}.</small>
      <label>Schedule ({Intl.DateTimeFormat().resolvedOptions().timeZone})<input type="datetime-local" value={when} onChange={e=>setWhen(e.target.value)}/></label>
      <small>Leave blank to queue now. The server stores the exact time in UTC.</small>
      <input aria-label="Search campaign recipients" placeholder="Search opted-in customers" value={search} onChange={e=>setSearch(e.target.value)}/>
      <div className="crm-campaign-recipients">{eligible.filter(c=>`${c.firstName} ${c.lastName}`.toLowerCase().includes(search.toLowerCase())).map(c=><label key={c.id}>
        <input type="checkbox" checked={selected.has(c.id)} onChange={e=>setSelected(prev=>{const next=new Set(prev);e.target.checked?next.add(c.id):next.delete(c.id);return next})}/>{c.firstName} {c.lastName} · {c.phone}</label>)}</div>
    </fieldset>
    <button disabled={busy||!session||!config?.sendingEnabled||(!uncertain&&(!name.trim()||!body.trim()||!selected.size))} onClick={submit}>
      {busy?'Saving…':uncertain?'Check / retry the same campaign':when?'Confirm schedule':'Confirm queue now'}</button>
    {uncertain&&<p className="crm-warning">Keep this window open to retry the same request. Check server history before creating another campaign.</p>}
    <h3>Server history</h3><button onClick={()=>refresh().catch(e=>setError(e.message))}>Refresh history</button>
    {rows.map(c=><article key={c.id}><strong>{c.name}</strong> · {new Date(c.scheduled_at).toLocaleString()} · {c.status}
      <p>{c.recipients} recipients · {Object.entries(c.outcomes||{}).map(([state,n])=>`${state}: ${n}`).join(' · ')}</p>
      {c.status==='scheduled'&&<button disabled={busy} onClick={()=>cancel(c.id)}>Cancel pending recipients</button>}</article>)}
    {cursor&&<button onClick={()=>refresh(cursor).catch(e=>setError(e.message))}>Load older campaigns</button>}
    <details><summary>Legacy local history (not imported or scheduled on the server)</summary>{legacyHistory}</details>
  </section>
}
