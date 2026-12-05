import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
let source=await readFile(new URL('../src/services/crmConversations.js',import.meta.url),'utf8')
source=source.replace("import { backendFetch } from './backendApi'",'const backendFetch=(...args)=>globalThis.conversationFetch(...args)')
source=source.replace("import { getCRMAdminToken } from './crmAdminSession'",'const getCRMAdminToken=()=>globalThis.conversationToken')
const service=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))
const id='11111111-1111-4111-8111-111111111111'
test('backend pages preserve event cursor microseconds and source message IDs',async()=>{
 globalThis.conversationToken='test'
 let path
 globalThis.conversationFetch=async p=>{path=p;return {ok:true,json:async()=>({items:[{id:'event',message:{id:'source',created_at:'2026-12-04T01:02:03.123456+00:00'}}],nextCursor:null})}}
 const result=await service.fetchConversationHistory(id,{beforeId:id,beforeAt:'2026-12-04T01:02:03.123456+00:00'})
 assert.equal(result.items[0].id,'source');assert.equal(result.items[0].eventId,'event')
 assert.equal(new URL('https://fixture.invalid'+path).searchParams.get('beforeAt'),'2026-12-04T01:02:03.123456+00:00')
 assert.equal(result.nextCursor,null)
})
test('unauthenticated, expired and unavailable backend never silently fall back to direct database',async()=>{
 globalThis.conversationToken=null;globalThis.conversationFetch=()=>{throw Error('Must not call')}
 await assert.rejects(service.fetchConversations(),/Sign in/)
 for(const status of [401,403,503]) {
  globalThis.conversationToken='test';globalThis.conversationFetch=async()=>({ok:false,status})
  await assert.rejects(service.fetchConversations(),status===503?/unavailable/:/Sign in again/)
 }
 globalThis.conversationFetch=async()=>{globalThis.conversationToken='another';return {ok:true,json:async()=>({items:[],nextCursor:null})}}
 await assert.rejects(service.fetchConversations(),/session changed/)
})
test('unknown numbers are not linked by phone and changed recipient is not eligible for reply',()=>{
 const customers=[{id:'a',supabaseId:'customer',phone:'7025551234'}]
 const conv={id,remote_phone:'+17025551234',latest_message:{customer_id:null}}
 assert.equal(service.conversationCustomer(conv,customers).supabaseId,undefined)
 conv.latest_message.customer_id='customer';assert.equal(service.conversationCustomer(conv,customers),customers[0])
 assert.equal(service.sameSMSPhone('(702) 555-1234','+17025551234'),true)
 assert.equal(service.sameSMSPhone('7025551234 ext 1','+17025551234'),false)
 assert.equal(service.sameSMSPhone('7025551234','+17025559999'),false)
})
