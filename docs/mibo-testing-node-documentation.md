# Mibo Testing Node Documentation

The Mibo Testing node captures every executed node in your n8n workflow and POSTs them as a canonical OTEL-shaped trace to the Mibo Testing API. By default, it returns one focused `_miboTrace` summary; enable **Include Input Data in Output** to append that summary to every original input item instead.

Trace processing is done by the Mibo API, hosted by Mibo Testing by default, including for self-hosted n8n deployments. The node captures and protects observations; Mibo owns storage, assertions, pass/fail evaluation, trace-grounded test creation, and result history.

## Quick start

1. Create credentials of type **Mibo Testing API** (see [Credentials](#credentials))
2. Add the **Mibo Testing** node at the point in your workflow where you want the trace sent (usually at the end)
3. (Optional) Fill **Agent ID**, **Request ID Override**, or **Include Metadata**

That's it. The node always auto-captures every executed workflow node — no capture filters or manual node lists to maintain.

```
[Trigger] → [Your Nodes] → [Mibo Testing]
```

If the credentials don't carry an **n8n API Key**, add an upstream `Get Workflow` node as a fallback source:

```
[Trigger] → [Your Nodes] → [Get Workflow] → [Mibo Testing]
```

If neither source is available the node throws with a link to <https://docs.mibo-ai.com/n8n-node/setup/>.

---

## Credentials

Credential type: **Mibo Testing API**.

| Field | Required | Description |
|-------|----------|-------------|
| **API Key** | Yes | Your Mibo Testing API key. Find it in the Mibo dashboard under **Settings → API Keys**. |
| **Mibo API URL** | No | Optional. Keep the default (`https://api.mibo-ai.com`) unless Mibo support gives you another URL. Your API key is sent to this URL, so it must use `https` (plain `http` is accepted only for `localhost`) and must not contain a query or fragment. |
| **n8n API Key** | No | n8n API key with the `workflow:read` scope. Enables automatic node discovery via the n8n REST API — works on both n8n Cloud and self-hosted. Create one in n8n: **Settings → API → Create an API Key**. |
| **n8n API URL** | No | URL of your n8n instance's REST API. Defaults to `http://localhost:5678/api/v1`, which works for most setups since the node runs inside n8n itself. Change only for n8n Cloud or custom deployments. |

Saving the credential runs a test that validates the API key against Mibo. An invalid, revoked or expired key fails the test with a clear message. A rate-limited test asks you to retry.

API keys are stored as password fields and never logged.

---

## Node parameters

| Parameter | Description |
|-----------|-------------|
| **Agent ID** | UUID of your agent in Mibo Testing. Leave empty to let Mibo create or reuse one agent per n8n workflow, or if the API key is already scoped to a single agent. |
| **Request ID Override** | Optional override for the `x-request-ID` used to correlate this trace. Leave empty to detect it from incoming webhook headers, falling back to the n8n execution ID. |
| **Include Metadata** | When on, exposes a Metadata collection with **Environment**, **Version**, and **Additional Fields** (JSON). |
| **Automatic Sensitive Data Protection** | Enabled by default. Protects common secrets and safe secret-name patterns before transmission. |
| **Mask Personal Data** | Enabled by default, including for workflows saved before this setting existed. Masks email addresses (`[email]`), phone numbers (`[phone]`), and payment card numbers (`[card]`) in all captured string values, including JSON inside tool results. Phone formats covered: `+` followed by 8 to 15 digits (for example `+34 612 345 678`, `+54 9 11 5555 1234`); US `555-123-4567` and `(555) 123-4567`; Spain `612 345 678` and `612 34 56 78`; Argentina `11 5555-1234`, `15 5555-1234`, `011 5555-1234`, `(011) 4555-1234`, `54 9 11 5555-1234`; Mexico `55 1234 5678` (area codes 55, 33, 81); Brazil `(11) 91234-5678`; WhatsApp IDs such as `5491155551234@s.whatsapp.net` and `wa.me/5491155551234`. Bare-digit numbers such as `5491155551234` or `612345678` look like IDs and are masked only under phone-named keys (`phone`, `phoneNumber`, `telefono`, `celular`, `movil`, `mobile`, `whatsapp`, `wa_id`, `msisdn`, `display_phone_number`), and under `from` or `recipient_id` when the value is 11 to 15 digits. The same keys are masked when quoted as JSON inside free text, such as `{"wa_id":"5491155551234"}` in an agent reply. Turn it off only if you need raw values and accept that personal data is stored in Mibo Testing. |
| **Custom Sensitive Data Protection** | Disabled by default. Enables deep-search paths for domain-specific fields. |
| **Fields to Protect** | Repeatable paths such as `email`, `customer.email`, or `customers.*.email`; every matching occurrence is protected. |

### Advanced options

| Option | Default | Description |
|--------|---------|-------------|
| **Include Input Data in Output** | Off | Include every original input item alongside the trace summary. |
| **Timeout (Seconds)** | 30 | Maximum time to wait for the Mibo Testing server to respond. |

---

## Capture capability matrix

| Signal | Availability | Notes |
|--------|--------------|-------|
| Node name, type, parameters, and captured output | Observed | Sent in canonical spans when the supported n8n APIs expose them. |
| Prompt, response, model, and token usage | Conditional | Depends on the executed node exposing those values in parameters or output. |
| Configured model | Conditional | A language-model span carries the model set in its parameters only when every consumer that ran, sub-nodes and AI tools included, has exactly one wired model with a literal value, and all consumers use the same model. Expressions and masked values emit nothing. This is the configured model, not the model the provider served. |
| Tool calls and arguments | Conditional | Enable **Return Intermediate Steps** on the AI Agent. |
| Exact node inputs, timing, and retries | Unavailable | The community node cannot access these reliably through supported APIs. |

Do not interpret unavailable values as zero; the node does not infer them from adjacent outputs or POST duration.

Classifier outputs beyond index 63 are not captured.

---

## Trace payload

The node POSTs to `POST /public/traces` in the canonical Custom API shape:

```json
{
  "spans": [
    {
      "span_id": "<uuid>",
      "parent_span_id": null,
      "name": "Webhook",
      "attributes": {
        "n8n.node.type": "n8n-nodes-base.webhook",
        "n8n.node.status": "success",
        "n8n.node.output": "{\"body\":\"hi\"}"
      }
    },
    {
      "span_id": "<uuid>",
      "parent_span_id": "<webhook-span-id>",
      "name": "AI Agent",
      "attributes": {
        "n8n.node.type": "@n8n/n8n-nodes-langchain.agent",
        "n8n.node.status": "success",
        "n8n.node.parameters": "{\"text\":\"=...\"}",
        "n8n.node.output": "{\"output\":\"reply\"}"
      }
    }
  ],
  "externalMetadata": { "workflowId": "abc123" },
  "metadata": { "workflowId": "abc123", "workflowName": "My Workflow", "timestamp": "..." },
  "platformId": "<optional>"
}
```

### Root-level fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `spans` | Yes | array | One span per executed workflow node (after auto-exclusion) |
| `externalMetadata` | Yes | object | `{ workflowId }` — used by Mibo to correlate the trace with the source workflow |
| `metadata` | Yes | object | Workflow metadata (workflow ID, name, timestamp) plus any optional fields |
| `platformId` | No | string | Agent UUID. Omitted if not provided; resolved via API-key restrictions in that case |

### Span fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `span_id` | Yes | string | UUID — stable within a single trace |
| `parent_span_id` | Yes | string\|null | Span ID of the nearest captured ancestor in the n8n connection graph, or null for roots |
| `name` | Yes | string | The n8n **display name** of the node — same string you see in the editor; this is what Mibo `node_call` assertions match against |
| `attributes` | Yes | object | OTEL-style attribute map (see below) |

### Span attributes

| Attribute | Required | Description |
|-----------|----------|-------------|
| `n8n.node.type` | Yes | Full n8n node type identifier, e.g. `@n8n/n8n-nodes-langchain.agent` |
| `n8n.node.status` | Yes | `"success"` or `"skipped"` |
| `n8n.node.parameters` | No | JSON-stringified node parameters (omitted when empty) |
| `n8n.node.output` | No | JSON-stringified output. Single-item outputs are unwrapped; multi-item outputs are sent as an array. Omitted for skipped nodes. |

### Identity vs. body

The `externalId` Mibo uses for create-or-replace correlation is sent via the `x-request-id` HTTP header, **not** in the payload body. See [Request ID correlation](#request-id-correlation).

---

## Auto-excluded node types

These node types are always filtered out of the spans array:

| Node type | Reason |
|-----------|--------|
| `n8n-nodes-base.stickyNote` | UI-only |
| `n8n-nodes-base.n8n` | The `Get Workflow` helper itself |
| `n8n-nodes-base.respondToWebhook` | No execution data of interest |
| `n8n-nodes-base.noOp` | Produces no meaningful data |
| `n8n-nodes-base.wait` | No output |
| `n8n-nodes-base.start` | Legacy start node |
| `n8n-nodes-base.manualTrigger` | No execution data |
| `CUSTOM.miboTesting` | The Mibo Testing node itself (prevents loops) |

---

## Request ID correlation

The node sets the `x-request-id` header on the POST. Mibo stores it as the trace's `externalId`. A later POST with the same ID for the same agent replaces that trace.

Resolution order:

1. The **Request ID Override** parameter, if set
2. `x-request-id` extracted from input data (recursive search through webhook headers and item JSON)
3. The n8n execution ID, as final fallback

To set it manually from a webhook:

```text
={{ $("Webhook").item.json.headers["x-request-ID"] }}
```

API matching: `POST /public/traces` returns `201` for a brand-new trace or `200` when an existing trace was matched by the header and replaced.

---

## Output

The node returns one structured `_miboTrace` summary by default without repeating its input data:

```json
{
  "_miboTrace": {
    "sent": true,
    "traceId": "abc-123",
    "platformId": "550e8400-...",
    "requestId": "req-456",
    "requestIdSource": "x-request-id",
    "timestamp": "2026-06-06T10:30:00.000Z",
    "trace": {
      "spansSent": 3,
      "toolCallsSent": 0,
      "payloadSize": "12.5 KB",
      "nodes": [
        { "name": "Webhook", "status": "success", "itemsCaptured": 1 },
        { "name": "AI Agent", "status": "success", "itemsCaptured": 1 }
      ]
    },
    "redaction": {
      "automaticEnabled": true,
      "piiEnabled": true,
      "manualEnabled": false,
      "valuesRedacted": 1
    },
    "recommendations": [],
    "miboUrl": "https://app.mibo-ai.com"
  }
}
```

`miboUrl` is present only when the credential uses the default Mibo API URL.

Turn on **Include Input Data in Output** to append that summary to every original input item instead.

If the trace POST failed but the workflow shouldn't error, `_miboTrace.sent` is `false` and `_miboTrace.error` holds the message.

Plan-limit rejections (`AGENT_LIMIT_REACHED`, `TRACE_LIMIT_REACHED`, `UNVERIFIED_TRACE_LIMIT_REACHED`) never fail the node. They return `sent: false` with the message under both **On Error** settings. For `AGENT_LIMIT_REACHED`, Mibo holds the trace as pending. Archive an agent or upgrade, set **Agent ID** to route several workflows to one agent. Mibo-side failures never break the workflow: a `5xx`, a `429`, a timeout, a network error, and a `2xx` that is not JSON or has no `X-Mibo-Trace-Id` all return `_miboTrace.sent: false` under both **On Error** settings. A rejected API key (`401` or `403`) and an unknown agent (`PLATFORM_NOT_FOUND`, `CUSTOM_API_PLATFORM_NOT_FOUND`) throw. An invalid credential URL and a failing Agent ID expression throw as configuration errors.

---

## Payload size

The maximum payload size accepted by the API is 10 MB. When the payload exceeds 80% of that limit, `_miboTrace.recommendations` includes an entry with `code: "payload_size"`; the formatted size is always available at `_miboTrace.trace.payloadSize`. Large outputs (file blobs, base64 images) are the usual cause — strip them upstream if you don't need them in the trace.

---

## API reference

### Endpoint

`POST /public/traces`

Authentication: `x-api-key` header.

### Request headers

| Header | Description |
|--------|-------------|
| `x-api-key` | Your Mibo Testing API key |
| `Content-Type` | `application/json` |
| `x-request-id` | Optional — the trace `externalId` used for create-or-replace correlation |

### Response codes

| Code | Meaning |
|------|---------|
| `201` | Trace created |
| `200` | Existing trace replaced (matched by `x-request-id` for the same agent) |
| `400` | Invalid body, span fields nested too deep, or agent can't be resolved (see [Agent resolution](#agent-resolution)) |
| `401` | Missing or invalid API key |
| `403` | The API key owner's email is not verified |
| `413` | Payload too large (exceeds 10 MB) |
| `429` | Monthly trace quota reached, or too many requests |
| `500` | Server error |

### Agent resolution

If you send a `platformId`, only that agent is used. The API reads it from the top level of the request body, then from `mibo.platform_id` or `platformId` inside `metadata`.

If no `platformId` is sent, a single-agent key uses its own agent. With a workspace key, the API creates or reuses the agent from the workflow ID, so each n8n workflow becomes its own agent. Leaving **Agent ID** empty is the normal setup.

The API returns `400 CUSTOM_API_PLATFORM_NOT_FOUND` in these cases:

- The `platformId` names an agent that doesn't exist, is deleted or archived, or isn't allowed for the key. This applies to a single-agent key too.
- The key is restricted to specific agents and the request matches none of them. Restricted keys never create agents.

### Error codes

| Code | Description |
|------|-------------|
| `UNAUTHORIZED` | The `x-api-key` header is missing, or the API key doesn't exist or has been revoked |
| `EMAIL_NOT_VERIFIED` | The API key owner's email is not verified |
| `CUSTOM_API_PLATFORM_NOT_FOUND` | An explicit `platformId` doesn't resolve, or a restricted key doesn't match the agent |
| `VALIDATION_ERROR` | Request body failed validation |
| `PAYLOAD_TOO_LARGE` | Trace exceeds the 10 MB limit |
| `TRACE_TOO_DEEP` | Span fields nest more than 100 levels deep, counting JSON inside strings. The trace is not stored. |
| `TRACE_LIMIT_REACHED` | A new trace would exceed the plan's monthly trace quota. Replacing an existing trace still succeeds. |
| `AGENT_LIMIT_REACHED` | The plan has no free agent slot. Mibo holds the trace as pending. The node returns `sent: false` without failing. |
| `UNVERIFIED_TRACE_LIMIT_REACHED` | The workspace reached the trace limit for unverified emails. The node returns `sent: false` without failing. |
| `RATE_LIMIT_EXCEEDED` | More than 1000 requests per minute per API key |

---

## How Mibo uses the trace

### Matching assertions to spans

Mibo's `node_call` assertions match against `span.name` — the **n8n display name** of the node. Rename a node in the editor and existing assertions referencing the old name will stop matching.

### AI node auto-detection

Mibo identifies AI spans by substring match on `n8n.node.type`: `langchain`, `openai`, `anthropic`, `azure`, `gemini`, `ollama`. This works out of the box because every span carries its full n8n type.

### Per-assertion targeting

For fine-grained control, an assertion can specify `target_node` (matched against `span.name`) and `output_key` (a path inside the parsed `n8n.node.output`):

```json
{
  "criteria": "Must provide accurate analysis",
  "target_node": "Message a model",
  "output_key": "content.parts.0.text"
}
```

This overrides Mibo's auto-detection.

---

## Best practices

1. **Add the n8n API key to credentials** — auto-discovery via the REST API is more robust than wiring a Get Workflow node
2. **Let the node detect `x-request-id` automatically**; use **Request ID Override** only when the incoming data does not carry the desired correlation ID
3. **Keep node display names stable** — they're the join key for Mibo assertions
4. **Strip large binary fields upstream** if you don't need them in traces (file uploads, base64 images)
5. **Use Include Metadata + Environment** to separate prod / staging traces in the Mibo dashboard
