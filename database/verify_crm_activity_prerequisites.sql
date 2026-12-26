-- READ ONLY. Run BEFORE the two new migrations. Does not call dispatch RPCs.
BEGIN READ ONLY;
SET LOCAL statement_timeout='15s';
SELECT name,to_regclass('public.'||name) IS NOT NULL AS installed FROM unnest(ARRAY[
 'customers','customer_messages','receipt_queue','crm_conversations','crm_conversation_events','users','organizations']) name;
SELECT signature,to_regprocedure(signature) IS NOT NULL AS installed FROM unnest(ARRAY[
 'public.crm_chat_actor(uuid,uuid)',
 'public.crm_chat_enqueue(uuid,uuid,uuid,uuid,text,text,text,text)',
 'public.crm_chat_eligible(uuid,uuid)',
 'public.crm_chat_status(uuid,uuid,text,text,text,text,text,text)',
 'public.crm_conversations_associate(uuid,uuid,integer)',
 'public.crm_conversations_page(uuid,uuid,integer,timestamptz,uuid)']) signature;
-- Must be NULL before the first application; do not rerun migrations if present.
SELECT name,to_regclass('public.'||name) AS existing_relation FROM unnest(ARRAY[
 'crm_receipt_routes','crm_conversation_reads','crm_campaigns','crm_campaign_recipients']) name;
SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns
WHERE table_schema='public' AND (
 (table_name='receipt_queue' AND column_name IN ('id','organization_id','status','attempts','provider_message_id','channel','purpose','recipient','requested_at','requested_by_auth_user_id','message_body')) OR
 (table_name='users' AND column_name IN ('id','organization_id','auth_user_id','first_name','last_name')) OR
 (table_name='customers' AND column_name IN ('id','organization_id','phone','first_name','archived','sms_consent_status')) OR
 (table_name='organizations' AND column_name IN ('id','name'))) ORDER BY table_name,column_name;
SELECT status,count(*) AS receipts FROM public.receipt_queue GROUP BY status;
SELECT count(*) AS conversations FROM public.crm_conversations;
SELECT count(*) AS events FROM public.crm_conversation_events;
COMMIT;
