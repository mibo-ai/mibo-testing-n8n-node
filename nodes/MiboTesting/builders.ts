import { randomUUID } from 'node:crypto';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { INTERMEDIATE_STEPS_NODE_TYPES } from './constants';
import { REDACTED_VALUE } from './redaction';
import type {
  CanonicalSpan,
  CanonicalTracePayload,
  MetadataFields,
  SpanSource,
  ToolCall,
  WorkflowConnections,
  WorkflowNode,
} from './types';
import { safeStringify } from './utils';

export function buildMetadata(
  workflowId: string,
  workflowName: string,
  timestamp: string,
  includeMetadata: boolean,
  metadataConfig: IDataObject,
  node: IExecuteFunctions,
): IDataObject {
  const metadata: IDataObject = {
    workflowId,
    workflowName,
    timestamp,
  };

  if (!includeMetadata) {
    return metadata;
  }

  const fields = metadataConfig.fields as MetadataFields | undefined;
  if (!fields) {
    return metadata;
  }

  if (fields.environment) {
    metadata.environment = fields.environment;
  }

  if (fields.version) {
    metadata.version = fields.version;
  }

  if (fields.additionalFields) {
    try {
      const additionalFields =
        typeof fields.additionalFields === 'string'
          ? JSON.parse(fields.additionalFields)
          : fields.additionalFields;
      Object.assign(metadata, additionalFields);
    } catch {
      throw new NodeOperationError(node.getNode(), 'Invalid JSON in Additional Fields', {
        description: 'Please ensure the Additional Fields contains valid JSON',
      });
    }
  }

  return metadata;
}

function resolveCapturedAncestor(
  nodeName: string,
  spanIdByNode: Record<string, string>,
  parentMap: Record<string, string | null>,
): string | null {
  const seen = new Set<string>([nodeName]);
  let current = parentMap[nodeName] ?? null;
  while (current && !seen.has(current)) {
    if (spanIdByNode[current]) return spanIdByNode[current];
    seen.add(current);
    current = parentMap[current] ?? null;
  }
  return null;
}

function buildSpan(
  source: SpanSource,
  spanIdByNode: Record<string, string>,
  parentMap: Record<string, string | null>,
  modelIdentities: ReadonlyMap<string, string>,
): CanonicalSpan {
  const spanId = spanIdByNode[source.nodeName];
  const parentSpanId = resolveCapturedAncestor(source.nodeName, spanIdByNode, parentMap);

  const attributes: Record<string, unknown> = {
    'n8n.node.type': source.type,
    'n8n.node.status': source.status,
  };

  if (source.parameters && Object.keys(source.parameters).length > 0) {
    attributes['n8n.node.parameters'] = safeStringify(source.parameters);
  }

  if (source.status === 'success' && source.items.length > 0) {
    // A branch node's output is one array per output, so the empty ones keep the chosen index.
    const output = source.branches ?? (source.items.length === 1 ? source.items[0] : source.items);
    attributes['n8n.node.output'] = safeStringify(output);
  }

  const model = modelIdentities.get(source.nodeName);
  if (model !== undefined) {
    attributes['gen_ai.operation.name'] = 'chat';
    attributes['gen_ai.request.model'] = model;
  }

  return {
    span_id: spanId,
    parent_span_id: parentSpanId,
    name: source.nodeName,
    attributes,
  };
}

function literalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // n8n marks an expression with a leading `=`.
  if (trimmed === '' || trimmed === REDACTED_VALUE || trimmed.startsWith('=')) return undefined;
  return trimmed;
}

function configuredModel(parameters: IDataObject | undefined): string | undefined {
  if (!parameters) return undefined;
  // The first present field decides. A present but unusable value must not fall through to another field.
  const field = parameters.model ?? parameters.modelName;
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    return literalString((field as IDataObject).value);
  }
  return literalString(field);
}

/**
 * The configured model of each language-model sub-node, keyed by node name. Wiring cannot
 * show which of several models ran, so every consumer that ran, sub-nodes and tools included, must resolve to exactly one
 * literal model. Otherwise the trace gets none, because a partial answer would let Mibo treat
 * model capture as complete.
 */
