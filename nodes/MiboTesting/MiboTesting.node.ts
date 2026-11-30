import type {
  IDataObject,
  IExecuteFunctions,
  INodeExecutionData,
  INodeType,
  INodeTypeDescription,
  JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import {
  buildCanonicalTracePayload,
  resolveModelIdentities,
  buildMetadata,
  extractToolCalls,
  resolveHttpResponseStatus,
} from './builders';
import {
  AUTO_EXCLUDED_NODE_TYPES,
  BRANCH_OUTPUT_NODE_TYPES,
  DEFAULT_SERVER_URL,
  DEFAULT_TIMEOUT_SECONDS,
  DOCS_URL,
  INTERMEDIATE_STEPS_NODE_TYPES,
  MAX_PAYLOAD_SIZE_MB,
  MIBO_APP_URL,
} from './constants';
import {
  calculatePayloadSize,
  formatBytes,
  getPayloadSizeWarning,
  isPlanLimitError,
  isSetupError,
  parseErrorResponse,
  sendTrace,
  traceIdHeader,
} from './mibo-client';
import { buildRedactionPolicy, redactCapture } from './redaction';
import type { NodeOptions, SpanSource } from './types';
import {
  agentsMissingIntermediateSteps,
  buildParentMap,
  buildSubNodeNames,
  buildToolNodeNames,
  findRequestIdInData,
  isValidUUID,
  resolveMiboApiUrl,
  resolveWorkflow,
} from './utils';

const MAX_BRANCHES = 64;

type ItemsProxy = ReturnType<IExecuteFunctions['getWorkflowDataProxy']>;

// `$items(name)` returns only the last run, so a node that ran several times (an agent
// inside Loop Over Items) is read run by run until n8n reports the run missing.
function readAllRuns(proxy: ItemsProxy, nodeName: string): INodeExecutionData[] {
  const all: INodeExecutionData[] = [];
  for (let runIndex = 0; ; runIndex++) {
    try {
      all.push(...proxy.$items(nodeName, 0, runIndex));
    } catch {
      return all;
    }
  }
}

// IF, Switch and Filter put items on one output index (IF true is 0, false is 1) and leave
// the others as empty arrays. A node that ran therefore has run data on output 0 even when it
// holds no items. n8n throws only when the node has no run data.
// Text Classifier and Sentiment Analysis answer with the output index an item left on, so the
// items are read per output. n8n throws once the index passes the last output.
function readBranches(proxy: ItemsProxy, nodeName: string): INodeExecutionData[][] {
  const branches: INodeExecutionData[][] = [];
  for (let outputIndex = 0; outputIndex < MAX_BRANCHES; outputIndex++) {
    try {
      // The last run, like every other node: a classifier inside a loop reports its final iteration.
      branches.push(proxy.$items(nodeName, outputIndex) ?? []);
    } catch {
      break;
    }
  }
  return branches;
}

// A sub-node has run data only when it ran for its parent. A pinned parent never calls it.
function subNodeRan(proxy: ItemsProxy, nodeName: string): boolean {
  try {
    return proxy.$(nodeName).isExecuted !== false;
  } catch {
    return true;
  }
}

function nodeHasRunData(proxy: ItemsProxy, nodeName: string): boolean {
  try {
    proxy.$items(nodeName, 0, 0);
    return true;
  } catch {
    return false;
  }
}

export class MiboTesting implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Mibo Testing',
    name: 'miboTesting',
    icon: {
      light: 'file:mibo-testing.svg',
      dark: 'file:mibo-testing-dark.svg',
    },
    group: ['output'],
    version: 1,
    description:
      'Capture every executed workflow node and send a canonical trace to Mibo Testing for semantic and procedural testing',
    defaults: {
      name: 'Mibo Testing',
    },
    subtitle: 'Capture workflow trace',
    usableAsTool: true,
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    hints: [
      {
        message: 'Trace sent successfully to Mibo. Access it at https://app.mibo-ai.com.',
        location: 'outputPane',
        whenToDisplay: 'afterExecution',
      },
    ],
    credentials: [
      {
        name: 'miboTestingApi',
        required: true,
      },
    ],
    properties: [
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        options: [
          {
            name: 'Capture Trace',
            value: 'captureTrace',
            description: 'Capture the executed workflow and send one trace to Mibo Testing',
            action: 'Capture workflow trace',
          },
        ],
        default: 'captureTrace',
      },
      {
        displayName: 'Agent ID',
        name: 'platformId',
        type: 'string',
        default: '',
        description:
          'The unique identifier for your agent in Mibo Testing (UUID format). Leave empty if the API key is already scoped to a single agent.',
        placeholder: 'e.g. 550e8400-e29b-41d4-a716-446655440000',
      },
      {
        displayName: 'Request ID Override',
        name: 'requestId',
        type: 'string',
        default: '',
        description:
          'Optionally override the x-request-ID used to correlate this trace. By default the node finds x-request-ID in incoming webhook headers, then falls back to the n8n execution ID. Mibo keeps one trace per request ID, so use a value that is unique per execution.',
        placeholder: 'e.g. custom-request-ID',
      },
      {
        displayName: 'Include Metadata',
        name: 'includeMetadata',
        type: 'boolean',
        noDataExpression: true,
        default: false,
        description: 'Whether to include additional metadata with the trace',
      },
      {
        displayName:
          'Captured trace data is sent to the hosted Mibo Testing service for storage and evaluation.',
        name: 'hostedDataProcessingNotice',
        type: 'notice',
        default: '',
      },
      {
        displayName: 'Automatic Sensitive Data Protection',
        name: 'automaticRedaction',
        type: 'boolean',
        noDataExpression: true,
        default: true,
        description:
          'Whether to hide common sensitive values and safe secret-name patterns such as passwords, API keys, tokens, and cookies before sending the trace',
        hint: 'Enabled by default. Hides common secrets before the trace leaves n8n.',
      },
      {
        displayName: 'Mask Personal Data',
        name: 'piiMasking',
        type: 'boolean',
        noDataExpression: true,
        default: true,
        description:
          'Whether to mask email addresses, payment card numbers, and phone numbers before sending the trace. Phones are masked with a + country code, in US layouts, in Spain, Argentina, Mexico and Brazil local layouts, and as WhatsApp IDs; bare digits are masked only under phone-named keys such as phone or wa_id, and under from or recipient_id when the value is 11 to 15 digits. Turn off only if you need raw values and accept that personal data is stored in Mibo Testing.',
        hint: 'Enabled by default, including for existing workflows. Masks values as [email], [phone], and [card].',
      },
      {
        displayName: 'Custom Sensitive Data Protection',
        name: 'manualRedaction',
        type: 'boolean',
        noDataExpression: true,
        default: false,
        description:
          'Whether to hide values matching your custom field paths before sending the trace',
        hint: 'Use this for domain-specific fields such as email or customer ID. Paths use deep search.',
      },
      {
        displayName: 'Fields to Protect',
        name: 'redactionFields',
        type: 'fixedCollection',
        typeOptions: {
          multipleValues: true,
        },
        default: {},
        displayOptions: {
          show: {
            manualRedaction: [true],
          },
        },
        options: [
          {
            displayName: 'Field Paths',
            name: 'fieldPaths',
            values: [
              {
                displayName: 'Path',
                name: 'path',
                type: 'string',
                default: '',
                required: true,
                description:
                  "A dot-separated path for a deep search, not a single picked field. Every matching path is hidden; use '*' for one object or array level, such as 'customer.email' or 'customers.*.email'.",
                hint: "Examples: 'email', 'customer.email', or 'customers.*.email'. Every matching occurrence is protected.",
                placeholder: 'e.g. customer.email',
              },
            ],
          },
        ],
      },
      {
        displayName: 'Metadata',
        name: 'metadata',
        type: 'fixedCollection',
        typeOptions: {
          multipleValues: false,
        },
        default: {},
        displayOptions: {
          show: {
            includeMetadata: [true],
          },
        },
        options: [
          {
            displayName: 'Fields',
            name: 'fields',
            values: [
              {
                displayName: 'Environment',
                name: 'environment',
                type: 'string',
                default: 'production',
                description: 'The environment where the workflow is running',
              },
              {
                displayName: 'Version',
                name: 'version',
                type: 'string',
                default: '1.0.0',
                description: 'The version of your workflow or application',
              },
              {
                displayName: 'Additional Fields',
                name: 'additionalFields',
                type: 'json',
                default: '{}',
                description: 'Any additional metadata fields (JSON format)',
                placeholder: '{"team": "backend", "feature": "user-auth"}',
              },
            ],
          },
        ],
      },
      {
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add Option',
        default: {},
        options: [
          {
            displayName: 'Include Input Data in Output',
            name: 'includeInputData',
            type: 'boolean',
            default: false,
            description:
              'Whether to include the original input fields alongside the Mibo trace summary',
          },
          {
            displayName: 'Timeout (Seconds)',
            name: 'timeout',
            type: 'number',
            default: DEFAULT_TIMEOUT_SECONDS,
            description: 'Maximum time in seconds to wait for the Mibo Testing server to respond',
          },
        ],
      },
    ],
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    if (!this.continueOnFail()) return runExecute.call(this);

    try {
      return await runExecute.call(this);
    } catch (error: unknown) {
      // Tracing is observability: when the user chose Continue, no Mibo failure may stop the workflow.
      return notSentOutput.call(
        this,
        error instanceof Error ? error.message : parseErrorResponse(error),
      );
    }
  }
}

