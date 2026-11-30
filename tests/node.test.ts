import type { IDataObject, IExecuteFunctions, INode, INodeExecutionData } from 'n8n-workflow';

import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_PAYLOAD_SIZE_BYTES } from '../nodes/MiboTesting/constants';
import { MiboTesting } from '../nodes/MiboTesting/MiboTesting.node';
import type { CanonicalTracePayload } from '../nodes/MiboTesting/types';

vi.mock('../nodes/MiboTesting/mibo-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nodes/MiboTesting/mibo-client')>();
  return {
    ...actual,
    sendTrace: vi.fn(),
  };
});

vi.mock('../nodes/MiboTesting/redaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nodes/MiboTesting/redaction')>();
  return { ...actual, redactCapture: vi.fn(actual.redactCapture) };
});

import { sendTrace } from '../nodes/MiboTesting/mibo-client';
import { redactCapture } from '../nodes/MiboTesting/redaction';
const mockSendTrace = vi.mocked(sendTrace);

interface MockOverrides {
  continueOnFail?: boolean;
  credentials?: Record<string, unknown>;
  executionId?: string;
  inputItems?: INodeExecutionData[];
  itemsProxy?: Record<string, IDataObject[]>;
  params?: Record<string, unknown>;
  /** Per-run items for nodes that ran more than once; takes precedence over itemsProxy. */
  runsProxy?: Record<string, IDataObject[][]>;
  // Items per output index of a node's first run; IF false is [[], [item]].
  outputsProxy?: Record<string, IDataObject[][]>;
  /** Sub-nodes n8n holds no run data for, as when their parent had pinned data. */
  notExecuted?: string[];
  workflowResponse?: { nodes: unknown[]; connections?: Record<string, unknown> };
}

const DEFAULT_WORKFLOW_NODES = [
  { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} },
  {
    name: 'HTTP Request',
    type: 'n8n-nodes-base.httpRequest',
    parameters: { url: 'https://example.com', method: 'GET' },
  },
  { name: 'AI Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: {} },
  {
    name: 'Google Gemini Chat Model',
    type: '@n8n/n8n-nodes-langchain.lmChatGoogleGemini',
    parameters: {},
  },
  { name: 'Date & Time', type: 'n8n-nodes-base.dateTime', parameters: {} },
  { name: 'Sticky Note', type: 'n8n-nodes-base.stickyNote', parameters: {} },
  {
    name: 'Mibo Testing',
    type: '@mibo-ai/n8n-nodes-mibo-testing.miboTesting',
    parameters: {},
  },
];

const DEFAULT_CONNECTIONS = {
  Webhook: { main: [[{ node: 'HTTP Request' }]] },
  'HTTP Request': { main: [[{ node: 'AI Agent' }]] },
  'AI Agent': { main: [[{ node: 'Mibo Testing' }]] },
  // AI sub-nodes feed the Agent via non-main connection types.
  'Google Gemini Chat Model': { ai_languageModel: [[{ node: 'AI Agent' }]] },
  'Date & Time': { ai_tool: [[{ node: 'AI Agent' }]] },
};

const DEFAULT_ITEMS_PROXY: Record<string, IDataObject[]> = {
  Webhook: [{ headers: { 'content-type': 'application/json' }, body: 'hi' }],
  'HTTP Request': [{ response: 'ok' }],
  'AI Agent': [{ output: 'response text' }],
};

function createMockExecuteFunctions(overrides: MockOverrides = {}) {
  const inputItems: INodeExecutionData[] = overrides.inputItems || [
    { json: { message: 'hello' } },
  ];

  const nodeParams: Record<string, unknown> = {
    requestId: '',
    platformId: '',
    includeMetadata: false,
    metadata: {},
    automaticRedaction: true,
    manualRedaction: false,
    redactionFields: {},
    options: {},
    ...overrides.params,
  };

  const itemsProxy: Record<string, IDataObject[]> = overrides.itemsProxy || DEFAULT_ITEMS_PROXY;

  const credentials = overrides.credentials || {
    apiKey: 'test-api-key',
    n8nApiKey: 'fake-n8n-key',
    n8nBaseUrl: 'http://localhost:5678/api/v1',
  };

  const workflowResponse = overrides.workflowResponse || {
    nodes: DEFAULT_WORKFLOW_NODES,
    connections: DEFAULT_CONNECTIONS,
  };

  const httpRequest = vi.fn<(opts?: unknown) => Promise<typeof workflowResponse>>(async () => workflowResponse);

  const mock = {
    getInputData: vi.fn(() => inputItems),
    getExecutionId: vi.fn(() => overrides.executionId ?? 'exec-1'),
    getNode: vi.fn(() => ({ name: 'Mibo Testing' }) as INode),
    getNodeParameter: vi.fn((name: string, _itemIndex?: number, fallback?: unknown) => {
      // Like n8n, a parameter a saved workflow never stored resolves to the caller's fallback.
      const value = name in nodeParams ? nodeParams[name] : fallback;
      if (value instanceof Error) throw value;
      return value;
    }),
    getCredentials: vi.fn(async () => credentials),
    getWorkflow: vi.fn(() => ({ id: 'wf-123', name: 'Test Workflow' })),
    getWorkflowDataProxy: vi.fn(() => ({
      $node: {},
      $: (name: string) => ({ isExecuted: !overrides.notExecuted?.includes(name) }),
      $items: (nodeName: string, _outputIndex?: number, runIndex?: number) => {
        const runs = overrides.runsProxy?.[nodeName];
        if (runs) {
          // n8n returns the last run when no run index is given.
          const run = runs[runIndex ?? runs.length - 1];
          if (!run) throw new Error(`Run ${runIndex} of node ${nodeName} not found`);
          return run.map((json) => ({ json }));
        }
        const outputs = overrides.outputsProxy?.[nodeName];
        if (outputs) {
          const output = outputs[_outputIndex ?? 0];
          if (!output || (runIndex ?? 0) > 0) throw new Error(`Node ${nodeName} has no data`);
          return output.map((json) => ({ json }));
        }
        const items = itemsProxy[nodeName];
        if (!items || (runIndex ?? 0) > 0) throw new Error(`Node ${nodeName} not found`);
        return items.map((json) => ({ json }));
      },
    })),
    continueOnFail: vi.fn(() => overrides.continueOnFail || false),
    helpers: {
      httpRequest,
    },
  };

  return { mock: mock as unknown as IExecuteFunctions, httpRequest };
}

