-- Run once after migration_sms_phase1.sql and migration_rls_fixes.sql.
-- No messages are sent or existing messages queued by this migration.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.customer_messages ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE public.customer_messages DROP CONSTRAINT customer_messages_customer_id_fkey;
ALTER TABLE public.customer_messages ADD CONSTRAINT customer_messages_customer_id_fkey
  FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;
ALTER TABLE public.customer_messages DROP CONSTRAINT customer_messages_status_check;
ALTER TABLE public.customer_messages ADD CONSTRAINT customer_messages_status_check
  CHECK (status IN ('queued','processing','accepted','sending','sent','delivered','undelivered',
                   'failed','uncertain','cancelled','received','dry_run'));
ALTER TABLE public.customer_messages
  ADD COLUMN origin text NOT NULL DEFAULT 'legacy' CHECK (origin IN ('legacy','chat')),
  ADD COLUMN provider_account_sid text,
  ADD COLUMN from_phone text,
  ADD COLUMN to_phone text,
  ADD COLUMN idempotency_key uuid,
  ADD COLUMN requested_by_auth_id uuid,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN media jsonb NOT NULL DEFAULT '[]';
-- Legacy rows may contain duplicate SIDs: leave them untouched.
CREATE UNIQUE INDEX customer_messages_chat_sid ON public.customer_messages(provider_account_sid,twilio_message_sid)
  WHERE origin='chat' AND twilio_message_sid IS NOT NULL;
CREATE UNIQUE INDEX customer_messages_chat_request ON public.customer_messages(organization_id,idempotency_key)
  WHERE origin='chat' AND idempotency_key IS NOT NULL;
CREATE INDEX customer_messages_chat_pending ON public.customer_messages(organization_id,created_at,id)
  WHERE origin='chat' AND direction='outbound' AND status='queued' AND attempts=0;
CREATE INDEX customer_messages_customer_history ON public.customer_messages(organization_id,customer_id,created_at DESC,id DESC);
DROP POLICY IF EXISTS org_members_insert_messages ON public.customer_messages;
DROP POLICY IF EXISTS org_isolation_insert ON public.customer_messages;
REVOKE INSERT, UPDATE, DELETE ON public.customer_messages FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.customer_messages TO service_role;

-- Number-level suppression survives missing/archived/deleted customer records.
CREATE TABLE public.crm_sms_contacts (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  account_sid text NOT NULL, local_phone text NOT NULL, remote_phone text NOT NULL,
  consent text NOT NULL DEFAULT 'unknown' CHECK (consent IN ('unknown','opted_in','opted_out')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,account_sid,local_phone,remote_phone)
);
-- Durable, deduplicated inbound/status events. Payload contains selected fields only.
CREATE TABLE public.crm_sms_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES public.organizations(id),
  account_sid text NOT NULL, message_sid text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('inbound','status')),
  event_status text NOT NULL, payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(account_sid,message_sid,event_type,event_status)
);
ALTER TABLE public.crm_sms_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_sms_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_sms_contacts, public.crm_sms_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.crm_sms_contacts, public.crm_sms_events TO service_role;

