# Quick Start Guide

Get the Mibo Testing node sending traces in about 30 seconds.

## 30-second setup

1. **Install the node** — in n8n, go to **Settings → Community Nodes**, search for `@mibo-ai/n8n-nodes-mibo-testing`, click **Install**.
2. **Add credentials** — create a new credential of type **Mibo Testing API**. Paste your Mibo API key and your n8n API key (Settings → API → Create an API Key, `workflow:read` scope is enough).

   ![Credentials setup](./images/quickstart-credentials.png)

3. **Drop the node at the end of your workflow** — connect it after the last node you want traced.

   ![Workflow with Mibo Testing node](./images/quickstart-workflow.png)

4. **Run the workflow** — the node returns one focused `_miboTrace` summary. Open the Mibo Testing dashboard to see the trace. Turn on **Include Input Data in Output** only when downstream nodes also need the original items.

   ![Node configuration](./images/quickstart-node-config.png)

That's it. No filters, no per-node config, no host-level setup.

## What leaves n8n

The node captures available workflow observations, applies Sensitive Data Protection to cloned parameters, outputs, tool arguments, and user metadata, then sends the canonical trace to the Mibo API, which is hosted Mibo Testing by default. This applies to self-hosted n8n as well. The credential has an optional **Mibo API URL**; keep the default unless Mibo support gives you another URL. Original workflow items are omitted from the node output by default; enabling **Include Input Data in Output** returns them unchanged.

Automatic Sensitive Data Protection and Mask Personal Data are enabled by default. Mask Personal Data replaces email addresses, phone numbers (with a `+` country code, US layouts, and Spain, Argentina, Mexico and Brazil local layouts; see the node documentation for the list), and payment card numbers with `[email]`, `[phone]`, and `[card]`; turn it off under the node's parameters only if you need raw values. Custom Sensitive Data Protection is optional and uses deep-search paths such as `email`, `customer.email`, or `customers.*.email`; every matching occurrence is protected before transmission. Encryption at rest does not replace capture-time protection.

## After the first trace

- **Evaluation:** configure applicable assertions in Mibo and run the workflow; Mibo evaluates the captured trace and records pass/fail results.
- **Test authoring:** use trace-grounded test creation in Mibo to derive tests from a captured trace.

The node captures observations; Mibo owns assertions, pass/fail evaluation, test authoring, result history, and reporting. Exact per-node inputs, retries, and timing are unavailable through the supported community-node APIs and are not inferred.

## Troubleshooting

### Payload too large

> `Failed to send trace to Mibo Testing: The trace data is too large to send.`

The node has a **10 MB hard limit per trace**. n8n does not let community nodes gzip outgoing HTTP requests, so the JSON payload travels uncompressed and the limit applies to the raw size. At 8 MB, the output includes a `payload_size` recommendation.

Most common cause: one or more nodes return large outputs — files, base64 images, long LLM responses, or full document bodies — and those outputs get serialized into `n8n.node.output`.

Fixes:

- Strip or summarize heavy fields before the Mibo Testing node (a Set or Code node trimming `data`, `image`, `body`, etc. is usually enough).
- Split the workflow so heavy nodes run in a sub-workflow that is not traced.
- Check `_miboTrace.trace.payloadSize` in the node output. Near the limit, `_miboTrace.recommendations` also contains a `payload_size` recommendation.

### Wrong node names in the trace

The trace uses the **n8n display name** of each node — the same string shown in the editor. If a Mibo `node_call` assertion does not match, it is almost always because the node was renamed in the editor and the assertion still references the old name.

Fixes:

- Open the workflow in n8n and confirm the exact display name of each node (case and spaces matter).
- Update the assertion in Mibo to match the current display name, or rename the node in n8n to match the assertion.
- Auto-utility nodes (`Sticky Note`, `No Op`, `Wait`, `Manual Trigger`, `Respond to Webhook`, the Mibo Testing node itself) are excluded by design and never appear in the trace.

### Plan limits (`AGENT_LIMIT_REACHED`, `TRACE_LIMIT_REACHED`)

> `Your plan has no free agent slot, so Mibo holds this trace as pending...`

Plan-limit rejections never stop your workflow, under either **On Error** setting. The node returns `_miboTrace.sent: false` with the message in `_miboTrace.error`, and the rest of the workflow, including the chat reply, completes.

When the agent limit is reached, Mibo holds the trace as pending. To receive traces:

- Archive an agent in Mibo or upgrade your plan.
- Set **Agent ID** on the node to route several workflows to one agent.

`TRACE_LIMIT_REACHED` means the monthly trace quota is used up. `UNVERIFIED_TRACE_LIMIT_REACHED` means the workspace must verify its email.

### API key issues

> `Mibo rejected the API key.`
> `The Mibo API key has expired.`
> `Mibo Testing API key is empty`
> `Could not determine the target agent.`

The node uses two different API keys and they are easy to mix up:

- **API Key** (required) — your **Mibo Testing** API key, from the Mibo dashboard under Settings → API Keys.
- **n8n API Key** (optional) — your **n8n** instance key, used to read the workflow structure.

Fixes:

- If you see "Mibo rejected the API key", the key does not exist or was revoked. You may have pasted the n8n key into the Mibo field, or the key was created before you verified your email. Create a new Mibo key and update the credential.
- If you see "The Mibo API key has expired", create a new key in Mibo and update the credential.
- If you see "Mibo Testing API key is empty", open the credential, paste the Mibo API key and save it.
- If you see "Could not determine the target agent", set **Agent ID** on the node, or scope the Mibo API key to a single agent in the dashboard. A workspace key normally resolves the agent from the workflow ID without either.
- If you see "The API key is restricted to specific agents", the **Agent ID** on the node is not one of the agents the key is allowed to use — update one of them so they match.
