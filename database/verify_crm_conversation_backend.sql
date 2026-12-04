-- READ ONLY after migration_crm_conversation_backend.sql. Never calls a write RPC.
BEGIN READ ONLY;
SET LOCAL statement_timeout='20s';
WITH functions(signature) AS (VALUES
 ('public.crm_conversations_associate(uuid,uuid,integer)'),
 ('public.crm_conversations_page(uuid,uuid,integer,timestamptz,uuid)'),
 ('public.crm_conversation_history(uuid,uuid,uuid,integer,timestamptz,uuid)')
)
SELECT signature,to_regprocedure(signature) IS NOT NULL AS installed,
  NOT has_function_privilege('anon',to_regprocedure(signature),'EXECUTE') AS anon_blocked,
  NOT has_function_privilege('authenticated',to_regprocedure(signature),'EXECUTE') AS authenticated_blocked,
  has_function_privilege('service_role',to_regprocedure(signature),'EXECUTE') AS backend_allowed
FROM functions;
SELECT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.crm_conversations_page')
  AND indisvalid AND indisready) AS pagination_index_ready;
COMMIT;