describe('MiboTesting.execute', () => {
  const node = new MiboTesting();

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendTrace.mockResolvedValue({ headers: { 'x-mibo-trace-id': 'trace-id-123' } });
  });

  describe('canonical trace emission', () => {
    it('emits one span per executed main node with display names and wired parents', async () => {
      const { mock } = createMockExecuteFunctions();
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const byName = Object.fromEntries(payload.spans.map((s) => [s.name, s]));
      // Sticky Note (excluded type), Mibo Testing (self) and Date & Time (a tool, not a
      // node) are gone; the three main nodes plus the language model remain.
      expect(byName['Sticky Note']).toBeUndefined();
      expect(byName['Mibo Testing']).toBeUndefined();

      expect(byName.Webhook.parent_span_id).toBeNull();
      expect(byName['HTTP Request'].parent_span_id).toBe(byName.Webhook.span_id);
      expect(byName['AI Agent'].parent_span_id).toBe(byName['HTTP Request'].span_id);

      // The three reachable main nodes carry their captured output.
      expect(byName.Webhook.attributes['n8n.node.status']).toBe('success');
      expect(byName['HTTP Request'].attributes['n8n.node.status']).toBe('success');
      expect(byName['AI Agent'].attributes['n8n.node.status']).toBe('success');
    });

    it('emits the executed Respond to Webhook status on the root span', async () => {
      const workflowNodes = [
        {
          name: 'Webhook',
          type: 'n8n-nodes-base.webhook',
          parameters: { responseMode: 'responseNode' },
        },
        {
          name: 'Respond to Customer',
          type: 'n8n-nodes-base.respondToWebhook',
          parameters: { options: {} },
        },
        {
          name: 'Mibo Testing',
          type: '@mibo-ai/n8n-nodes-mibo-testing.miboTesting',
          parameters: {},
        },
      ];
      const connections = {
        Webhook: { main: [[{ node: 'Respond to Customer' }]] },
        'Respond to Customer': { main: [[{ node: 'Mibo Testing' }]] },
      };
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: workflowNodes, connections },
        itemsProxy: { Webhook: [{ body: 'hi' }] },
      });

      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const rootSpan = payload.spans.find((span) => span.parent_span_id === null);
      expect(rootSpan?.name).toBe('Webhook');
      expect(rootSpan?.attributes['http.response.status_code']).toBe(200);
    });

    it('emits the language model as an output-less span but never the tool as a node', async () => {
      const { mock } = createMockExecuteFunctions();
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const byName = Object.fromEntries(payload.spans.map((s) => [s.name, s]));

      // The model runs with the agent: kept as an output-less span nested under it.
      const gemini = byName['Google Gemini Chat Model'];
      expect(gemini.attributes['n8n.node.status']).toBe('success');
      expect(gemini.attributes['n8n.node.output']).toBeUndefined();
      expect(gemini.parent_span_id).toBe(byName['AI Agent'].span_id);

      // A tool is not a node: Date & Time never appears as a node span (only as a
      // real tool-call from intermediateSteps, which this run has none of).
      expect(byName['Date & Time']).toBeUndefined();
      expect(payload.spans.map((s) => s.name)).not.toContain('Mibo Testing');

      const summary = result[0][0].json._miboTrace as IDataObject;
      expect(summary.recommendations).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'nodes_not_executed' })]),
      );
    });

    it('sends the tool spans of every run of an agent that ran several times', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const run = (n: number): IDataObject[] => [
        {
          output: `done ${n}`,
          intermediateSteps: [{ action: { tool: `tool_${n}`, toolInput: { n } }, observation: 'x' }],
        },
      ];
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: { Webhook: [{ body: 'hi' }], 'HTTP Request': [{ ok: true }] },
        runsProxy: { 'AI Agent': [run(1), run(2), run(3)] },
      });
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolNames = payload.spans
        .map((s) => s.attributes['gen_ai.tool.name'])
        .filter((name) => name !== undefined);
      expect(toolNames).toEqual(['tool_1', 'tool_2', 'tool_3']);
      const summary = result[0][0].json._miboTrace as IDataObject;
      expect(summary.trace).toMatchObject({ toolCallsSent: 3 });
    });

    it('recovers real tool calls from the agent intermediateSteps as child spans', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                {
                  action: { tool: 'Date & Time', toolInput: { format: 'iso' } },
                  observation: '2026-06-15',
                },
              ],
            },
          ],
        },
      });
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const byName = Object.fromEntries(payload.spans.map((s) => [s.name, s]));

      // One child span per real invocation, carrying the GenAI tool attributes and
      // parented to the agent that called it.
      const toolSpan = payload.spans.find((s) => s.attributes['gen_ai.tool.name'] === 'Date & Time');
      expect(toolSpan).toBeDefined();
      expect(toolSpan?.parent_span_id).toBe(byName['AI Agent'].span_id);
      expect(toolSpan?.attributes['gen_ai.tool.call.arguments']).toBe('{"format":"iso"}');

      // Captured the real call, so no "enable intermediate steps" warning.
      const summary = result[0][0].json._miboTrace as IDataObject;
      expect(summary.trace).toMatchObject({ toolCallsSent: 1 });
      expect(summary.recommendations).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'enable_intermediate_steps' })]),
      );
    });

    it('recovers tool args from messageLog when toolInput is empty (real #23501 run)', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'Here is the date',
              intermediateSteps: [
                {
                  action: {
                    tool: 'Date_Time',
                    toolInput: {},
                    toolCallId: 'tc-1',
                    messageLog: [{ tool_calls: [{ id: 'tc-1', args: { id: 'tc-1' } }] }],
                  },
                  observation: '[{"currentDate":"2026-06-15"}]',
                },
              ],
            },
          ],
        },
      });
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const agentSpan = payload.spans.find((s) => s.name === 'AI Agent');
      // The tool name is n8n's sanitized 'Date_Time', not the node label 'Date & Time'.
      const toolSpan = payload.spans.find((s) => s.attributes['gen_ai.tool.name'] === 'Date_Time');
      expect(toolSpan).toBeDefined();
      expect(toolSpan?.parent_span_id).toBe(agentSpan?.span_id);
      expect(toolSpan?.attributes['gen_ai.tool.call.arguments']).toBe('{"id":"tc-1"}');

      const summary = result[0][0].json._miboTrace as IDataObject;
      expect(summary.trace).toMatchObject({ toolCallsSent: 1 });
      expect(summary.recommendations).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'enable_intermediate_steps' })]),
      );
    });

    it("warns when an agent has tools wired but 'Return Intermediate Steps' is off", async () => {
      // DEFAULT AI Agent has no returnIntermediateSteps and Date & Time wired as ai_tool.
      const { mock } = createMockExecuteFunctions();
      const result = await node.execute.call(mock);
      const summary = result[0][0].json._miboTrace as IDataObject;

      expect(summary.trace).toMatchObject({ toolCallsSent: 0 });
      expect(summary.recommendations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'enable_intermediate_steps',
            nodes: ['AI Agent'],
          }),
        ]),
      );
    });

    it('does not warn when intermediate steps are on but no tool was called', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
      });
      const result = await node.execute.call(mock);
      const summary = result[0][0].json._miboTrace as IDataObject;

      expect(summary.trace).toMatchObject({ toolCallsSent: 0 });
      expect(summary.recommendations).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'enable_intermediate_steps' })]),
      );
    });

    it.each([
      ['x-mibo-trace-id', 'trace-lowercase'],
      ['X-Mibo-Trace-Id', 'trace-mixed-case'],
    ])('returns the trace ID from the %s response header', async (header, traceId) => {
      const { mock, httpRequest } = createMockExecuteFunctions();
      const actual = await vi.importActual<typeof import('../nodes/MiboTesting/mibo-client')>(
        '../nodes/MiboTesting/mibo-client',
      );
      mockSendTrace.mockImplementationOnce(actual.sendTrace);
      httpRequest.mockImplementationOnce(async () => ({
        nodes: DEFAULT_WORKFLOW_NODES,
        connections: DEFAULT_CONNECTIONS,
      }));
      httpRequest.mockImplementationOnce(async (options: unknown) => {
        const request = options as { returnFullResponse?: boolean };
        return request.returnFullResponse ? { headers: { [header]: traceId }, body: {} } : {};
      });

      const result = await node.execute.call(mock);
      expect(result[0][0].json._miboTrace).toMatchObject({ traceId });
    });

    it('reports sent false when the response has no trace ID header', async () => {
      const { mock, httpRequest } = createMockExecuteFunctions();
      const actual = await vi.importActual<typeof import('../nodes/MiboTesting/mibo-client')>(
        '../nodes/MiboTesting/mibo-client',
      );
      mockSendTrace.mockImplementationOnce(actual.sendTrace);
      httpRequest.mockResolvedValueOnce({
        nodes: DEFAULT_WORKFLOW_NODES,
        connections: DEFAULT_CONNECTIONS,
      });
      httpRequest.mockResolvedValueOnce({ headers: {}, body: {} });

      const result = await node.execute.call(mock);
      expect(result[0][0].json._miboTrace).toMatchObject({ sent: false });
    });

    describe('Mibo API URL credential', () => {
      const run = async (credentials: Record<string, unknown>) => {
        const { mock } = createMockExecuteFunctions({ credentials });
        return { result: await node.execute.call(mock) };
      };

      it('uses the default URL when the credential has no value', async () => {
        await run({ apiKey: 'k', n8nApiKey: 'n', n8nBaseUrl: 'http://localhost:5678/api/v1' });
        expect(mockSendTrace.mock.calls[0][1]).toBe('https://api.mibo-ai.com');
        await run({ apiKey: 'k', n8nApiKey: 'n', n8nBaseUrl: 'http://localhost:5678/api/v1', miboUrl: '' });
        expect(mockSendTrace.mock.calls[1][1]).toBe('https://api.mibo-ai.com');
      });

      it('sends to a custom URL without a trailing slash and omits the app link', async () => {
        const { result } = await run({
          apiKey: 'k',
          n8nApiKey: 'n',
          n8nBaseUrl: 'http://localhost:5678/api/v1',
          miboUrl: ' http://localhost:3001/ ',
        });
        expect(mockSendTrace.mock.calls[0][1]).toBe('http://localhost:3001');
        expect(result[0][0].json._miboTrace).not.toHaveProperty('miboUrl');
      });

      it('rejects plain http to a non-local host before sending anything', async () => {
        const { mock } = createMockExecuteFunctions({
          credentials: { apiKey: 'k', miboUrl: 'http://mibo.example.com' },
        });
        await expect(node.execute.call(mock)).rejects.toThrow(/must use https/);
        expect(mockSendTrace).not.toHaveBeenCalled();
      });
    });

    it('returns one structured trace summary by default', async () => {
      const { mock } = createMockExecuteFunctions({
        inputItems: [{ json: { message: 'first' } }, { json: { message: 'second' } }],
      });
      const result = await node.execute.call(mock);

      expect(result[0]).toHaveLength(1);
      expect(result[0][0].json.message).toBeUndefined();
      expect(result[0][0].pairedItem).toEqual([{ item: 0 }, { item: 1 }]);

      const summary = result[0][0].json._miboTrace as IDataObject;
      const trace = summary.trace as IDataObject;
      const nodes = trace.nodes as IDataObject[];
      const recommendations = summary.recommendations as IDataObject[];

      expect(summary).toMatchObject({
        sent: true,
        traceId: 'trace-id-123',
        requestId: 'exec-1',
        requestIdSource: 'executionId',
        miboUrl: 'https://app.mibo-ai.com',
      });
      expect(trace).toMatchObject({ spansSent: 4, toolCallsSent: 0 });
      expect(nodes).toEqual(
        expect.arrayContaining([
          { name: 'Webhook', status: 'success', itemsCaptured: 1 },
          { name: 'AI Agent', status: 'success', itemsCaptured: 1 },
          {
            name: 'Google Gemini Chat Model',
            status: 'success',
            itemsCaptured: 0,
          },
        ]),
      );
      expect(recommendations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'enable_intermediate_steps' }),
        ]),
      );
    });

    it('includes every original input item when passthrough is enabled', async () => {
      const { mock } = createMockExecuteFunctions({
        params: { options: { includeInputData: true } },
        inputItems: [{ json: { message: 'first' } }, { json: { message: 'second' } }],
      });
      const result = await node.execute.call(mock);

      expect(result[0]).toHaveLength(2);
      expect(result[0][0].json.message).toBe('first');
      expect(result[0][1].json.message).toBe('second');
      expect((result[0][0].json._miboTrace as IDataObject).trace).toBeDefined();
    });

    it('redacts captured values before sending while preserving opted-in input items', async () => {
      const inputItems = [{ json: { password: 'workflow-password', keep: 'unchanged' } }];
      const { mock } = createMockExecuteFunctions({
        inputItems,
        params: { options: { includeInputData: true } },
        itemsProxy: {
          Webhook: [{ body: 'safe' }],
          'HTTP Request': [{ headers: { authorization: 'Bearer secret' }, password: 'output-secret' }],
          'AI Agent': [{ output: 'done' }],
        },
      });
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const httpSpan = payload.spans.find((span) => span.name === 'HTTP Request');
      expect(httpSpan?.attributes['n8n.node.output']).toContain('[REDACTED]');
      expect(result[0][0].json).toMatchObject(inputItems[0].json);
      expect((result[0][0].json._miboTrace as IDataObject).redaction).toMatchObject({
        automaticEnabled: true,
        piiEnabled: true,
        manualEnabled: false,
      });
    });

    it('masks personal data by default for workflows saved before the setting existed', async () => {
      const { mock } = createMockExecuteFunctions({
        itemsProxy: {
          Webhook: [{ body: 'safe' }],
          'HTTP Request': [{ contact: 'jane@example.com' }],
          'AI Agent': [{ output: 'done' }],
        },
      });
      const result = await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const httpSpan = payload.spans.find((span) => span.name === 'HTTP Request');
      expect(httpSpan?.attributes['n8n.node.output']).toContain('[email]');
      expect(JSON.stringify(payload)).not.toContain('jane@example.com');
      expect((result[0][0].json._miboTrace as IDataObject).redaction).toMatchObject({
        piiEnabled: true,
      });
    });

    it('sends raw personal data when Mask Personal Data is turned off', async () => {
      const { mock } = createMockExecuteFunctions({
        params: { piiMasking: false },
        itemsProxy: {
          Webhook: [{ body: 'safe' }],
          'HTTP Request': [{ contact: 'jane@example.com' }],
          'AI Agent': [{ output: 'done' }],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      expect(JSON.stringify(payload)).toContain('jane@example.com');
    });

    it('declares Mask Personal Data on by default', () => {
      const property = node.description.properties.find((p) => p.name === 'piiMasking');
      expect(property?.default).toBe(true);
    });

    it('declares the single capture operation as the default so saved workflows keep working', () => {
      const operation = node.description.properties.find((property) => property.name === 'operation');
      expect(operation?.type).toBe('options');
      expect(operation?.noDataExpression).toBe(true);
      expect(operation?.default).toBe('captureTrace');
      expect(operation?.options).toEqual([
        expect.objectContaining({ value: 'captureTrace', action: 'Capture workflow trace' }),
      ]);
      expect(node.description.version).toBe(1);
    });

    it('declares public sensitive-data protection controls', () => {
      const properties = node.description.properties;
      expect(properties.find((property) => property.name === 'automaticRedaction')?.displayName).toBe(
        'Automatic Sensitive Data Protection',
      );
      expect(properties.find((property) => property.name === 'manualRedaction')?.displayName).toBe(
        'Custom Sensitive Data Protection',
      );
      expect(properties.find((property) => property.name === 'redactionFields')?.displayName).toBe(
        'Fields to Protect',
      );
      expect(properties.find((property) => property.name === 'requestId')?.displayName).toBe(
        'Request ID Override',
      );
      const options = properties.find((property) => property.name === 'options');
      expect(options?.options?.find((option) => option.name === 'includeInputData')).toMatchObject({
        displayName: 'Include Input Data in Output',
        default: false,
      });
      expect(properties.find((property) => property.name === 'hostedDataProcessingNotice')?.type).toBe(
        'notice',
      );
      expect(properties.find((property) => property.name === 'automaticRedaction')?.hint).toContain(
        'Enabled by default',
      );
      expect(properties.find((property) => property.name === 'manualRedaction')?.hint).toContain(
        'deep search',
      );
      expect(node.description.hints).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: 'Trace sent successfully to Mibo. Access it at https://app.mibo-ai.com.',
            whenToDisplay: 'afterExecution',
            location: 'outputPane',
          }),
        ]),
      );
    });

    it('applies manual redaction to tool arguments without enabling automatic rules', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        params: {
          automaticRedaction: false,
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'email' }] },
        },
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                { action: { tool: 'lookup', toolInput: { email: 'private@example.com' } } },
              ],
            },
          ],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolSpan = payload.spans.find((span) => span.attributes['gen_ai.tool.name'] === 'lookup');
      expect(toolSpan?.attributes['gen_ai.tool.call.arguments']).toBe(
        '{"email":"[REDACTED]"}',
      );
    });

    it('redacts tool results automatically and by manual path', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        params: {
          automaticRedaction: true,
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'email' }] },
        },
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                {
                  action: { tool: 'lookup', toolInput: {} },
                  observation: { email: 'private@example.com', apiKey: 'sk-secret', city: 'Lisbon' },
                },
              ],
            },
          ],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolSpan = payload.spans.find((span) => span.attributes['gen_ai.tool.name'] === 'lookup');
      expect(toolSpan?.attributes['gen_ai.tool.call.result']).toBe(
        '{"email":"[REDACTED]","apiKey":"[REDACTED]","city":"Lisbon"}',
      );
    });

    it('redacts a tool result that n8n delivers as a JSON string, including nested JSON strings', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const inner = JSON.stringify({ email: 'private@example.com', apiKey: 'sk-secret', city: 'Lisbon' });
      const { mock } = createMockExecuteFunctions({
        params: {
          automaticRedaction: true,
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'email' }] },
        },
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                {
                  action: { tool: 'lookup', toolInput: {} },
                  observation: JSON.stringify([{ response: inner }]),
                },
              ],
            },
          ],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolSpan = payload.spans.find((span) => span.attributes['gen_ai.tool.name'] === 'lookup');
      const result = String(toolSpan?.attributes['gen_ai.tool.call.result']);
      expect(result).not.toContain('private@example.com');
      expect(result).not.toContain('sk-secret');
      expect(result).toContain('Lisbon');
    });

    it('redacts JSON held in a string inside a structured tool result', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        params: {
          automaticRedaction: true,
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'email' }] },
        },
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                {
                  action: { tool: 'lookup', toolInput: {} },
                  observation: [
                    { response: JSON.stringify({ email: 'private@example.com', apiKey: 'sk-secret' }) },
                  ],
                },
              ],
            },
          ],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolSpan = payload.spans.find((span) => span.attributes['gen_ai.tool.name'] === 'lookup');
      const result = String(toolSpan?.attributes['gen_ai.tool.call.result']);
      expect(result).not.toContain('private@example.com');
      expect(result).not.toContain('sk-secret');
    });

    it('drops tool results rather than the whole trace when they push the payload over the size limit', async () => {
      const agentWithSteps = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'AI Agent'
          ? { ...n, parameters: { options: { returnIntermediateSteps: true } } }
          : n,
      );
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes: agentWithSteps, connections: DEFAULT_CONNECTIONS },
        itemsProxy: {
          Webhook: [{ body: 'hi' }],
          'HTTP Request': [{ ok: true }],
          'AI Agent': [
            {
              output: 'done',
              intermediateSteps: [
                {
                  action: { tool: 'lookup', toolInput: {} },
                  observation: 'x'.repeat(6 * 1024 * 1024),
                },
              ],
            },
          ],
        },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const toolSpan = payload.spans.find((span) => span.attributes['gen_ai.tool.name'] === 'lookup');
      expect(toolSpan).toBeDefined();
      expect(toolSpan?.attributes['gen_ai.tool.call.result']).toBeUndefined();
    });

    it('never emits a manually redacted model as the request model', async () => {
      const nodes = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'Google Gemini Chat Model' ? { ...n, parameters: { model: 'gemini-secret-model' } } : n,
      );
      const { mock } = createMockExecuteFunctions({
        params: {
          automaticRedaction: false,
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'model' }] },
        },
        workflowResponse: { nodes, connections: DEFAULT_CONNECTIONS },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const modelSpan = payload.spans.find((span) => span.name === 'Google Gemini Chat Model');
      expect(modelSpan).toBeDefined();
      expect(modelSpan?.attributes).not.toHaveProperty('gen_ai.request.model');
      expect(modelSpan?.attributes).not.toHaveProperty('gen_ai.operation.name');
    });

    it('emits no model for a sub-node that did not run', async () => {
      const nodes = DEFAULT_WORKFLOW_NODES.map((n) =>
        n.name === 'Google Gemini Chat Model' ? { ...n, parameters: { model: 'gemini-pinned' } } : n,
      );
      const { mock } = createMockExecuteFunctions({
        notExecuted: ['Google Gemini Chat Model'],
        workflowResponse: { nodes, connections: DEFAULT_CONNECTIONS },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const modelSpan = payload.spans.find((span) => span.name === 'Google Gemini Chat Model');
      expect(modelSpan?.attributes['n8n.node.status']).toBe('skipped');
      expect(modelSpan?.attributes).not.toHaveProperty('gen_ai.request.model');
    });

    it('captures the output branch a Text Classifier sent the item to', async () => {
      const nodes = [
        ...DEFAULT_WORKFLOW_NODES,
        { name: 'Classifier', type: '@n8n/n8n-nodes-langchain.textClassifier', parameters: {} },
      ];
      const { mock } = createMockExecuteFunctions({
        workflowResponse: { nodes, connections: DEFAULT_CONNECTIONS },
        outputsProxy: { Classifier: [[], [{ chatInput: 'book a room' }]] },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const span = payload.spans.find((s) => s.name === 'Classifier');
      expect(JSON.parse(span?.attributes['n8n.node.output'] as string)).toEqual([
        [],
        [{ chatInput: 'book a room' }],
      ]);
    });

    it('throws a config error when the Agent ID expression fails instead of using the default agent', async () => {
      const { mock } = createMockExecuteFunctions({
        params: { platformId: new Error('Referenced node is unexecuted') },
      });
      await expect(node.execute.call(mock)).rejects.toThrow(NodeOperationError);
      expect(mockSendTrace).not.toHaveBeenCalled();
    });

    it('keeps a trace nested deeper than the server accepts under the depth limit', async () => {
      let deep: IDataObject = { leaf: true };
      for (let i = 0; i < 150; i++) deep = { next: deep };
      const { mock } = createMockExecuteFunctions({
        itemsProxy: { Webhook: [{ body: 'hi' }], 'HTTP Request': [deep], 'AI Agent': [{ output: 'x' }] },
      });
      await node.execute.call(mock);

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const span = payload.spans.find((s) => s.name === 'HTTP Request');
      let depth = 0;
      for (let v: unknown = JSON.parse(span?.attributes['n8n.node.output'] as string); typeof v === 'object' && v !== null; v = (v as IDataObject).next) depth++;
      expect(depth).toBeLessThan(100);
    });

    it('refuses invalid manual paths before sending a trace', async () => {
      const { mock } = createMockExecuteFunctions({
        params: {
          manualRedaction: true,
          redactionFields: { fieldPaths: [{ path: 'customer..email' }] },
        },
      });

      await expect(node.execute.call(mock)).rejects.toThrow(NodeOperationError);
      expect(mockSendTrace).not.toHaveBeenCalled();
    });

    it('reports a branching node that ran as executed, whichever output carried the item', async () => {
      const { mock } = createMockExecuteFunctions({
        itemsProxy: { Webhook: [{ body: 'data' }], 'AI Agent': [{ output: 'x' }] },
        outputsProxy: {
          'HTTP Request': [[], [{ ok: false }]],
        },
      });
      const result = await node.execute.call(mock);
      const trace = (result[0][0].json._miboTrace as IDataObject).trace as IDataObject;

      expect(trace.nodes).toEqual(
        expect.arrayContaining([
          { name: 'HTTP Request', status: 'success', itemsCaptured: 0 },
        ]),
      );
      expect(JSON.stringify(result[0][0].json._miboTrace)).not.toContain('nodes_not_executed');
    });

    it('reports a node with zero passing items as executed and a node without run data as skipped', async () => {
      const { mock } = createMockExecuteFunctions({
        itemsProxy: { Webhook: [{ body: 'data' }] },
        outputsProxy: { 'HTTP Request': [[]] },
      });
      const result = await node.execute.call(mock);
      const trace = (result[0][0].json._miboTrace as IDataObject).trace as IDataObject;

      expect(trace.nodes).toEqual(
        expect.arrayContaining([
          { name: 'HTTP Request', status: 'success', itemsCaptured: 0 },
          { name: 'AI Agent', status: 'skipped', itemsCaptured: 0 },
        ]),
      );
    });

    it('returns a structured recommendation for nodes without output', async () => {
      const { mock } = createMockExecuteFunctions({
        itemsProxy: { Webhook: [{ body: 'data' }], 'HTTP Request': [{ ok: true }] },
      });
      const result = await node.execute.call(mock);
      const summary = result[0][0].json._miboTrace as IDataObject;
      const trace = summary.trace as IDataObject;

      expect(trace.nodes).toEqual(
        expect.arrayContaining([
          { name: 'AI Agent', status: 'skipped', itemsCaptured: 0 },
        ]),
      );
      expect(summary.recommendations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'nodes_not_executed',
            nodes: ['AI Agent'],
          }),
        ]),
      );

      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      const agent = payload.spans.find((span) => span.name === 'AI Agent');
      expect(agent?.attributes['n8n.node.status']).toBe('skipped');
    });

    it('returns a structured recommendation when the payload approaches the limit', async () => {
      const { mock } = createMockExecuteFunctions({
        itemsProxy: {
          Webhook: [{ body: 'x'.repeat(Math.ceil(MAX_PAYLOAD_SIZE_BYTES * 0.81)) }],
          'HTTP Request': [{ response: 'ok' }],
          'AI Agent': [{ output: 'response text' }],
        },
      });
      const result = await node.execute.call(mock);
      const summary = result[0][0].json._miboTrace as IDataObject;
      const trace = summary.trace as IDataObject;

      expect(trace.payloadSize).toMatch(/MB$/);
      expect(summary.recommendations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'payload_size',
            message: expect.stringContaining('close to the 10MB limit'),
          }),
        ]),
      );
    });
  });

  describe('workflow source resolution', () => {
    it('uses n8n REST API when n8nApiKey is configured', async () => {
      const { mock, httpRequest } = createMockExecuteFunctions();
      await node.execute.call(mock);
      expect(httpRequest).toHaveBeenCalledOnce();
      const args = httpRequest.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
        url: string;
      };
      expect(args.url).toContain('/workflows/wf-123');
      expect(args.headers['X-N8N-API-KEY']).toBe('fake-n8n-key');
    });

    it('falls back to upstream Get Workflow node when no n8nApiKey', async () => {
      const { mock, httpRequest } = createMockExecuteFunctions({
        credentials: { apiKey: 'test-api-key' },
        inputItems: [
          { json: { nodes: DEFAULT_WORKFLOW_NODES, connections: DEFAULT_CONNECTIONS } },
        ],
      });
      await node.execute.call(mock);
      expect(httpRequest).not.toHaveBeenCalled();
      const payload = mockSendTrace.mock.calls[0][3] as CanonicalTracePayload;
      expect(payload.spans.map((s) => s.name).sort()).toEqual([
        'AI Agent',
        'Google Gemini Chat Model',
        'HTTP Request',
        'Webhook',
      ]);
    });

    it('throws actionable error with docs link when neither source is available', async () => {
      const { mock } = createMockExecuteFunctions({
        credentials: { apiKey: 'test-api-key' },
        inputItems: [{ json: { message: 'hello' } }],
      });
      await expect(node.execute.call(mock)).rejects.toThrow(NodeOperationError);
      await expect(node.execute.call(mock)).rejects.toThrow(/Cannot enumerate workflow nodes/);
    });
  });

  describe('request id resolution', () => {
    it('prefers manual override', async () => {
      const { mock } = createMockExecuteFunctions({ params: { requestId: 'manual-id' } });
      await node.execute.call(mock);
      expect(mockSendTrace.mock.calls[0][5]).toBe('manual-id');
    });

    it('auto-detects x-request-id from input headers', async () => {
      const { mock } = createMockExecuteFunctions({
        inputItems: [{ json: { headers: { 'x-request-id': 'header-id' } } }],
      });
      const result = await node.execute.call(mock);
      expect(mockSendTrace.mock.calls[0][5]).toBe('header-id');
      expect(result[0][0].json._miboTrace).toMatchObject({
        requestId: 'header-id',
        requestIdSource: 'x-request-id',
      });
    });

    it('falls back to executionId when nothing else is found', async () => {
      const { mock } = createMockExecuteFunctions({ executionId: 'exec-xyz' });
      await node.execute.call(mock);
      expect(mockSendTrace.mock.calls[0][5]).toBe('exec-xyz');
    });
  });

  describe('validations', () => {
    it('throws when platformId is not a valid UUID', async () => {
      const { mock } = createMockExecuteFunctions({ params: { platformId: 'not-a-uuid' } });
      await expect(node.execute.call(mock)).rejects.toThrow('Agent ID must be a valid UUID');
    });

    it('throws when no node has executed data', async () => {
      const { mock } = createMockExecuteFunctions({ itemsProxy: {} });
      await expect(node.execute.call(mock)).rejects.toThrow('No executed nodes were captured');
    });
  });

  describe('error handling', () => {
    it('throws NodeApiError with actionable description on a rejected key when continueOnFail is false', async () => {
      mockSendTrace.mockRejectedValue({ message: 'Forbidden', response: { status: 403 } });
      const { mock } = createMockExecuteFunctions();
      await expect(node.execute.call(mock)).rejects.toThrow(NodeApiError);
      await expect(node.execute.call(mock)).rejects.toMatchObject({
        description: expect.stringContaining('Mibo Testing API Key'),
      });
    });

    it.each(['CUSTOM_API_PLATFORM_NOT_FOUND', 'PLATFORM_NOT_FOUND'])(
      'throws when the Agent ID is unknown to Mibo (%s)',
      async (code) => {
        mockSendTrace.mockRejectedValue({
          message: 'Bad request',
          response: { status: 400, data: { error: { code, message: 'x' } } },
        });
        const { mock } = createMockExecuteFunctions();
        await expect(node.execute.call(mock)).rejects.toThrow(NodeApiError);
      },
    );

    it.each([
      ['a 5xx', { message: 'Bad gateway', response: { status: 502 } }],
      ['a rate limit', { message: 'Too many', response: { status: 429 } }],
      ['a timeout', { message: 'timeout of 30000ms exceeded', code: 'ECONNABORTED' }],
      ['a network error', { message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }],
      ['a body that is not JSON', new Error('Mibo returned a response that is not JSON')],
    ])('returns sent=false without throwing for %s under Stop', async (_case, failure) => {
      mockSendTrace.mockRejectedValue(failure);
      const { mock } = createMockExecuteFunctions();
      const result = await node.execute.call(mock);
      expect(result[0][0].json._miboTrace).toMatchObject({ sent: false });
    });

    it('fails closed with sent=false when redaction throws, and sends nothing', async () => {
      vi.mocked(redactCapture).mockImplementationOnce(() => {
        throw new RangeError('Maximum call stack size exceeded');
      });
      const { mock } = createMockExecuteFunctions();
      const result = await node.execute.call(mock);
      const trace = result[0][0].json._miboTrace as IDataObject;
      expect(trace.sent).toBe(false);
      expect(trace.error).not.toContain('Maximum call stack');
      expect(mockSendTrace).not.toHaveBeenCalled();
    });

    it('preserves the HTTP status code on the thrown NodeApiError', async () => {
      mockSendTrace.mockRejectedValue({
        message: 'Request failed',
        response: { status: 401 },
      });
      const { mock } = createMockExecuteFunctions();
      await expect(node.execute.call(mock)).rejects.toMatchObject({ httpCode: '401' });
    });

    it('returns trace with sent=false when continueOnFail is true', async () => {
      mockSendTrace.mockRejectedValue({ message: 'Connection refused' });
      const { mock } = createMockExecuteFunctions({ continueOnFail: true });
      const result = await node.execute.call(mock);
      const trace = result[0][0].json._miboTrace as IDataObject;
      expect(trace.sent).toBe(false);
      expect(trace.error).toContain('Connection refused');
    });

    describe.each([
      ['AGENT_LIMIT_REACHED', ['archive an agent', 'Agent ID', 'On Error to Continue', 'pending']],
      ['TRACE_LIMIT_REACHED', ['monthly trace quota']],
      ['UNVERIFIED_TRACE_LIMIT_REACHED', ['Verify your email']],
    ])('plan limit %s', (code, phrases) => {
      it.each([false, true])('returns sent=false without throwing (continueOnFail=%s)', async (continueOnFail) => {
        mockSendTrace.mockRejectedValue({
          message: 'Request failed with status code 403',
          response: { status: 403, data: { error: { code, message: 'server text' } } },
        });
        const { mock } = createMockExecuteFunctions({ continueOnFail });
        const result = await node.execute.call(mock);
        const trace = result[0][0].json._miboTrace as IDataObject;
        expect(trace.sent).toBe(false);
        for (const phrase of phrases) expect(trace.error).toContain(phrase);
      });
    });

    it('still throws on an authentication failure when continueOnFail is false', async () => {
      mockSendTrace.mockRejectedValue({
        message: 'Unauthorized',
        response: { status: 401, data: { error: { code: 'UNAUTHORIZED', message: 'bad key' } } },
      });
      const { mock } = createMockExecuteFunctions();
      await expect(node.execute.call(mock)).rejects.toThrow(NodeApiError);
    });

    it('returns only the failed trace summary by default', async () => {
      mockSendTrace.mockRejectedValue({ message: 'Connection refused' });
      const { mock } = createMockExecuteFunctions({
        continueOnFail: true,
        inputItems: [
          { json: { customer: 'hidden-from-output' } },
          { json: { customer: 'also-hidden' } },
        ],
      });
      const result = await node.execute.call(mock);

      expect(result[0]).toHaveLength(1);
      expect(result[0][0].json.customer).toBeUndefined();
      expect(result[0][0].pairedItem).toEqual([{ item: 0 }, { item: 1 }]);
      expect(result[0][0].json._miboTrace).toMatchObject({
        sent: false,
        error: expect.stringContaining('Connection refused'),
      });
    });

    it('keeps the input items in the error output when Include Input Data is on', async () => {
      mockSendTrace.mockRejectedValue({ message: 'Connection refused' });
      const { mock } = createMockExecuteFunctions({
        continueOnFail: true,
        params: { options: { includeInputData: true } },
        inputItems: [{ json: { customer: 'a' } }, { json: { customer: 'b' } }],
      });
      const result = await node.execute.call(mock);

      expect(result[0]).toHaveLength(2);
      expect(result[0].map((item) => item.json.customer)).toEqual(['a', 'b']);
      expect(result[0][1].pairedItem).toEqual({ item: 1 });
      expect(result[0][0].json._miboTrace).toMatchObject({ sent: false });
    });

    it('returns an error item under Continue for an empty API key', async () => {
      const { mock } = createMockExecuteFunctions({
        continueOnFail: true,
        credentials: { apiKey: '', n8nApiKey: 'k', n8nBaseUrl: 'http://x/api/v1' },
      });
      const result = await node.execute.call(mock);
      expect(result[0][0].json._miboTrace).toMatchObject({ sent: false });
    });

    it('returns an error item under Continue when the workflow cannot be resolved', async () => {
      const { mock } = createMockExecuteFunctions({
        continueOnFail: true,
        credentials: { apiKey: 'k' },
        inputItems: [{ json: {} }],
      });
      const result = await node.execute.call(mock);
      expect(result[0][0].json._miboTrace).toMatchObject({ sent: false });
    });
  });
});
