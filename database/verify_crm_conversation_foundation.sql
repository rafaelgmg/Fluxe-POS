-- Read-only. Expected: two rows, all boolean checks true.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '20s';
SELECT c.relname AS table_name,c.relrowsecurity AS rls_enabled,
  NOT has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_blocked,
  NOT has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS authenticated_blocked,
  has_table_privilege('service_role',c.oid,'SELECT') AND has_table_privilege('service_role',c.oid,'INSERT') AS backend_can_read_append,
  NOT has_table_privilege('service_role',c.oid,'UPDATE,DELETE,TRUNCATE') AS backend_cannot_rewrite
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN ('crm_conversations','crm_conversation_events')
ORDER BY c.relname;
SELECT (SELECT count(*) FROM public.crm_conversations) AS conversations,
  (SELECT count(*) FROM public.crm_conversation_events) AS events;
-- Both counts must be zero immediately after this foundation migration.
-- Also rerun verify_crm_unification_preflight.sql and compare source records.
COMMIT;