export function resolveModelIdentities(
  sources: SpanSource[],
  connections: WorkflowConnections,
): Map<string, string> {
  const modelsByConsumer = new Map<string, string[]>();
  for (const [modelName, outputs] of Object.entries(connections)) {
    for (const branch of outputs.ai_languageModel ?? []) {
      for (const edge of branch) {
        if (!edge?.node) continue;
        modelsByConsumer.set(edge.node, [...(modelsByConsumer.get(edge.node) ?? []), modelName]);
      }
    }
  }

  const sourceByName = new Map(sources.map((source) => [source.nodeName, source]));
  const identities = new Map<string, string>();
  for (const [consumerName, modelNames] of modelsByConsumer) {
    const consumer = sourceByName.get(consumerName);
    // A consumer outside the sources is an AI tool: it may have run, so its models cannot be ruled out.
    if (consumer === undefined) return new Map();
    if (consumer.status !== 'success') continue;
    // A sub-node never has output, so it counts when it ran. A main-graph consumer counts when it captured output.
    const isSubNode = Object.keys(connections[consumerName] ?? {}).some((type) =>
      type.startsWith('ai_'),
    );
    if (consumer.items.length === 0 && !isSubNode) continue;
    const modelSource = sourceByName.get(modelNames[0]);
    // A model that did not run (its agent had pinned data) has no identity to report.
    const model =
      modelNames.length === 1 && modelSource?.status === 'success'
        ? configuredModel(modelSource.parameters)
        : undefined;
    if (model === undefined) return new Map();
    identities.set(modelNames[0], model);
  }
  // Mibo records one model per trace, so consumers on different models would make it depend on span order.
  if (new Set(identities.values()).size > 1) return new Map();
  return identities;
}

export function resolveHttpResponseStatus(
  workflowNodes: WorkflowNode[],
  parentMap: Record<string, string | null>,
  miboNodeName: string,
): number | undefined {
  const nodesByName = new Map(workflowNodes.map((node) => [node.name, node]));
  const seen = new Set<string>([miboNodeName]);
  let current = parentMap[miboNodeName] ?? null;
  let responseNode: WorkflowNode | undefined;
  let responseWebhookFound = false;

  while (current && !seen.has(current)) {
    seen.add(current);
    const node = nodesByName.get(current);
    if (node?.type === 'n8n-nodes-base.respondToWebhook' && !responseNode) {
      responseNode = node;
    }
    if (
      node?.type === 'n8n-nodes-base.webhook' &&
      node.parameters?.responseMode === 'responseNode'
    ) {
      responseWebhookFound = true;
    }
    current = parentMap[current] ?? null;
  }

  if (!responseNode || !responseWebhookFound) return undefined;

  const options = responseNode.parameters?.options;
  if (!options || typeof options !== 'object' || Array.isArray(options)) return 200;

  const responseCode = (options as IDataObject).responseCode;
  if (responseCode === undefined) return 200;
  if (
    typeof responseCode !== 'number' ||
    !Number.isInteger(responseCode) ||
    responseCode < 100 ||
    responseCode > 599
  ) {
    return undefined;
  }
  return responseCode;
}

/**
 * Resolve a tool call's arguments, working around n8n issue #23501 where `toolInput`
 * can be empty while the real args live in `messageLog[].tool_calls[].args`.
 */
function resolveToolArguments(action: IDataObject): unknown {
  const toolInput = action.toolInput;
  if (toolInput && typeof toolInput === 'object' && Object.keys(toolInput).length > 0) {
    return toolInput;
  }

  const messageLog = action.messageLog;
  if (Array.isArray(messageLog)) {
    const toolCallId = action.toolCallId;
    for (const message of messageLog) {
      const toolCalls = (message as IDataObject)?.tool_calls;
      if (!Array.isArray(toolCalls)) continue;
      const match = toolCalls.find((tc) => (tc as IDataObject)?.id === toolCallId) ?? toolCalls[0];
      const args = (match as IDataObject)?.args;
      if (args && typeof args === 'object' && Object.keys(args).length > 0) {
        return args;
      }
    }
  }

  return undefined;
}

