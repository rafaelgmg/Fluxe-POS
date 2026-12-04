-- Additive foundation only. No backfill, dispatch, source UPDATE or public API.
-- Apply once, after reviewed preflight and backup; never rerun old migrations.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.crm_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  channel text NOT NULL CHECK (channel IN ('sms','whatsapp')),
  provider_account_sid text NOT NULL CHECK (provider_account_sid ~ '^AC[0-9a-fA-F]{32}$'),
  local_phone text NOT NULL CHECK (local_phone ~ '^\+[1-9][0-9]{7,14}$'),
  remote_phone text NOT NULL CHECK (remote_phone ~ '^\+[1-9][0-9]{7,14}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,provider_account_sid,channel,local_phone,remote_phone)
);

-- Explicit source foreign keys, never a second sending queue.
-- Customer association remains in customer_messages; no guessed phone matches.
CREATE TABLE public.crm_conversation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid REFERENCES public.customer_messages(id) ON DELETE RESTRICT,
  receipt_id uuid REFERENCES public.receipt_queue(id) ON DELETE RESTRICT,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(message_id,receipt_id)=1),
  FOREIGN KEY (organization_id,conversation_id)
    REFERENCES public.crm_conversations(organization_id,id) ON DELETE RESTRICT,
  UNIQUE (message_id),
  UNIQUE (receipt_id)
);
CREATE INDEX crm_conversation_events_history
  ON public.crm_conversation_events(organization_id,conversation_id,occurred_at DESC,id DESC);

-- Invoker trigger: only the backend role has the underlying table permissions.
-- Keep associations immutable. Historical receipt routing requires a separately
-- reviewed resolver; the current receipt schema does not establish sender/account.
CREATE FUNCTION public.crm_conversation_validate_reference() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE c public.crm_conversations%ROWTYPE; m public.customer_messages%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' THEN
    RAISE EXCEPTION 'Conversation associations are immutable';
  END IF;
  IF TG_TABLE_NAME='crm_conversations' THEN RETURN NEW; END IF;
  SELECT * INTO STRICT c FROM public.crm_conversations
    WHERE id=NEW.conversation_id AND organization_id=NEW.organization_id;
  IF NEW.receipt_id IS NOT NULL THEN
    RAISE EXCEPTION 'Receipt routing resolver not enabled; keep receipt unassociated';
  END IF;
  SELECT * INTO STRICT m FROM public.customer_messages WHERE id=NEW.message_id FOR SHARE;
  IF m.organization_id IS DISTINCT FROM c.organization_id OR m.origin IS DISTINCT FROM 'chat'
    OR m.channel IS DISTINCT FROM c.channel
    OR m.provider_account_sid IS DISTINCT FROM c.provider_account_sid
    OR m.direction NOT IN ('inbound','outbound')
    OR (CASE WHEN m.direction='inbound' THEN m.to_phone ELSE m.from_phone END) IS DISTINCT FROM c.local_phone
    OR (CASE WHEN m.direction='inbound' THEN m.from_phone ELSE m.to_phone END) IS DISTINCT FROM c.remote_phone
    OR NEW.occurred_at IS DISTINCT FROM m.created_at THEN
    RAISE EXCEPTION 'Conversation source organization, routing or timestamp mismatch';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_conversations_immutable BEFORE UPDATE ON public.crm_conversations
  FOR EACH ROW EXECUTE FUNCTION public.crm_conversation_validate_reference();
CREATE TRIGGER crm_conversation_events_validate BEFORE INSERT OR UPDATE ON public.crm_conversation_events
  FOR EACH ROW EXECUTE FUNCTION public.crm_conversation_validate_reference();

ALTER TABLE public.crm_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_conversation_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_conversations,public.crm_conversation_events FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.crm_conversations,public.crm_conversation_events TO service_role;
REVOKE ALL ON FUNCTION public.crm_conversation_validate_reference() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_conversation_validate_reference() TO service_role;
-- No browser policies. Existing source policies/functions are unchanged.
COMMIT;
