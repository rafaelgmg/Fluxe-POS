-- Apply after migration_crm_conversation_backend.sql. No sends or historical routing guesses.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.crm_receipt_routes (
  receipt_id uuid PRIMARY KEY REFERENCES public.receipt_queue(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  provider_account_sid text NOT NULL CHECK(provider_account_sid ~ '^AC[0-9a-fA-F]{32}$'),
  local_phone text NOT NULL CHECK(local_phone ~ '^\+[1-9][0-9]{7,14}$'),
  remote_phone text NOT NULL CHECK(remote_phone ~ '^\+[1-9][0-9]{7,14}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.crm_conversation_reads (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES public.crm_conversation_events(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,actor_id,event_id)
);
ALTER TABLE public.crm_receipt_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_conversation_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_receipt_routes,public.crm_conversation_reads FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.crm_receipt_routes,public.crm_conversation_reads TO service_role;

CREATE OR REPLACE FUNCTION public.crm_conversation_validate_reference() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c public.crm_conversations%ROWTYPE; m public.customer_messages%ROWTYPE;
  r public.receipt_queue%ROWTYPE; route public.crm_receipt_routes%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Conversation associations are immutable'; END IF;
  IF TG_TABLE_NAME='crm_conversations' THEN RETURN NEW; END IF;
  SELECT * INTO STRICT c FROM public.crm_conversations WHERE id=NEW.conversation_id AND organization_id=NEW.organization_id;
  IF NEW.receipt_id IS NOT NULL THEN
    SELECT * INTO STRICT r FROM public.receipt_queue WHERE id=NEW.receipt_id FOR SHARE;
    SELECT * INTO STRICT route FROM public.crm_receipt_routes WHERE receipt_id=r.id;
    IF r.organization_id IS DISTINCT FROM c.organization_id OR route.organization_id IS DISTINCT FROM c.organization_id
      OR r.channel<>'sms' OR r.purpose<>'receipt' OR c.channel<>'sms'
      OR route.provider_account_sid IS DISTINCT FROM c.provider_account_sid
      OR route.local_phone IS DISTINCT FROM c.local_phone OR route.remote_phone IS DISTINCT FROM c.remote_phone
      OR r.recipient IS DISTINCT FROM c.remote_phone OR NEW.occurred_at IS DISTINCT FROM r.requested_at THEN
      RAISE EXCEPTION 'Receipt routing mismatch';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO STRICT m FROM public.customer_messages WHERE id=NEW.message_id FOR SHARE;
  IF m.organization_id IS DISTINCT FROM c.organization_id OR m.origin IS DISTINCT FROM 'chat'
    OR m.channel IS DISTINCT FROM c.channel OR m.provider_account_sid IS DISTINCT FROM c.provider_account_sid
    OR m.direction NOT IN ('inbound','outbound')
    OR (CASE WHEN m.direction='inbound' THEN m.to_phone ELSE m.from_phone END) IS DISTINCT FROM c.local_phone
    OR (CASE WHEN m.direction='inbound' THEN m.from_phone ELSE m.to_phone END) IS DISTINCT FROM c.remote_phone
    OR NEW.occurred_at IS DISTINCT FROM m.created_at THEN RAISE EXCEPTION 'Conversation source mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- Called after claim/revalidation, BEFORE the provider call. Failure prevents sending.
CREATE FUNCTION public.crm_receipt_record_route(p_org uuid,p_receipt uuid,p_account text,p_from text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE r public.receipt_queue%ROWTYPE; route public.crm_receipt_routes%ROWTYPE; cid uuid;
BEGIN
  SELECT * INTO STRICT r FROM public.receipt_queue WHERE id=p_receipt AND organization_id=p_org FOR UPDATE;
  IF r.status<>'processing' OR r.attempts<>1 OR r.provider_message_id IS NOT NULL OR r.channel<>'sms' OR r.purpose<>'receipt'
    THEN RAISE EXCEPTION 'Receipt not claimed'; END IF;
  INSERT INTO public.crm_receipt_routes VALUES(r.id,p_org,p_account,p_from,r.recipient,now()) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT route FROM public.crm_receipt_routes WHERE receipt_id=r.id;
  IF route.organization_id<>p_org OR route.provider_account_sid<>p_account OR route.local_phone<>p_from
    OR route.remote_phone<>r.recipient THEN RAISE EXCEPTION 'Immutable receipt routing mismatch'; END IF;
  INSERT INTO public.crm_conversations(organization_id,channel,provider_account_sid,local_phone,remote_phone)
    VALUES(p_org,'sms',p_account,p_from,r.recipient) ON CONFLICT DO NOTHING;
  SELECT id INTO STRICT cid FROM public.crm_conversations WHERE organization_id=p_org AND channel='sms'
    AND provider_account_sid=p_account AND local_phone=p_from AND remote_phone=r.recipient;
  INSERT INTO public.crm_conversation_events(organization_id,conversation_id,receipt_id,occurred_at)
    VALUES(p_org,cid,r.id,r.requested_at) ON CONFLICT(receipt_id) DO NOTHING;
  RETURN true;
END;
$$;

CREATE FUNCTION public.crm_conversation_mark_read(p_org uuid,p_actor uuid,p_conversation uuid,p_events uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE n integer;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_events IS NULL OR cardinality(p_events)>100 OR cardinality(p_events)<1 THEN
    RETURN jsonb_build_object('error','invalid_events'); END IF;
  IF NOT EXISTS(SELECT 1 FROM public.crm_conversations WHERE organization_id=p_org AND id=p_conversation)
    THEN RETURN jsonb_build_object('error','not_found'); END IF;
  IF EXISTS(SELECT 1 FROM unnest(p_events) x WHERE x IS NULL OR NOT EXISTS(
    SELECT 1 FROM public.crm_conversation_events e WHERE e.id=x AND e.organization_id=p_org AND e.conversation_id=p_conversation))
    THEN RETURN jsonb_build_object('error','invalid_events'); END IF;
  INSERT INTO public.crm_conversation_reads(organization_id,actor_id,event_id)
    SELECT p_org,p_actor,e.id FROM public.crm_conversation_events e JOIN public.customer_messages m ON m.id=e.message_id
    WHERE e.id=ANY(p_events) AND e.organization_id=p_org AND e.conversation_id=p_conversation AND m.direction='inbound'
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN jsonb_build_object('marked',n);
END;
$$;

-- Display names come only from this organization's employee records; never expose Auth emails.
CREATE FUNCTION public.crm_conversation_author(p_org uuid,p_actor uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT CASE WHEN p_actor IS NULL THEN NULL ELSE coalesce(
    (SELECT nullif(trim(first_name||' '||last_name),'') FROM public.users
      WHERE organization_id=p_org AND auth_user_id=p_actor ORDER BY id LIMIT 1),
    'Administrator '||left(p_actor::text,8)) END;
$$;

CREATE FUNCTION public.crm_conversation_activity(p_org uuid,p_actor uuid,p_conversation uuid,
  p_limit integer DEFAULT 51,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_limit IS NULL OR p_limit<1 OR p_limit>101 OR ((p_before_at IS NULL)<>(p_before_id IS NULL)) THEN
    RETURN jsonb_build_object('error','invalid_cursor'); END IF;
  IF NOT EXISTS(SELECT 1 FROM public.crm_conversations WHERE organization_id=p_org AND id=p_conversation) THEN
    RETURN jsonb_build_object('error','not_found'); END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.occurred_at DESC,q.id DESC),'[]') INTO result FROM (
    SELECT e.id,e.occurred_at,
      CASE WHEN m.id IS NOT NULL THEN jsonb_build_object('id',m.id,'body',m.body,'status',m.status,
        'direction',m.direction,'channel',m.channel,'origin',m.origin,'created_at',m.created_at,
        'customer_id',m.customer_id,'media',m.media,'author_name',public.crm_conversation_author(p_org,m.requested_by_auth_id))
      ELSE jsonb_build_object('id',r.id,'body',r.message_body,'status',r.status,'direction','outbound','channel','sms',
        'origin','receipt','created_at',r.requested_at,'customer_id',NULL,'author_name',
        public.crm_conversation_author(p_org,r.requested_by_auth_user_id)) END
      || jsonb_build_object('read_by_me',EXISTS(SELECT 1 FROM public.crm_conversation_reads v
        WHERE v.organization_id=p_org AND v.actor_id=p_actor AND v.event_id=e.id)) AS message
    FROM public.crm_conversation_events e
    LEFT JOIN public.customer_messages m ON m.id=e.message_id AND m.organization_id=p_org AND m.origin='chat'
    LEFT JOIN public.receipt_queue r ON r.id=e.receipt_id AND r.organization_id=p_org
    WHERE e.organization_id=p_org AND e.conversation_id=p_conversation AND (m.id IS NOT NULL OR r.id IS NOT NULL)
      AND (p_before_at IS NULL OR (e.occurred_at,e.id)<(p_before_at,p_before_id))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT p_limit
  ) q;
  RETURN jsonb_build_object('items',result);
END;
$$;

CREATE FUNCTION public.crm_conversations_activity_page(p_org uuid,p_actor uuid,p_limit integer DEFAULT 51,
  p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE base jsonb; result jsonb;
BEGIN
  base:=public.crm_conversations_page(p_org,p_actor,p_limit,p_before_at,p_before_id);
  IF base ? 'error' THEN RETURN base; END IF;
  SELECT coalesce(jsonb_agg(c || jsonb_build_object('read_tracking',true,'unread_count',(
    SELECT count(*) FROM public.crm_conversation_events e JOIN public.customer_messages m ON m.id=e.message_id
    WHERE e.organization_id=p_org AND e.conversation_id=(c->>'id')::uuid AND m.direction='inbound'
      AND NOT EXISTS(SELECT 1 FROM public.crm_conversation_reads v WHERE v.organization_id=p_org
        AND v.actor_id=p_actor AND v.event_id=e.id)),
    'latest_message',coalesce((public.crm_conversation_activity(p_org,p_actor,(c->>'id')::uuid,1,NULL,NULL)->'items'->0->'message')
      || jsonb_build_object('customer_id',c->'latest_message'->'customer_id'),c->'latest_message')) ORDER BY pos),'[]')
    INTO result FROM jsonb_array_elements(base->'items') WITH ORDINALITY AS a(c,pos);
  RETURN jsonb_build_object('items',result);
END;
$$;
REVOKE ALL ON FUNCTION public.crm_receipt_record_route(uuid,uuid,text,text),
  public.crm_conversation_mark_read(uuid,uuid,uuid,uuid[]),public.crm_conversation_author(uuid,uuid),
  public.crm_conversation_activity(uuid,uuid,uuid,integer,timestamptz,uuid),
  public.crm_conversations_activity_page(uuid,uuid,integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_receipt_record_route(uuid,uuid,text,text),
  public.crm_conversation_mark_read(uuid,uuid,uuid,uuid[]),public.crm_conversation_author(uuid,uuid),
  public.crm_conversation_activity(uuid,uuid,uuid,integer,timestamptz,uuid),
  public.crm_conversations_activity_page(uuid,uuid,integer,timestamptz,uuid) TO service_role;
COMMIT;