function notSentOutput(this: IExecuteFunctions, message: string): INodeExecutionData[][] {
  const items = this.getInputData();
  const traceInfo: IDataObject = {
    sent: false,
    error: message,
    timestamp: new Date().toISOString(),
  };
  const options = this.getNodeParameter('options', 0, {}) as NodeOptions;
  if (options.includeInputData) {
    return [
      items.map((item, i) => ({
        json: { ...item.json, _miboTrace: traceInfo },
        pairedItem: { item: i },
      })),
    ];
  }
  return [
    [
      {
        json: { _miboTrace: traceInfo },
        pairedItem: items.map((_, item) => ({ item })),
      },
    ],
  ];
}

// A failing expression must not silently route the trace to the key's default agent.
function resolvePlatformId(this: IExecuteFunctions): string {
  let value: unknown;
  try {
    value = this.getNodeParameter('platformId', 0);
  } catch (error) {
    throw new NodeOperationError(this.getNode(), 'Agent ID could not be resolved', {
      description: `The Agent ID expression failed: ${error instanceof Error ? error.message : 'unknown error'}. Fix the expression or enter the Agent ID directly.`,
    });
  }
  if (typeof value !== 'string') {
    throw new NodeOperationError(this.getNode(), 'Agent ID could not be resolved', {
      description:
        'The Agent ID must resolve to text. Fix the expression or enter the Agent ID directly.',
    });
  }
  return value;
}

