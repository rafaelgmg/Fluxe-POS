# CRM SMS: stage 1

This adds durable SMS intake, idempotent individual replies and signed delivery
callbacks. It reuses customer_messages and the existing CRM Send MSG tab. No
inbox, unread counters, automatic refresh, conversation assignment or campaign
migration is included. The existing receipt worker is independent.

## Deployment order

1. Deploy this code with CRM_CHAT_ENABLED, CRM_CHAT_SEND_ENABLED and
   CRM_CHAT_WORKER_ENABLED absent/false. Existing CRM sends use the legacy path.
2. Review and apply database/migration_crm_chat_stage1.sql ONCE, after the existing
   migration_sms_phase1.sql and migration_rls_fixes.sql. Do not rerun old migrations.
   The migration changes the customer FK to SET NULL, preserves legacy messages,
   removes browser write access to message history and creates service-only RPCs.
   It does not claim existing legacy queued messages or send anything.
3. Configure the backend with the existing ORG_ID, SUPABASE_URL,
   SUPABASE_SERVICE_KEY, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
   TWILIO_PHONE_NUMBER. Do not put credentials in VITE variables.
4. Set these variables, substituting the backend's public HTTPS origin:

   ```
   CRM_CHAT_ENABLED=true
   CRM_CHAT_SEND_ENABLED=false
   CRM_CHAT_WORKER_ENABLED=false
   CRM_CHAT_TEST_NUMBER=<your own normalized +1 number>
   TWILIO_SMS_WEBHOOK_URL=https://<backend>/api/webhooks/twilio/sms
   CRM_CHAT_STATUS_URL=https://<backend>/api/webhooks/twilio/chat-status
   SMS_AUTOMATION_ENABLED=false
   ```

   Both URLs must have exactly these paths, no query or fragment. Outbound chat
   adds its message UUID as ?id=... to StatusCallback, validating the complete URL
   and all form parameters. URLs come from configuration, not proxy headers.
5. Configure Twilio's inbound SMS webhook to POST to TWILIO_SMS_WEBHOOK_URL.
   Enable inbound first, then test persistence/deduplication/STOP with your number.
   The test number restricts outbound sends only: genuine inbound is preserved.
6. Grant a trusted Supabase Auth app_metadata permission to the actual authenticated
   account: backend_role=crm_agent (or admin), or crm_messaging=true. Organization
   must match ORG_ID. Do not set this in user_metadata. A local manager PIN does not
   grant backend access. The recorded author is the Auth account UUID, not an
   unverified employee ID. Machine accounts do not identify individual clerks.
7. Once reviewed, set CRM_CHAT_SEND_ENABLED=true and CRM_CHAT_WORKER_ENABLED=true,
   deploy, refresh Fluxe and send from CRM -> customer -> Send MSG using a saved
   customer with your own number. Only SMS is supported by this new path.
8. Use Refresh messages to observe status callbacks and inbound replies. Confirm
   STOP blocks enqueue and already queued work; START clears number suppression.
   Keep CRM_CHAT_TEST_NUMBER during validation. Removing it is a separate rollout
   decision: it permits all eligible customer numbers in this organization.

Pause outbound by setting SEND and WORKER false, leaving CHAT enabled so inbound
and callbacks keep being persisted. An in-flight request may still finish.
Never reset attempts, remove a SID or copy uncertain work into a new send.

## Interfaces and data

- GET /api/crm/config: enabled/sendingEnabled/testOnly, permission checked.
- POST /api/crm/messages: customerId, message, idempotencyKey only. Server resolves
  the customer's number. Validates org, permission, active customer, opt-out,
  pilot recipient, length (1600 chars) and 20 chat requests/recipient/24h.
- GET /api/crm/requests/:key: own Auth account's request recovery, org scoped.
- POST /api/webhooks/twilio/sms: verifies signature, account and local number;
  transaction stores event, inbound message and consent before acknowledging.
- POST /api/webhooks/twilio/chat-status?id=<message UUID>: signature and envelope
  checked; stores deduplicated event and applies monotonic delivery progression.
- customer_messages: existing history plus origin, account, from/to, idempotency
  key, author Auth UUID, attempts and media metadata. SID uniqueness applies only
  to new chat rows so preexisting legacy duplicates do not block migration.
- crm_sms_events: service-only durable deduplicated events (no secrets).
- crm_sms_contacts: number-level suppression even when the customer is unknown.

Unknown/ambiguous senders are saved with customer_id NULL. This stage has no inbox
for those messages; administrators can inspect them in the database. Linking them
to customers and displaying MMS attachments is follow-up work. URLs/MIME types
are preserved but not fetched or rendered as untrusted links.

Outbound is a DB queue, claimed one at a time via FOR UPDATE SKIP LOCKED every
five seconds. Worker rechecks consent, customer number and author permission;
Twilio autoRetry=false. Explicit 4xx rejection (except 408) is failed; timeouts,
5xx and missing confirmation are uncertain. No automatic resend. Processing older
than 15 minutes becomes uncertain. Status callbacks can resolve it later.
Early callbacks bind the SID before the send response; delayed queued/sent events
cannot downgrade delivered. Accepted/queued/sent do not mean delivered.

Browser sessionStorage retains an idempotency reference (hash, no message body)
after ambiguous responses, including page reloads in the same tab. Same-text retry
checks the existing request first. It is not a cross-device draft store. On loss
of the browser session, consult message history before composing another send.

## Validation and limits

- npm test in server: auth, signed HTTP webhooks, failures, race contract, worker.
- node tests/run-crm-chat-browser.mjs: installed Chrome, temporary profile, mocked
  backend; request recovery, storage failure and real CRM component interaction.
- tests/crmChat.database.mjs: temporary @electric-sql/pglite installation, set
  PGLITE_MODULE to its dist/index.js. Actual PostgreSQL migration, transactions,
  SID/key deduplication, consent, late callbacks, isolation and grants.
- PGlite is single-session; independent concurrent DB sessions must be exercised
  in staging before scaling replicas. Tests never send SMS or query production.

Remaining limits: no exactly-once guarantee across PostgreSQL/Twilio; no automatic
reconciliation job for missing provider callbacks; messages for unknown senders
have no UI yet; history remains 50 rows; opt-in/out event order is arrival order
(repeated SID events are ignored). Verify opt-out configuration with your Twilio
number/service. Advanced Opt-Out OptOutType is respected; plain YES is not treated
as blanket opt-in. No conversational consent is converted into marketing consent.

Legacy campaigns/WhatsApp and their scheduler remain separate and still require
their own hardening. SMS_TEST_NUMBER affects legacy transport only; chat never
redirects another customer's message to the pilot number. Individual legacy sends
are rejected once CHAT is enabled so old tabs cannot bypass the persistent path.

Twilio references consulted:
- https://www.twilio.com/docs/messaging/api/message-resource
- https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out