/** A step without an observation has no result. A string is kept as written. */
function resolveToolResult(observation: unknown): string | undefined {
  if (observation === undefined || observation === null || observation === '') return undefined;
  return typeof observation === 'string' ? observation : safeStringify(observation);
}

/**
 * Recover the tools each agent actually invoked from its `intermediateSteps` output.
 * Only captured (success) sources carry output; nodes without `intermediateSteps`
 * yield nothing. The agent must have "Return Intermediate Steps" enabled.
 */
export function extractToolCalls(sources: SpanSource[]): ToolCall[] {
  const calls: ToolCall[] = [];
  // Downstream nodes such as Merge, Loop Over Items or Set pass an agent's
  // `intermediateSteps` along unchanged. Agent nodes are read first, with every run kept,
  // and a copy elsewhere is recognised by identical steps. Steps no agent in this
  // workflow produced, such as those of a sub-workflow agent, still count.
  const isOwner = (source: SpanSource) => INTERMEDIATE_STEPS_NODE_TYPES.includes(source.type);
  const agentRuns = new Set<string>();
  for (const source of sources) {
    if (source.status !== 'success' || !isOwner(source)) continue;
    for (const item of source.items) {
      if (Array.isArray(item.intermediateSteps))
        agentRuns.add(safeStringify(item.intermediateSteps));
    }
  }
  for (const source of sources) {
    if (source.status !== 'success') continue;
    const owner = isOwner(source);
    for (const item of source.items) {
      const steps = item.intermediateSteps;
      if (!Array.isArray(steps)) continue;
      if (!owner && agentRuns.has(safeStringify(steps))) continue;
      for (const step of steps) {
        const action = (step as IDataObject)?.action as IDataObject | undefined;
        const tool = action?.tool;
        if (typeof tool !== 'string' || tool.length === 0) continue;
        calls.push({
          name: tool,
          arguments: action ? resolveToolArguments(action) : undefined,
          result: resolveToolResult((step as IDataObject).observation),
          agentNodeName: source.nodeName,
        });
      }
    }
  }
  return calls;
}

export function buildCanonicalTracePayload(
  sources: SpanSource[],
  workflowId: string,
  metadata: IDataObject,
  platformId: string,
  parentMap: Record<string, string | null>,
  toolCalls: ToolCall[] = [],
  httpResponseStatus?: number,
  modelIdentities: ReadonlyMap<string, string> = new Map(),
): CanonicalTracePayload {
  const spanIdByNode: Record<string, string> = Object.create(null);
  for (const s of sources) {
    spanIdByNode[s.nodeName] = randomUUID();
  }

  const spans = sources.map((s) => buildSpan(s, spanIdByNode, parentMap, modelIdentities));

  if (httpResponseStatus !== undefined) {
    const rootSpan = spans.find((span) => span.parent_span_id === null);
    if (rootSpan) rootSpan.attributes['http.response.status_code'] = httpResponseStatus;
  }

  // Real tool invocations become child spans of their agent so the consumer
  // evaluates them via expected_tool_calls (gen_ai.tool.name + parent_span_id).
  for (const call of toolCalls) {
    const attributes: Record<string, unknown> = { 'gen_ai.tool.name': call.name };
    if (call.arguments !== undefined) {
      attributes['gen_ai.tool.call.arguments'] = safeStringify(call.arguments);
    }
    if (call.result !== undefined) attributes['gen_ai.tool.call.result'] = call.result;
    spans.push({
      span_id: randomUUID(),
      parent_span_id: spanIdByNode[call.agentNodeName] ?? null,
      name: call.name,
      attributes,
    });
  }

  const payload: CanonicalTracePayload = {
    spans,
    externalMetadata: { workflowId },
    metadata,
  };

  if (platformId) {
    payload.platformId = platformId;
  }

  return payload;
}
