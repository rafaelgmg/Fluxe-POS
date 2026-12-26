-- AFTER migration_crm_conversation_activity.sql. No legacy campaign imports or sends.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.crm_campaigns (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  -- Preserve attribution if the Auth account is later removed; actor is validated by RPC.
  actor_id uuid NOT NULL,
  provider_account_sid text NOT NULL CHECK(provider_account_sid ~ '^AC[0-9a-fA-F]{32}$'),
  local_phone text NOT NULL CHECK(local_phone ~ '^\+[1-9][0-9]{7,14}$'),
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 1600),
  recipients uuid[] NOT NULL CHECK(cardinality(recipients) BETWEEN 1 AND 500),
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','dispatched','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(organization_id,id)
);
CREATE INDEX crm_campaigns_due ON public.crm_campaigns(organization_id,scheduled_at,id) WHERE status='scheduled';
CREATE TABLE public.crm_campaign_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  phone text NOT NULL CHECK(phone ~ '^\+[1-9][0-9]{7,14}$'),
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 1600),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','dispatched','skipped')),
  reason text,
  message_id uuid UNIQUE REFERENCES public.customer_messages(id) ON DELETE RESTRICT,
  FOREIGN KEY(organization_id,campaign_id) REFERENCES public.crm_campaigns(organization_id,id),
  UNIQUE(campaign_id,customer_id),UNIQUE(campaign_id,phone)
);
CREATE INDEX crm_campaign_recipients_pending ON public.crm_campaign_recipients(campaign_id,id) WHERE status='pending';
ALTER TABLE public.crm_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_campaign_recipients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_campaigns,public.crm_campaign_recipients FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.crm_campaigns,public.crm_campaign_recipients TO service_role;