CREATE FUNCTION public.crm_chat_phone(p_phone text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT CASE WHEN p_phone ~ '^[+0-9 ().-]{10,30}$' THEN
    CASE WHEN regexp_replace(p_phone,'[^0-9]','','g') ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'
      THEN '+1'||regexp_replace(p_phone,'[^0-9]','','g')
    WHEN regexp_replace(p_phone,'[^0-9]','','g') ~ '^1[2-9][0-9]{2}[2-9][0-9]{6}$'
      THEN '+'||regexp_replace(p_phone,'[^0-9]','','g') END END;
$$;
CREATE FUNCTION public.crm_chat_actor(p_org uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT EXISTS(SELECT 1 FROM auth.users WHERE id=p_actor AND raw_app_meta_data->>'org_id'=p_org::text
    AND (raw_app_meta_data->>'backend_role' IN ('admin','crm_agent') OR raw_app_meta_data->'crm_messaging'='true'::jsonb));
$$;
CREATE FUNCTION public.crm_chat_status_rank(p_status text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE p_status WHEN 'accepted' THEN 1 WHEN 'queued' THEN 2
  WHEN 'sending' THEN 3 WHEN 'sent' THEN 4 WHEN 'failed' THEN 5 WHEN 'undelivered' THEN 5
  WHEN 'delivered' THEN 6 ELSE 0 END $$;

CREATE FUNCTION public.crm_chat_inbound(p_org uuid,p_account text,p_sid text,p_from text,p_to text,
  p_body text,p_optout text,p_media jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v_id uuid; v_customer uuid; v_count integer; v_consent text;
BEGIN
  IF p_account !~ '^AC[0-9a-fA-F]{32}$' OR p_sid !~ '^(SM|MM)[0-9a-fA-F]{32}$'
    OR p_from IS DISTINCT FROM crm_chat_phone(p_from) OR p_to IS DISTINCT FROM crm_chat_phone(p_to)
    OR p_from IS NULL OR p_to IS NULL OR p_account IS NULL OR p_sid IS NULL
    OR p_body IS NULL OR length(p_body)>5000 OR jsonb_typeof(p_media) IS DISTINCT FROM 'array'
    OR p_optout IS NULL OR p_optout NOT IN ('','STOP','START','HELP') THEN
    RAISE EXCEPTION 'Invalid inbound envelope';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text||':'||p_from,0));
  INSERT INTO crm_sms_events(organization_id,account_sid,message_sid,event_type,event_status,payload)
    VALUES(p_org,p_account,p_sid,'inbound','received',jsonb_build_object('from',p_from,'to',p_to,'body',p_body,'optout',p_optout,'media',p_media))
    ON CONFLICT DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN jsonb_build_object('duplicate',true); END IF;
  SELECT count(*), (array_agg(id))[1] INTO v_count,v_customer FROM customers
    WHERE organization_id=p_org AND NOT archived AND crm_chat_phone(phone)=p_from;
  IF v_count<>1 THEN v_customer:=NULL; END IF;
  INSERT INTO customer_messages(organization_id,customer_id,direction,channel,body,status,origin,
    provider_account_sid,twilio_message_sid,from_phone,to_phone,media)
    VALUES(p_org,v_customer,'inbound','sms',p_body,'received','chat',p_account,p_sid,p_from,p_to,p_media)
    RETURNING id INTO v_id;
  INSERT INTO crm_sms_contacts(organization_id,account_sid,local_phone,remote_phone)
    VALUES(p_org,p_account,p_to,p_from) ON CONFLICT DO NOTHING;
  v_consent:=CASE p_optout WHEN 'STOP' THEN 'opted_out' WHEN 'START' THEN 'opted_in' END;
  IF v_consent IS NOT NULL THEN
    UPDATE crm_sms_contacts SET consent=v_consent,updated_at=now()
      WHERE organization_id=p_org AND account_sid=p_account AND local_phone=p_to AND remote_phone=p_from;
    UPDATE customers SET sms_consent_status=v_consent,sms_consent_source='reply',
      sms_opted_out_at=CASE WHEN v_consent='opted_out' THEN now() ELSE NULL END
      WHERE organization_id=p_org AND crm_chat_phone(phone)=p_from;
  END IF;
  RETURN jsonb_build_object('id',v_id,'duplicate',false);
END $$;

CREATE FUNCTION public.crm_chat_enqueue(p_org uuid,p_actor uuid,p_customer uuid,p_key uuid,p_body text,
  p_account text,p_from text,p_test_number text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v_customer public.customers%ROWTYPE; v_row public.customer_messages%ROWTYPE; v_phone text;
BEGIN
  IF NOT crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_key IS NULL OR p_body IS NULL OR length(trim(p_body))=0 OR length(p_body)>1600
    OR p_account IS NULL OR p_account !~ '^AC[0-9a-fA-F]{32}$' OR p_from IS NULL
    OR p_from IS DISTINCT FROM crm_chat_phone(p_from) THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  -- Same key is serialized even if a client changes customer/body on retry.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text||':'||p_key::text,0));
  SELECT * INTO v_row FROM customer_messages WHERE organization_id=p_org AND idempotency_key=p_key AND origin='chat';
  IF FOUND THEN
    IF v_row.customer_id IS DISTINCT FROM p_customer OR v_row.body<>p_body OR v_row.requested_by_auth_id<>p_actor THEN
      RETURN jsonb_build_object('error','idempotency_conflict');
    END IF;
    RETURN jsonb_build_object('id',v_row.id,'status',v_row.status,'duplicate',true);
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id=p_customer AND organization_id=p_org FOR SHARE;
  IF NOT FOUND OR v_customer.archived THEN RETURN jsonb_build_object('error','customer_unavailable'); END IF;
  v_phone:=crm_chat_phone(v_customer.phone);
  IF v_phone IS NULL THEN RETURN jsonb_build_object('error','invalid_phone'); END IF;
  IF p_test_number IS NOT NULL AND v_phone<>p_test_number THEN RETURN jsonb_build_object('error','test_number_only'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text||':'||v_phone,0));
  IF EXISTS(SELECT 1 FROM crm_sms_contacts WHERE organization_id=p_org AND remote_phone=v_phone AND consent='opted_out')
    OR EXISTS(SELECT 1 FROM customers WHERE organization_id=p_org AND crm_chat_phone(phone)=v_phone AND sms_consent_status='opted_out')
    THEN RETURN jsonb_build_object('error','opted_out'); END IF;
  IF (SELECT count(*) FROM customer_messages WHERE organization_id=p_org AND origin='chat'
      AND direction='outbound' AND to_phone=v_phone AND created_at>now()-interval '24 hours')>=20 THEN
    RETURN jsonb_build_object('error','rate_limit');
  END IF;
  INSERT INTO customer_messages(organization_id,customer_id,direction,channel,body,status,origin,
    provider_account_sid,from_phone,to_phone,idempotency_key,requested_by_auth_id)
    VALUES(p_org,p_customer,'outbound','sms',p_body,'queued','chat',p_account,p_from,v_phone,p_key,p_actor)
    RETURNING * INTO v_row;
  RETURN jsonb_build_object('id',v_row.id,'status',v_row.status,'duplicate',false);
