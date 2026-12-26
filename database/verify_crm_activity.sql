-- READ ONLY. Run AFTER both new migrations, before enabling any new flag.
BEGIN READ ONLY;
SET LOCAL statement_timeout='15s';
SELECT c.relname AS table_name,c.relrowsecurity AS rls_enabled,
 NOT has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_blocked,
 NOT has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS authenticated_blocked,
 has_table_privilege('service_role',c.oid,'SELECT') AS backend_can_read,
 NOT has_table_privilege('service_role',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS rpc_only_writes
FROM pg_class c WHERE c.oid IN ('public.crm_receipt_routes'::regclass,'public.crm_conversation_reads'::regclass,
 'public.crm_campaigns'::regclass,'public.crm_campaign_recipients'::regclass) ORDER BY c.relname;
WITH signatures(signature) AS (VALUES
 ('public.crm_receipt_record_route(uuid,uuid,text,text)'),
 ('public.crm_conversation_mark_read(uuid,uuid,uuid,uuid[])'),
 ('public.crm_conversation_author(uuid,uuid)'),
 ('public.crm_conversation_activity(uuid,uuid,uuid,integer,timestamptz,uuid)'),
 ('public.crm_conversations_activity_page(uuid,uuid,integer,timestamptz,uuid)'),
 ('public.crm_campaign_create(uuid,uuid,uuid,text,text,uuid[],timestamptz,text,text,text)'),
 ('public.crm_campaign_cancel(uuid,uuid,uuid)'),
 ('public.crm_campaign_claim(uuid,text,text,text)'),
 ('public.crm_campaign_eligible(uuid,uuid)'),
 ('public.crm_campaign_page(uuid,uuid,timestamptz,uuid)'),
 ('public.crm_conversation_unified(uuid,uuid,uuid,integer,timestamptz,uuid)'))
SELECT signature,to_regprocedure(signature) IS NOT NULL AS installed,
 NOT has_function_privilege('anon',to_regprocedure(signature),'EXECUTE') AS anon_blocked,
 NOT has_function_privilege('authenticated',to_regprocedure(signature),'EXECUTE') AS authenticated_blocked,
 has_function_privilege('service_role',to_regprocedure(signature),'EXECUTE') AS backend_allowed FROM signatures;
SELECT (SELECT count(*) FROM public.crm_receipt_routes) AS receipt_routes,
 (SELECT count(*) FROM public.crm_conversation_reads) AS reads,
 (SELECT count(*) FROM public.crm_campaigns) AS campaigns,
 (SELECT count(*) FROM public.crm_campaign_recipients) AS recipients;
COMMIT;