CREATE FUNCTION public.crm_campaign_create(p_org uuid,p_actor uuid,p_id uuid,p_name text,p_body text,
  p_customers uuid[],p_when timestamptz,p_test text,p_account text,p_from text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE old public.crm_campaigns%ROWTYPE; ids uuid[]; n integer;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_id IS NULL OR p_name IS NULL OR length(trim(p_name)) NOT BETWEEN 1 AND 100
    OR p_body IS NULL OR length(trim(p_body)) NOT BETWEEN 1 AND 1560 OR p_customers IS NULL
    OR cardinality(p_customers) NOT BETWEEN 1 AND 500 OR p_when IS NULL OR p_account IS NULL OR p_account !~ '^AC[0-9a-fA-F]{32}$'
    OR p_from IS NULL OR p_from IS DISTINCT FROM public.crm_chat_phone(p_from) THEN
    RETURN jsonb_build_object('error','invalid_request'); END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO ids FROM unnest(p_customers) x;
  PERFORM pg_advisory_xact_lock(hashtextextended('campaign:'||p_id::text,0));
  SELECT * INTO old FROM public.crm_campaigns WHERE id=p_id;
  IF FOUND THEN
    IF old.organization_id<>p_org OR old.actor_id<>p_actor OR old.name<>trim(p_name)
      OR old.body<>trim(p_body)||E'\nReply STOP to unsubscribe.' OR old.recipients<>ids OR old.scheduled_at<>p_when
      OR old.provider_account_sid<>p_account OR old.local_phone<>p_from
      THEN RETURN jsonb_build_object('error','idempotency_conflict'); END IF;
    RETURN jsonb_build_object('id',old.id,'status',old.status,'duplicate',true);
  END IF;
  IF p_when<now()-interval '5 minutes' OR p_when>now()+interval '366 days' THEN
    RETURN jsonb_build_object('error','invalid_schedule'); END IF;
  -- Keep the reviewed recipients stable until their snapshots have been stored.
  PERFORM id FROM public.customers WHERE id=ANY(ids) AND organization_id=p_org ORDER BY id FOR SHARE;
  SELECT count(*) INTO n FROM public.customers WHERE id=ANY(ids) AND organization_id=p_org
    AND NOT archived AND sms_consent_status='opted_in' AND crm_chat_phone(phone) IS NOT NULL
    AND (p_test IS NULL OR crm_chat_phone(phone)=p_test);
  IF n<>cardinality(ids) THEN RETURN jsonb_build_object('error','recipient_not_eligible'); END IF;
  IF (SELECT count(DISTINCT crm_chat_phone(phone)) FROM public.customers WHERE id=ANY(ids))<>n THEN
    RETURN jsonb_build_object('error','duplicate_phone'); END IF;
  IF EXISTS(SELECT 1 FROM public.customers WHERE id=ANY(ids) AND organization_id=p_org AND
    length(replace(replace(replace(trim(p_body),'{first_name}',coalesce(nullif(first_name,''),'there')),
      '{store_name}',(SELECT name FROM public.organizations WHERE id=p_org)),'{seller_name}','our team')
      ||E'\nReply STOP to unsubscribe.')>1600) THEN
    RETURN jsonb_build_object('error','expanded_message_too_long'); END IF;
  INSERT INTO public.crm_campaigns(id,organization_id,actor_id,provider_account_sid,local_phone,name,body,recipients,scheduled_at)
    VALUES(p_id,p_org,p_actor,p_account,p_from,trim(p_name),trim(p_body)||E'\nReply STOP to unsubscribe.',ids,p_when);
  INSERT INTO public.crm_campaign_recipients(organization_id,campaign_id,customer_id,phone,body)
    SELECT p_org,p_id,id,crm_chat_phone(phone),replace(replace(replace(trim(p_body),'{first_name}',
      coalesce(nullif(first_name,''),'there')),'{store_name}',
      (SELECT name FROM public.organizations WHERE id=p_org)),'{seller_name}','our team')||E'\nReply STOP to unsubscribe.'
    FROM public.customers WHERE id=ANY(ids) AND organization_id=p_org;
  RETURN jsonb_build_object('id',p_id,'status','scheduled','duplicate',false);
END;
$$;

CREATE FUNCTION public.crm_campaign_cancel(p_org uuid,p_actor uuid,p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  UPDATE public.crm_campaigns SET status='cancelled' WHERE id=p_id AND organization_id=p_org;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  UPDATE public.crm_campaign_recipients SET status='skipped',reason='campaign_cancelled'
    WHERE campaign_id=p_id AND organization_id=p_org AND status='pending';
  RETURN jsonb_build_object('cancelled',true);
END;
$$;

-- Enqueue + claim in one transaction: the chat worker never sees a queued campaign.
CREATE FUNCTION public.crm_campaign_claim(p_org uuid,p_account text,p_from text,p_test text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c public.crm_campaigns%ROWTYPE; r public.crm_campaign_recipients%ROWTYPE;
  answer jsonb; m public.customer_messages%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.crm_campaigns WHERE organization_id=p_org AND status='scheduled' AND scheduled_at<=now()
    AND provider_account_sid=p_account AND local_phone=p_from
    ORDER BY scheduled_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  SELECT * INTO r FROM public.crm_campaign_recipients WHERE campaign_id=c.id AND status='pending'
    ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN
    UPDATE public.crm_campaigns SET status='dispatched' WHERE id=c.id;
    RETURN '{}'::jsonb;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.customers WHERE id=r.customer_id AND organization_id=p_org
    AND NOT archived AND sms_consent_status='opted_in' AND crm_chat_phone(phone)=r.phone) THEN
    UPDATE public.crm_campaign_recipients SET status='skipped',reason='consent_or_customer_changed' WHERE id=r.id;
    RETURN '{}'::jsonb;
  END IF;
  answer:=public.crm_chat_enqueue(p_org,c.actor_id,r.customer_id,r.id,r.body,p_account,p_from,p_test);
  IF answer ? 'error' THEN
    UPDATE public.crm_campaign_recipients SET status='skipped',reason=answer->>'error' WHERE id=r.id;
    RETURN '{}'::jsonb;
  END IF;
  UPDATE public.customer_messages SET status='processing',attempts=1 WHERE id=(answer->>'id')::uuid
    AND organization_id=p_org AND status='queued' AND attempts=0 RETURNING * INTO m;
  IF NOT FOUND THEN RAISE EXCEPTION 'Campaign claim conflict'; END IF;
  UPDATE public.crm_campaign_recipients SET status='dispatched',message_id=m.id WHERE id=r.id;
  RETURN to_jsonb(m);
END;
$$;

CREATE FUNCTION public.crm_campaign_eligible(p_org uuid,p_message uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT public.crm_chat_eligible(p_org,p_message) AND EXISTS(
    SELECT 1 FROM public.crm_campaign_recipients r JOIN public.crm_campaigns c ON c.id=r.campaign_id
      JOIN public.customers u ON u.id=r.customer_id AND u.organization_id=r.organization_id
    WHERE r.organization_id=p_org AND r.message_id=p_message AND c.status<>'cancelled'
      AND u.sms_consent_status='opted_in' AND public.crm_chat_phone(u.phone)=r.phone);
$$;

CREATE FUNCTION public.crm_campaign_page(p_org uuid,p_actor uuid,p_before timestamptz DEFAULT NULL,p_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF (p_before IS NULL)<>(p_id IS NULL) THEN RETURN jsonb_build_object('error','invalid_cursor'); END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.id DESC),'[]') INTO result FROM (
    SELECT c.id,c.name,c.status,c.scheduled_at,c.created_at,cardinality(c.recipients) AS recipients,
      (SELECT coalesce(jsonb_object_agg(s.state,s.n),'{}') FROM (
        SELECT coalesce(m.status,r.status) AS state,count(*) AS n FROM public.crm_campaign_recipients r
        LEFT JOIN public.customer_messages m ON m.id=r.message_id AND m.organization_id=p_org
        WHERE r.campaign_id=c.id GROUP BY coalesce(m.status,r.status)) s) AS outcomes
    FROM public.crm_campaigns c WHERE organization_id=p_org
      AND (p_before IS NULL OR (created_at,id)<(p_before,p_id)) ORDER BY created_at DESC,id DESC LIMIT 51
  ) q;
  RETURN jsonb_build_object('items',result);
END;
$$;

CREATE FUNCTION public.crm_conversation_unified(p_org uuid,p_actor uuid,p_conversation uuid,
  p_limit integer DEFAULT 51,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE base jsonb; result jsonb;
BEGIN
  base:=public.crm_conversation_activity(p_org,p_actor,p_conversation,p_limit,p_before_at,p_before_id);
  IF base ? 'error' THEN RETURN base; END IF;
  SELECT coalesce(jsonb_agg(CASE WHEN r.id IS NULL THEN e ELSE jsonb_set(e,'{message}',e->'message'||
    jsonb_build_object('origin','campaign','campaign_name',c.name)) END ORDER BY pos),'[]') INTO result
    FROM jsonb_array_elements(base->'items') WITH ORDINALITY AS a(e,pos)
    LEFT JOIN public.crm_campaign_recipients r ON r.message_id=(e->'message'->>'id')::uuid AND r.organization_id=p_org
    LEFT JOIN public.crm_campaigns c ON c.id=r.campaign_id AND c.organization_id=p_org;
  RETURN jsonb_build_object('items',result);
END;
$$;
REVOKE ALL ON FUNCTION public.crm_campaign_create(uuid,uuid,uuid,text,text,uuid[],timestamptz,text,text,text),
 public.crm_campaign_cancel(uuid,uuid,uuid),public.crm_campaign_claim(uuid,text,text,text),
 public.crm_campaign_eligible(uuid,uuid),public.crm_campaign_page(uuid,uuid,timestamptz,uuid),
 public.crm_conversation_unified(uuid,uuid,uuid,integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_campaign_create(uuid,uuid,uuid,text,text,uuid[],timestamptz,text,text,text),
 public.crm_campaign_cancel(uuid,uuid,uuid),public.crm_campaign_claim(uuid,text,text,text),
 public.crm_campaign_eligible(uuid,uuid),public.crm_campaign_page(uuid,uuid,timestamptz,uuid),
 public.crm_conversation_unified(uuid,uuid,uuid,integer,timestamptz,uuid) TO service_role;
COMMIT;
