# Consumer integration guide (Sociatribe and others)

Atlas is a drop-in simulation twin. Your app keeps its real Razorpay/WhatsApp client code; you only change base URLs and credentials.

## 1. Start Atlas

```bash
# Node 22+
npm install -g atlas-engine
atlas serve
# http://127.0.0.1:4400
```

For source development, run `pnpm install` and `pnpm dev` instead.

## 2. Create a workspace + credentials

```bash
atlas workspace create sociatribe-local
atlas creds razorpay sociatribe-local
atlas creds whatsapp sociatribe-local
```

Point webhooks at your app:

```bash
atlas webhook razorpay sociatribe-local \
  http://127.0.0.1:3000/api/webhooks/razorpay \
  <webhookSecret from creds>

atlas webhook whatsapp sociatribe-local \
  http://127.0.0.1:3000/api/webhooks/whatsapp \
  <appSecret from creds>
```

## 3. App env overrides (recommended seams)

```env
RAZORPAY_API_BASE_URL=http://127.0.0.1:4400/razorpay
WHATSAPP_GRAPH_BASE_URL=http://127.0.0.1:4400/whatsapp/v22.0

# Use Atlas-issued key_id / key_secret / access_token / phone_number_id
```

In code (Sociatribe today hardcodes hosts — add these env seams):

```ts
const razorpayBase = process.env.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com';
const graphBase =
  process.env.WHATSAPP_GRAPH_BASE_URL ??
  `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION ?? 'v22.0'}`;
```

## 4. Agent example (MCP)

With Atlas running and MCP configured:

> Create workspace `demo`, issue Razorpay creds, set webhook to my local app,
> fail the next 3 payments, delay the next webhook by 42 seconds, duplicate it,
> then pay the order and advance time.

Tools used: `atlas_workspace_create`, `atlas_issue_credentials`, `atlas_set_webhook`,
`atlas_set_failures`, `atlas_razorpay_pay_order`, `atlas_clock_advance`, `atlas_events_list`.

## 5. Important

Atlas is **not real money** and **not Meta**. Never point production traffic at it.


### Parallel workspaces and existing fixtures

Newly issued Razorpay keys and WhatsApp phone/business IDs are unique across
workspaces. Provider calls use the credentials of their own workspace; no
workspace header is required for these new credentials. In a legacy SQLite
fixture with duplicated Razorpay key IDs, authenticated Basic requests use
both the ID and secret. Existing records are not rewritten automatically.
Key-only fake checkout cannot safely route an ambiguous legacy key: issue
fresh credentials for the affected test workspace and update the local
consumer configuration before retrying checkout. Explicit workspace headers
must identify the workspace matching the provider credentials.

Workspace deletion acknowledges success only after the corresponding
SQLite row is removed when persistent storage is enabled. Test workspace
disposal no longer resurrects the removed workspace on a normal restart;
other workspaces and older credential shapes remain unchanged. With SQLite,
HTTP responses acknowledge state only after a successful atomic database save;
a save failure returns HTTP 503 rather than reporting durable success.
An interrupted or failed request may have changed in-memory fixture state,
so inspect it before retrying.


### Local safety controls

Loopback server usage does not require a control token; set one anyway on
shared development hosts. Non-loopback binds require a nonempty
`ATLAS_CONTROL_TOKEN`, supplied by CLI/MCP consumers through the existing token
environment variable. Docker Compose binds only the host loopback interface.
`ATLAS_CALLBACK_ORIGINS` and `ATLAS_CORS_ORIGINS` are comma-separated exact
trusted HTTP(S) origins; avoid public hosts and use only test infrastructure.
The callback allowlist applies both to configured webhooks and actual delivery,
including old persisted targets and Flows outbound requests. Redirects fail;
`ATLAS_CALLBACK_TIMEOUT_MS` defaults to 5000 (1–60000 permitted).
Normal workspace inspection redacts credentials and webhook signing keys. For
bootstrap use explicit GET /control/v1/workspaces/:id/credentials/:providerId;
a 404 means credentials have not been issued. WhatsApp Flows private keys are
never included in provisioning output. Existing workspace data is not rotated.


### Clock modes and delayed webhooks

By default a workspace uses the virtual clock. Delayed jobs wait for an explicit
clock advance even if real time passes; this is recommended for deterministic CI.
Use `atlas workspace create local-realtime --realtime` for a wall-clock workspace.
Its delayed callbacks dispatch automatically when due, without additional API calls.
With SQLite, pending realtime jobs survive restart and final delivery status is persisted.
A process interruption after a durable send claim can leave its outcome unknown: Atlas
marks that job failed on restart and does not replay it automatically. This avoids
blind duplicate delivery but does not guarantee exactly-once effects at the consumer.
Intentional duplicate failure rules still generate separate signed callback attempts.