END $$;

CREATE FUNCTION public.crm_chat_claim(p_org uuid,p_account text,p_from text,p_test_number text)
RETURNS SETOF public.customer_messages
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  WITH candidate AS (SELECT id FROM customer_messages WHERE organization_id=p_org AND origin='chat'
    AND direction='outbound' AND status='queued' AND attempts=0 AND twilio_message_sid IS NULL
    AND provider_account_sid=p_account AND from_phone=p_from AND (p_test_number IS NULL OR to_phone=p_test_number)
    ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
  UPDATE customer_messages m SET status='processing',attempts=1 FROM candidate c WHERE m.id=c.id RETURNING m.*;
$$;

CREATE FUNCTION public.crm_chat_eligible(p_org uuid,p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT EXISTS(SELECT 1 FROM customer_messages m JOIN customers c ON c.id=m.customer_id AND c.organization_id=m.organization_id
    WHERE m.id=p_id AND m.organization_id=p_org AND m.origin='chat' AND m.status='processing' AND m.attempts=1
      AND NOT c.archived AND crm_chat_phone(c.phone)=m.to_phone AND crm_chat_actor(p_org,m.requested_by_auth_id)
      AND NOT EXISTS(SELECT 1 FROM customers x WHERE x.organization_id=p_org AND crm_chat_phone(x.phone)=m.to_phone AND x.sms_consent_status='opted_out')
      AND NOT EXISTS(SELECT 1 FROM crm_sms_contacts s WHERE s.organization_id=p_org AND s.remote_phone=m.to_phone AND s.consent='opted_out'));
$$;

-- Status events may arrive before the send response. Correlate with our UUID
-- (in the signed callback URL), validate envelope, and bind SID only once.
CREATE FUNCTION public.crm_chat_status(p_org uuid,p_id uuid,p_account text,p_sid text,p_status text,
  p_from text,p_to text,p_error text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v_row public.customer_messages%ROWTYPE;
BEGIN
  IF p_sid IS NULL OR p_sid !~ '^SM[0-9a-fA-F]{32}$' OR crm_chat_status_rank(p_status)=0 THEN
    RETURN jsonb_build_object('error','invalid_event'); END IF;
  SELECT * INTO v_row FROM customer_messages WHERE id=p_id AND organization_id=p_org AND origin='chat'
    AND direction='outbound' AND provider_account_sid=p_account AND from_phone=p_from AND to_phone=p_to FOR UPDATE;
  IF NOT FOUND OR v_row.attempts<>1 OR (v_row.twilio_message_sid IS NOT NULL AND v_row.twilio_message_sid<>p_sid)
    OR v_row.status='cancelled' THEN RETURN jsonb_build_object('error','message_mismatch'); END IF;
  INSERT INTO crm_sms_events(organization_id,account_sid,message_sid,event_type,event_status,payload)
    VALUES(p_org,p_account,p_sid,'status',p_status,jsonb_build_object('messageId',p_id,'errorCode',p_error)) ON CONFLICT DO NOTHING;
  UPDATE customer_messages SET twilio_message_sid=p_sid,
    status=CASE WHEN crm_chat_status_rank(p_status)>crm_chat_status_rank(v_row.status) THEN p_status ELSE v_row.status END,
    error_message=CASE WHEN crm_chat_status_rank(p_status)>crm_chat_status_rank(v_row.status) THEN p_error ELSE v_row.error_message END
    WHERE id=p_id;
  RETURN jsonb_build_object('id',p_id);
END $$;

-- Only backend service role may invoke these functions, including internal helpers.
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'crm_chat_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',r.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',r.signature);
    EXECUTE format('ALTER FUNCTION %s SET statement_timeout TO %L',r.signature,'8s');
  END LOOP;
END $$;
COMMIT;
