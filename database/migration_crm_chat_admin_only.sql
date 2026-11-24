-- Apply AFTER migration_crm_chat_stage1.sql. Does not grant any account access.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION public.crm_chat_actor(p_org uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT EXISTS(SELECT 1 FROM auth.users WHERE id=p_actor
    AND raw_app_meta_data->>'org_id'=p_org::text
    AND raw_app_meta_data->>'backend_role'='admin'
    AND raw_app_meta_data->'crm_admin'='true'::jsonb);
$$;
REVOKE ALL ON FUNCTION public.crm_chat_actor(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_chat_actor(uuid,uuid) TO service_role;
COMMIT;
