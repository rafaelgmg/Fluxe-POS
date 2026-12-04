-- AFTER migration_crm_conversation_foundation.sql and admin-only chat migration.
-- New service-only RPCs. No backfill, source DML, sends or existing policy changes.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX crm_conversations_page ON public.crm_conversations
  (organization_id,created_at DESC,id DESC);

CREATE FUNCTION public.crm_conversations_associate(p_org uuid,p_message uuid DEFAULT NULL,p_limit integer DEFAULT 50)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET lock_timeout='1s' AS $$
DECLARE m public.customer_messages%ROWTYPE; v_conversation uuid;
  v_local text; v_remote text; v_inserted integer; v_count integer:=0;
BEGIN
  IF p_org IS NULL OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN
    RAISE EXCEPTION 'Invalid association scope or batch size';
  END IF;
  -- Serialize association jobs per organization, including across backend replicas.
  -- Existing transport does not use this lock and is never a sending dependency.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('crm_conversations:'||p_org::text,0)) THEN
    RETURN jsonb_build_object('linked',0,'busy',true);
  END IF;
  FOR m IN
    SELECT s.* FROM public.customer_messages s
    WHERE s.organization_id=p_org AND s.origin='chat'
      AND (p_message IS NULL OR s.id=p_message)
      AND s.direction IN ('inbound','outbound') AND s.channel IN ('sms','whatsapp')
      AND s.provider_account_sid ~ '^AC[0-9a-fA-F]{32}$'
      AND s.from_phone ~ '^\+[1-9][0-9]{7,14}$' AND s.to_phone ~ '^\+[1-9][0-9]{7,14}$'
      AND NOT EXISTS (SELECT 1 FROM public.crm_conversation_events e WHERE e.message_id=s.id)
    ORDER BY s.created_at,s.id LIMIT p_limit FOR SHARE OF s SKIP LOCKED
  LOOP
    v_local:=CASE WHEN m.direction='inbound' THEN m.to_phone ELSE m.from_phone END;
    v_remote:=CASE WHEN m.direction='inbound' THEN m.from_phone ELSE m.to_phone END;
    INSERT INTO public.crm_conversations(organization_id,provider_account_sid,channel,local_phone,remote_phone)
    VALUES(p_org,m.provider_account_sid,m.channel,v_local,v_remote)
    ON CONFLICT (organization_id,provider_account_sid,channel,local_phone,remote_phone) DO NOTHING;
    SELECT id INTO STRICT v_conversation FROM public.crm_conversations
    WHERE organization_id=p_org AND provider_account_sid=m.provider_account_sid
      AND channel=m.channel AND local_phone=v_local AND remote_phone=v_remote;
    INSERT INTO public.crm_conversation_events(organization_id,conversation_id,message_id,occurred_at)
    VALUES(p_org,v_conversation,m.id,m.created_at) ON CONFLICT (message_id) DO NOTHING;
    GET DIAGNOSTICS v_inserted=ROW_COUNT;
    v_count:=v_count+v_inserted;
  END LOOP;
  RETURN jsonb_build_object('linked',v_count,'busy',false);
END;
$$;

-- Stable keyset list ordered by conversation creation, not mutable activity time.
-- Latest message is a preview; it does not change the pagination order.
CREATE FUNCTION public.crm_conversations_page(p_org uuid,p_actor uuid,p_limit integer DEFAULT 51,
  p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_limit IS NULL OR p_limit<1 OR p_limit>101 OR ((p_before_at IS NULL)<>(p_before_id IS NULL)) THEN
    RETURN jsonb_build_object('error','invalid_cursor');
  END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.id DESC),'[]'::jsonb) INTO result FROM (
    SELECT c.id,c.channel,c.local_phone,c.remote_phone,c.created_at,
      (SELECT jsonb_build_object('id',m.id,'body',m.body,'status',m.status,'direction',m.direction,
        'created_at',m.created_at,'customer_id',m.customer_id)
       FROM public.crm_conversation_events e JOIN public.customer_messages m
         ON m.id=e.message_id AND m.organization_id=e.organization_id
       WHERE e.organization_id=p_org AND e.conversation_id=c.id AND m.origin='chat'
       ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) AS latest_message
    FROM public.crm_conversations c WHERE c.organization_id=p_org
      AND (p_before_at IS NULL OR (c.created_at,c.id)<(p_before_at,p_before_id))
    ORDER BY c.created_at DESC,c.id DESC LIMIT p_limit
  ) q;
  RETURN jsonb_build_object('items',result);
END;
$$;

CREATE FUNCTION public.crm_conversation_history(p_org uuid,p_actor uuid,p_conversation uuid,
  p_limit integer DEFAULT 51,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF NOT public.crm_chat_actor(p_org,p_actor) THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF p_limit IS NULL OR p_limit<1 OR p_limit>101 OR ((p_before_at IS NULL)<>(p_before_id IS NULL)) THEN
    RETURN jsonb_build_object('error','invalid_cursor');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.crm_conversations WHERE organization_id=p_org AND id=p_conversation) THEN
    RETURN jsonb_build_object('error','not_found');
  END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.occurred_at DESC,q.id DESC),'[]'::jsonb) INTO result FROM (
    SELECT e.id,e.occurred_at,jsonb_build_object('id',m.id,'body',m.body,'status',m.status,
      'direction',m.direction,'channel',m.channel,'origin',m.origin,'created_at',m.created_at,
      'customer_id',m.customer_id,'requested_by_auth_id',m.requested_by_auth_id,'media',m.media) AS message
    FROM public.crm_conversation_events e JOIN public.customer_messages m
      ON m.id=e.message_id AND m.organization_id=e.organization_id
    WHERE e.organization_id=p_org AND e.conversation_id=p_conversation AND m.origin='chat'
      AND (p_before_at IS NULL OR (e.occurred_at,e.id)<(p_before_at,p_before_id))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT p_limit
  ) q;
  RETURN jsonb_build_object('items',result);
END;
$$;

REVOKE ALL ON FUNCTION public.crm_conversations_associate(uuid,uuid,integer),
  public.crm_conversations_page(uuid,uuid,integer,timestamptz,uuid),
  public.crm_conversation_history(uuid,uuid,uuid,integer,timestamptz,uuid)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_conversations_associate(uuid,uuid,integer),
  public.crm_conversations_page(uuid,uuid,integer,timestamptz,uuid),
  public.crm_conversation_history(uuid,uuid,uuid,integer,timestamptz,uuid) TO service_role;
COMMIT;
