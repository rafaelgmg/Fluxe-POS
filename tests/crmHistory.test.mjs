import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
let source=await readFile(new URL('../src/services/supabaseCRM.js',import.meta.url),'utf8')
source=source.replace("import { getAccessToken } from './supabaseSession'","const getAccessToken=()=> 'fixture-token'")
source=source.replace("import { getClientConfig } from './clientConfig'","const getClientConfig=()=>({supabaseUrl:'https://fixture.invalid',supabaseAnonKey:'public'})")
const service=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))
test('message pagination uses customer scope and timestamp/ID cursor; activity requires organization',async()=>{
 const original=globalThis.fetch, calls=[]
 globalThis.fetch=async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>[]}}
 const id='11111111-1111-4111-8111-111111111111'
 try{
   await service.fetchMessageHistory(id,{before:{id,createdAt:'2026-11-24T20:28:41.032390+00:00'}})
   const url=new URL(calls[0].url)
   assert.equal(url.searchParams.get('customer_id'),'eq.'+id)
   assert.equal(url.searchParams.get('limit'),'50')
   assert.equal(url.searchParams.get('order'),'created_at.desc,id.desc')
   assert.ok(url.searchParams.get('or').includes('032390+00:00'))
   assert.ok(url.searchParams.get('or').includes('id.lt.'+id))
   assert.equal(calls[0].options.headers.Authorization,'Bearer fixture-token')
   await assert.rejects(service.fetchMessageHistory(id,{before:{id:'invalid',createdAt:'bad'}}))
   await assert.rejects(service.fetchMessageActivity('invalid'))
   await service.fetchMessageActivity(id)
   assert.equal(new URL(calls.at(-1).url).searchParams.get('organization_id'),'eq.'+id)
   assert.equal(new URL(calls.at(-1).url).searchParams.get('limit'),'100')
 }finally{globalThis.fetch=original}
})