async function runExecute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
  const items = this.getInputData();
  const returnData: INodeExecutionData[] = [];
  const aggregatePairedItems = items.map((_, item) => ({ item }));

  const credentials = await this.getCredentials('miboTestingApi');
  if (!String(credentials.apiKey ?? '').trim()) {
    throw new NodeOperationError(this.getNode(), 'Mibo Testing API key is empty', {
      description:
        'Open the Mibo Testing credential and paste the API key from your Mibo workspace settings.',
    });
  }
  const serverUrl = resolveMiboApiUrl(this, credentials.miboUrl);
  const workflowData = this.getWorkflow();
  const workflowId = workflowData.id || 'unknown';
  const workflowName = workflowData.name || 'Unnamed Workflow';

  const { nodes: workflowNodes, connections } = await resolveWorkflow(
    this,
    credentials,
    workflowId,
    items,
  );

  const platformId = resolvePlatformId.call(this);
  const includeMetadata = this.getNodeParameter('includeMetadata', 0, false) as boolean;
  const automaticRedaction = this.getNodeParameter('automaticRedaction', 0, true) as boolean;
  const piiMasking = this.getNodeParameter('piiMasking', 0, true) as boolean;
  const manualRedaction = this.getNodeParameter('manualRedaction', 0, false) as boolean;
  const redactionFields = this.getNodeParameter('redactionFields', 0, {}) as IDataObject;
  const options = this.getNodeParameter('options', 0, {}) as NodeOptions;
  const includeInputData = Boolean(options.includeInputData);

  let redactionPolicy;
  try {
    redactionPolicy = buildRedactionPolicy(
      automaticRedaction,
      manualRedaction,
      redactionFields,
      piiMasking,
    );
  } catch (error) {
    throw new NodeOperationError(this.getNode(), 'Invalid redaction field path', {
      description: error instanceof Error ? error.message : 'Use dot-separated field paths.',
    });
  }

  if (platformId && !isValidUUID(platformId)) {
    throw new NodeOperationError(this.getNode(), 'Agent ID must be a valid UUID', {
      description:
        'The Agent ID must be in UUID format (e.g., 550e8400-e29b-41d4-a716-446655440000)',
    });
  }

  const timestamp = new Date().toISOString();
  const metadataConfig = includeMetadata
    ? (this.getNodeParameter('metadata', 0, {}) as IDataObject)
    : {};

  const metadata = buildMetadata(
    workflowId,
    workflowName,
    timestamp,
    includeMetadata,
    metadataConfig,
    this,
  );

  const proxy = this.getWorkflowDataProxy(0);
  // Excluded from node spans: the Mibo Testing node itself, and AI tools (a tool is not
  // a node — it appears only as a real tool-call from intermediateSteps). Model/memory
  // sub-nodes stay as output-less spans.
  const selfNodeName = this.getNode().name;
  const subNodeNames = buildSubNodeNames(connections);
  const toolNodeNames = buildToolNodeNames(connections);
  const capturedNodes = workflowNodes.filter(
    (n) =>
      n.name !== selfNodeName &&
      !toolNodeNames.has(n.name) &&
      !AUTO_EXCLUDED_NODE_TYPES.includes(n.type),
  );
  const sources: SpanSource[] = [];
  const nodesNotExecuted: string[] = [];
  let extractedRequestId: string | undefined;

  for (const item of items) {
    extractedRequestId = findRequestIdInData(item.json as IDataObject);
    if (extractedRequestId) break;
  }

  for (const wfNode of capturedNodes) {
    const nodeName = wfNode.name;
    const type = wfNode.type || 'unknown';
    const parameters =
      wfNode.parameters && Object.keys(wfNode.parameters).length > 0
        ? wfNode.parameters
        : undefined;

    const isSubNode = subNodeNames.has(nodeName);

    let captured = false;
    // Sub-nodes never expose output via $items — skip the lookup, emit them below.
    if (!isSubNode) {
      try {
        const branchItems = BRANCH_OUTPUT_NODE_TYPES.includes(type)
          ? readBranches(proxy, nodeName)
          : [];
        const nodeItems = branchItems.length
          ? branchItems.flat()
          : INTERMEDIATE_STEPS_NODE_TYPES.includes(type)
            ? readAllRuns(proxy, nodeName)
            : proxy.$items(nodeName);
        if (nodeItems && nodeItems.length > 0) {
          const itemsJson: IDataObject[] = [];
          for (const ni of nodeItems) {
            const itemJson = ni.json as IDataObject;
            itemsJson.push(itemJson);
            if (!extractedRequestId) {
              extractedRequestId = findRequestIdInData(itemJson);
            }
          }
          sources.push({
            nodeName,
            type,
            status: 'success',
            items: itemsJson,
            ...(branchItems.length > 0 && {
              branches: branchItems.map((branch) => branch.map((ni) => ni.json as IDataObject)),
            }),
            parameters,
          });
          captured = true;
        }
      } catch {
        // node not reachable in this execution branch — fall through below
      }
      if (!captured && nodeHasRunData(proxy, nodeName)) {
        sources.push({ nodeName, type, status: 'success', items: [], parameters });
        captured = true;
      }
    }

    if (!captured) {
      if (isSubNode) {
        // Ran inside its parent: success, no output, not an alarm. When the parent never ran
        // (pinned data), the sub-node did not either.
        sources.push({
          nodeName,
          type,
          status: subNodeRan(proxy, nodeName) ? 'success' : 'skipped',
          items: [],
          parameters,
        });
      } else {
        nodesNotExecuted.push(nodeName);
        sources.push({ nodeName, type, status: 'skipped', items: [], parameters });
      }
    }
  }

  if (sources.filter((s) => s.items.length > 0).length === 0) {
    throw new NodeOperationError(this.getNode(), 'No executed nodes were captured', {
      description: `None of the workflow nodes had executed data when this node ran. Make sure the Mibo Testing node runs after the steps you want to capture. See ${DOCS_URL}.`,
    });
  }

  const manualRequestId = this.getNodeParameter('requestId', 0, '') as string;
  const requestId = manualRequestId || extractedRequestId || this.getExecutionId() || undefined;
  const requestIdSource = manualRequestId
    ? 'manualOverride'
    : extractedRequestId
      ? 'x-request-id'
      : 'executionId';

  // Capture, redaction and payload building run on third-party data. An unexpected failure there
  // must not break the workflow, and nothing is sent: an unredacted payload never leaves the node.
  let prepared;
  try {
    prepared = (() => {
      const {
        sources: redactedSources,
        metadata: redactedMetadata,
        summary,
      } = redactCapture(sources, metadata, redactionPolicy);

      const parentMap = buildParentMap(connections);
      const toolCalls = extractToolCalls(redactedSources);
      const httpResponseStatus = resolveHttpResponseStatus(workflowNodes, parentMap, selfNodeName);

      const buildPayload = (calls: typeof toolCalls) =>
        buildCanonicalTracePayload(
          redactedSources,
          workflowId,
          redactedMetadata,
          platformId,
          parentMap,
          calls,
          httpResponseStatus,
          resolveModelIdentities(redactedSources, connections),
        );
      let tracePayload = buildPayload(toolCalls);
      // A tool result repeats text the agent output already carries, so a large result can push an
      // otherwise acceptable trace over the size limit. The results are dropped before the trace is.
      if (calculatePayloadSize(tracePayload) > MAX_PAYLOAD_SIZE_MB * 1024 * 1024) {
        tracePayload = buildPayload(
          toolCalls.map(({ name, arguments: args, agentNodeName }) => ({
            name,
            arguments: args,
            agentNodeName,
          })),
        );
      }

      return { redactedSources, summary, toolCalls, tracePayload };
    })();
  } catch {
    return notSentOutput.call(this, 'The trace could not be prepared, so nothing was sent.');
  }
  const { redactedSources, summary, toolCalls, tracePayload } = prepared;

  // Agents that have tools wired but won't expose them (returnIntermediateSteps off).
  // Distinct from an agent that simply didn't call a tool this run.
  const agentsNeedingSteps = agentsMissingIntermediateSteps(connections, workflowNodes);

  const timeout = (options.timeout || DEFAULT_TIMEOUT_SECONDS) * 1000;

  const payloadSize = calculatePayloadSize(tracePayload);
  const payloadSizeFormatted = formatBytes(payloadSize);
  const payloadWarning = getPayloadSizeWarning(payloadSize);

  try {
    const response = await sendTrace(
      this,
      serverUrl,
      credentials.apiKey as string,
      tracePayload,
      timeout,
      requestId,
    );

    const recommendations: IDataObject[] = [];

    if (nodesNotExecuted.length > 0) {
      recommendations.push({
        code: 'nodes_not_executed',
        message:
          'Review these nodes if you expected them to run. n8n exposed no output for this execution.',
        nodes: nodesNotExecuted,
      });
    }

    if (agentsNeedingSteps.length > 0) {
      recommendations.push({
        code: 'enable_intermediate_steps',
        message:
          "Turn on 'Return Intermediate Steps' on these agent nodes so Mibo can capture tool calls.",
        nodes: agentsNeedingSteps,
      });
    }

    if (payloadWarning) {
      recommendations.push({
        code: 'payload_size',
        message: payloadWarning,
      });
    }

    const traceInfo: IDataObject = {
      sent: true,
      traceId: traceIdHeader(response),
      platformId: platformId || 'resolved-from-api-key',
      requestId: requestId || null,
      requestIdSource,
      timestamp,
      trace: {
        spansSent: tracePayload.spans.length,
        toolCallsSent: toolCalls.length,
        payloadSize: payloadSizeFormatted,
        nodes: redactedSources.map((source) => ({
          name: source.nodeName,
          status: source.status,
          itemsCaptured: source.items.length,
        })),
      },
      redaction: summary as unknown as IDataObject,
      recommendations,
    };
    // The app URL points at the default Mibo, so it is wrong for any other API URL.
    if (serverUrl === DEFAULT_SERVER_URL) traceInfo.miboUrl = MIBO_APP_URL;

    if (includeInputData) {
      for (let i = 0; i < items.length; i++) {
        returnData.push({
          json: {
            ...items[i].json,
            _miboTrace: traceInfo,
          },
          pairedItem: { item: i },
        });
      }
    } else {
      returnData.push({
        json: {
          _miboTrace: traceInfo,
        },
        pairedItem: aggregatePairedItems,
      });
    }
  } catch (error: unknown) {
    const errorMessage = parseErrorResponse(error);
    // A plan limit is a billing state and an outage of Mibo is not the user's fault: neither may break the
    // workflow under any On Error setting. Only a setup mistake (rejected key, bad Agent ID) throws.
    if (isPlanLimitError(error) || !isSetupError(error))
      return notSentOutput.call(this, errorMessage);
    const isPayloadTooLarge = errorMessage.toLowerCase().includes('too large');
    throw new NodeApiError(this.getNode(), error as JsonObject, {
      message: `Failed to send trace to Mibo Testing: ${errorMessage}`,
      description: isPayloadTooLarge
        ? 'Try excluding nodes with large outputs (files, images, etc.) or reducing payload-heavy parameters.'
        : 'Check your Mibo Testing API Key (the first field in the credentials). This is NOT the n8n API Key.',
    });
  }

  return [returnData];
}
