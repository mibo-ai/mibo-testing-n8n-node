import type { IExecuteFunctions, INode } from 'n8n-workflow';

import { NodeOperationError } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { buildParentMap } from '../nodes/MiboTesting/utils';
import {
  buildCanonicalTracePayload,
  buildMetadata,
  extractToolCalls,
  resolveModelIdentities,
  resolveHttpResponseStatus,
} from '../nodes/MiboTesting/builders';
import type { SpanSource, WorkflowConnections } from '../nodes/MiboTesting/types';

const mockNode = {
  getNode: () => ({ name: 'Test Node' }) as INode,
} as unknown as IExecuteFunctions;

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('buildMetadata', () => {
  const base = {
    workflowId: 'wf-1',
    workflowName: 'Test Workflow',
    timestamp: '2025-01-01T00:00:00.000Z',
  };

  it('returns base metadata when includeMetadata is false', () => {
    const result = buildMetadata(
      base.workflowId,
      base.workflowName,
      base.timestamp,
      false,
      {},
      mockNode,
    );
    expect(result).toEqual({
      workflowId: 'wf-1',
      workflowName: 'Test Workflow',
      timestamp: '2025-01-01T00:00:00.000Z',
    });
  });

  it('returns base metadata when includeMetadata is true but no fields', () => {
    const result = buildMetadata(
      base.workflowId,
      base.workflowName,
      base.timestamp,
      true,
      {},
      mockNode,
    );
    expect(result).toEqual({
      workflowId: 'wf-1',
      workflowName: 'Test Workflow',
      timestamp: '2025-01-01T00:00:00.000Z',
    });
  });

  it('includes environment and version when provided', () => {
    const config = { fields: { environment: 'staging', version: '2.0.0' } };
    const result = buildMetadata(
      base.workflowId,
      base.workflowName,
      base.timestamp,
      true,
      config,
      mockNode,
    );
    expect(result.environment).toBe('staging');
    expect(result.version).toBe('2.0.0');
  });

  it('merges additionalFields from JSON string', () => {
    const config = { fields: { additionalFields: '{"team":"backend","feature":"auth"}' } };
    const result = buildMetadata(
      base.workflowId,
      base.workflowName,
      base.timestamp,
      true,
      config,
      mockNode,
    );
    expect(result.team).toBe('backend');
    expect(result.feature).toBe('auth');
  });

  it('merges additionalFields from object', () => {
    const config = { fields: { additionalFields: { team: 'backend' } } };
    const result = buildMetadata(
      base.workflowId,
      base.workflowName,
      base.timestamp,
      true,
      config,
      mockNode,
    );
    expect(result.team).toBe('backend');
  });

  it('throws on invalid JSON in additionalFields', () => {
    const config = { fields: { additionalFields: '{invalid json}' } };
    expect(() =>
      buildMetadata(base.workflowId, base.workflowName, base.timestamp, true, config, mockNode),
    ).toThrow(NodeOperationError);
  });
});

describe('buildCanonicalTracePayload', () => {
  const sources: SpanSource[] = [
    {
      nodeName: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      status: 'success',
      items: [{ body: { question: 'hi' } }],
    },
    {
      nodeName: 'HTTP Request',
      type: 'n8n-nodes-base.httpRequest',
      status: 'success',
      items: [{ response: 'ok' }],
      parameters: { url: 'https://example.com', method: 'GET' },
    },
    {
      nodeName: 'AI Agent',
      type: '@n8n/n8n-nodes-langchain.agent',
      status: 'success',
      items: [{ output: 'reply' }],
    },
  ];

  const parentMap = {
    'HTTP Request': 'Webhook',
    'AI Agent': 'HTTP Request',
  };

  it('emits one span per source, names match display, parents wired through internal span_ids', () => {
    const payload = buildCanonicalTracePayload(sources, 'wf-1', { workflowId: 'wf-1' }, '', parentMap);
    expect(payload.spans).toHaveLength(3);

    const [webhook, http, agent] = payload.spans;
    expect(webhook.name).toBe('Webhook');
    expect(http.name).toBe('HTTP Request');
    expect(agent.name).toBe('AI Agent');

    expect(webhook.parent_span_id).toBeNull();
    expect(http.parent_span_id).toBe(webhook.span_id);
    expect(agent.parent_span_id).toBe(http.span_id);

    for (const s of payload.spans) {
      expect(s.span_id).toMatch(UUID_RX);
    }
  });

  it('encodes single-item output as object, multi-item as array, both JSON-stringified', () => {
    const multi: SpanSource[] = [
      { nodeName: 'A', type: 't', status: 'success', items: [{ x: 1 }] },
      { nodeName: 'B', type: 't', status: 'success', items: [{ x: 1 }, { x: 2 }] },
    ];
    const payload = buildCanonicalTracePayload(multi, 'wf-1', {}, '', {});
    expect(payload.spans[0].attributes['n8n.node.output']).toBe('{"x":1}');
    expect(payload.spans[1].attributes['n8n.node.output']).toBe('[{"x":1},{"x":2}]');
  });

  it('marks skipped sources without output attribute', () => {
    const skipped: SpanSource[] = [
      { nodeName: 'NotExecuted', type: 't', status: 'skipped', items: [] },
    ];
    const span = buildCanonicalTracePayload(skipped, 'wf-1', {}, '', {}).spans[0];
    expect(span.attributes['n8n.node.status']).toBe('skipped');
    expect(span.attributes['n8n.node.output']).toBeUndefined();
  });

  it('emits tool-call child spans parented to their agent', () => {
    const sources: SpanSource[] = [
      { nodeName: 'AI Agent', type: '@n8n/n8n-nodes-langchain.agent', status: 'success', items: [{ output: 'ok' }] },
    ];
    const toolCalls = [
      { name: 'search', arguments: { q: 'rsi' }, agentNodeName: 'AI Agent' },
      { name: 'no_args_tool', agentNodeName: 'AI Agent' },
    ];
    const payload = buildCanonicalTracePayload(sources, 'wf-1', {}, '', {}, toolCalls);

    const agent = payload.spans.find((s) => s.name === 'AI Agent');
    const search = payload.spans.find((s) => s.name === 'search');
    expect(search?.attributes['gen_ai.tool.name']).toBe('search');
    expect(search?.attributes['gen_ai.tool.call.arguments']).toBe('{"q":"rsi"}');
    expect(search?.parent_span_id).toBe(agent?.span_id);

    // No arguments resolved → the attribute is omitted, the call still emitted.
    const noArgs = payload.spans.find((s) => s.name === 'no_args_tool');
    expect(noArgs?.attributes['gen_ai.tool.name']).toBe('no_args_tool');
    expect(noArgs?.attributes['gen_ai.tool.call.arguments']).toBeUndefined();
  });

  it('adds the tool result only when the step has an observation', () => {
    const sources: SpanSource[] = [
      { nodeName: 'AI Agent', type: '@n8n/n8n-nodes-langchain.agent', status: 'success', items: [{ output: 'ok' }] },
    ];
    const toolCalls = [
      { name: 'search', result: '{"hits":2}', agentNodeName: 'AI Agent' },
      { name: 'search', agentNodeName: 'AI Agent' },
    ];
    const spans = buildCanonicalTracePayload(sources, 'wf-1', {}, '', {}, toolCalls).spans.filter(
      (s) => s.name === 'search',
    );
    expect(spans[0].attributes['gen_ai.tool.call.result']).toBe('{"hits":2}');
    expect('gen_ai.tool.call.result' in spans[1].attributes).toBe(false);
  });

  it('serializes BigInt parameters without throwing', () => {
    const withBigint: SpanSource[] = [
      {
        nodeName: 'A',
        type: 't',
        status: 'success',
        items: [{ x: 1 }],
        parameters: { limit: 9007199254740993n as unknown as number },
      },
    ];
    const span = buildCanonicalTracePayload(withBigint, 'wf-1', {}, '', {}).spans[0];
    expect(typeof span.attributes['n8n.node.parameters']).toBe('string');
    expect(span.attributes['n8n.node.parameters']).toContain('9007199254740993');
  });

  it('does not self-parent on a self-looped connection', () => {
    const looped: SpanSource[] = [
      { nodeName: 'A', type: 't', status: 'success', items: [{ x: 1 }] },
    ];
    const span = buildCanonicalTracePayload(looped, 'wf-1', {}, '', { A: 'A' }).spans[0];
    expect(span.parent_span_id).toBeNull();
  });

  it('walks past filtered ancestors to wire the nearest captured parent', () => {
    const flow: SpanSource[] = [
      { nodeName: 'Webhook', type: 't', status: 'success', items: [{ x: 1 }] },
      { nodeName: 'AI Agent', type: 't', status: 'success', items: [{ x: 1 }] },
    ];
    // Sticky was filtered out before reaching the builder; AI Agent still hangs off Webhook.
    const map = { Sticky: 'Webhook', 'AI Agent': 'Sticky' };
    const spans = buildCanonicalTracePayload(flow, 'wf-1', {}, '', map).spans;
    const webhook = spans.find((s) => s.name === 'Webhook');
    const agent = spans.find((s) => s.name === 'AI Agent');
    expect(agent?.parent_span_id).toBe(webhook?.span_id);
  });

  it('passes platformId when provided', () => {
    const p = buildCanonicalTracePayload(
      sources,
      'wf-1',
      {},
      '019469a5-cb6b-7c5e-9e6a-1a2b3c4d5e6f',
      parentMap,
    );
    expect(p.platformId).toBe('019469a5-cb6b-7c5e-9e6a-1a2b3c4d5e6f');
  });

  it('omits platformId when empty', () => {
    const p = buildCanonicalTracePayload(sources, 'wf-1', {}, '', parentMap);
    expect(p.platformId).toBeUndefined();
  });

  it('span.name uses display name verbatim (the Custom API contract)', () => {
    const odd: SpanSource[] = [
      { nodeName: 'My Custom AI Agent (v2)', type: 'x', status: 'success', items: [{ y: 1 }] },
    ];
    const span = buildCanonicalTracePayload(odd, 'wf-1', {}, '', {}).spans[0];
    expect(span.name).toBe('My Custom AI Agent (v2)');
  });

  it('emits an inferred HTTP response status on the root span', () => {
    const payload = buildCanonicalTracePayload(sources, 'wf-1', {}, '', parentMap, [], 201);
    expect(payload.spans[0].attributes['http.response.status_code']).toBe(201);
    expect(payload.spans[1].attributes['http.response.status_code']).toBeUndefined();
  });
});

describe('node names that are Object.prototype keys', () => {
  it('gives every span its own id and parent when nodes are named __proto__ or constructor', () => {
    const nodeNames = ['__proto__', 'constructor', 'toString'];
    const sources: SpanSource[] = nodeNames.map((nodeName) => ({
      nodeName,
      type: 'n8n-nodes-base.set',
      status: 'success',
      items: [{ ok: true }],
    }));
    // JSON.parse creates a real own `__proto__` key, as n8n does for a node with that name.
    const connections = JSON.parse(
      '{"__proto__":{"main":[[{"node":"constructor","type":"main","index":0}]]},"constructor":{"main":[[{"node":"toString","type":"main","index":0}]]}}',
    ) as WorkflowConnections;
    const payload = buildCanonicalTracePayload(
      sources,
      'wf-1',
      {},
      'platform-1',
      buildParentMap(connections),
    );
    expect(payload.spans.map((span) => typeof span.span_id)).toEqual(['string', 'string', 'string']);
    expect(payload.spans[1].parent_span_id).toBe(payload.spans[0].span_id);
    expect(payload.spans[2].parent_span_id).toBe(payload.spans[1].span_id);
  });
});

describe('resolveHttpResponseStatus', () => {
  const parentMap = {
    Normalize: 'Webhook',
    Respond: 'Normalize',
    Mibo: 'Respond',
  };

  it('returns the default 200 for an executed Respond to Webhook node', () => {
    const workflowNodes = [
      {
        name: 'Webhook',
        type: 'n8n-nodes-base.webhook',
        parameters: { responseMode: 'responseNode' },
      },
      { name: 'Normalize', type: 'n8n-nodes-base.code' },
      {
        name: 'Respond',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: { options: {} },
      },
      { name: 'Mibo', type: 'CUSTOM.miboTesting' },
    ];

    expect(resolveHttpResponseStatus(workflowNodes, parentMap, 'Mibo')).toBe(200);
  });

  it('returns a configured static response code', () => {
    const workflowNodes = [
      {
        name: 'Webhook',
        type: 'n8n-nodes-base.webhook',
        parameters: { responseMode: 'responseNode' },
      },
      {
        name: 'Respond',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: { options: { responseCode: 202 } },
      },
      { name: 'Mibo', type: 'CUSTOM.miboTesting' },
    ];

    expect(resolveHttpResponseStatus(workflowNodes, parentMap, 'Mibo')).toBe(202);
  });

  it('omits a dynamic response code that cannot be observed reliably', () => {
    const workflowNodes = [
      {
        name: 'Webhook',
        type: 'n8n-nodes-base.webhook',
        parameters: { responseMode: 'responseNode' },
      },
      {
        name: 'Respond',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: { options: { responseCode: '={{ $json.statusCode }}' } },
      },
      { name: 'Mibo', type: 'CUSTOM.miboTesting' },
    ];

    expect(resolveHttpResponseStatus(workflowNodes, parentMap, 'Mibo')).toBeUndefined();
  });
});

describe('extractToolCalls', () => {
  const agentSource = (intermediateSteps: unknown): SpanSource => ({
    nodeName: 'AI Agent',
    type: '@n8n/n8n-nodes-langchain.agent',
    status: 'success',
    items: [{ output: 'done', intermediateSteps }] as SpanSource['items'],
  });

  it('counts each call once when a downstream node passes the agent steps along', () => {
    const steps = [{ action: { tool: 'search', toolInput: { q: 'rsi' } }, observation: 'x' }];
    const merge: SpanSource = {
      nodeName: 'Merge',
      type: 'n8n-nodes-base.merge',
      status: 'success',
      items: [{ output: 'done', intermediateSteps: steps }] as SpanSource['items'],
    };
    expect(extractToolCalls([agentSource(steps), merge])).toEqual([
      { name: 'search', arguments: { q: 'rsi' }, result: 'x', agentNodeName: 'AI Agent' },
    ]);
  });

  it('keeps every run of an agent in a loop and drops the copies the loop passes along', () => {
    const run = (n: number) => [{ action: { tool: `t${n}`, toolInput: { n } }, observation: 'x' }];
    const agent: SpanSource = {
      nodeName: 'AI Agent',
      type: '@n8n/n8n-nodes-langchain.agent',
      status: 'success',
      items: [1, 2, 3].map((n) => ({ intermediateSteps: run(n) })) as SpanSource['items'],
    };
    const loop: SpanSource = {
      nodeName: 'Loop Over Items',
      type: 'n8n-nodes-base.splitInBatches',
      status: 'success',
      items: [1, 2, 3].map((n) => ({ intermediateSteps: run(n) })) as SpanSource['items'],
    };
    const calls = extractToolCalls([loop, agent]);
    expect(calls.map((c) => c.name)).toEqual(['t1', 't2', 't3']);
  });

  it('keeps identical calls from separate agent runs', () => {
    const steps = [{ action: { tool: 'search', toolInput: { q: 'a' } }, observation: 'x' }];
    const agent: SpanSource = {
      nodeName: 'AI Agent',
      type: '@n8n/n8n-nodes-langchain.agent',
      status: 'success',
      items: [{ intermediateSteps: steps }, { intermediateSteps: steps }] as SpanSource['items'],
    };
    expect(extractToolCalls([agent])).toHaveLength(2);
  });

  it('keeps calls from a sub-workflow agent returned by Execute Workflow', () => {
    const steps = [{ action: { tool: 'search', toolInput: { q: 'a' } }, observation: 'x' }];
    const sub: SpanSource = {
      nodeName: 'Execute Workflow',
      type: 'n8n-nodes-base.executeWorkflow',
      status: 'success',
      items: [{ intermediateSteps: steps }] as SpanSource['items'],
    };
    expect(extractToolCalls([sub])).toEqual([
      { name: 'search', arguments: { q: 'a' }, result: 'x', agentNodeName: 'Execute Workflow' },
    ]);
  });

  it('pulls tool name and toolInput from each step', () => {
    const calls = extractToolCalls([
      agentSource([{ action: { tool: 'search', toolInput: { q: 'rsi' } }, observation: 'x' }]),
    ]);
    expect(calls).toEqual([
      { name: 'search', arguments: { q: 'rsi' }, result: 'x', agentNodeName: 'AI Agent' },
    ]);
  });

  it('falls back to messageLog tool_calls args when toolInput is empty (issue #23501)', () => {
    const calls = extractToolCalls([
      agentSource([
        {
          action: {
            tool: 'Calculator',
            toolInput: {},
            toolCallId: 'call_1',
            messageLog: [{ tool_calls: [{ id: 'call_1', args: { input: '5*343' } }] }],
          },
          observation: '1715',
        },
      ]),
    ]);
    expect(calls[0].arguments).toEqual({ input: '5*343' });
  });

  it('emits the call with undefined arguments when none can be resolved', () => {
    const calls = extractToolCalls([
      agentSource([{ action: { tool: 'ping', toolInput: {} }, observation: 'pong' }]),
    ]);
    expect(calls).toEqual([
      { name: 'ping', arguments: undefined, result: 'pong', agentNodeName: 'AI Agent' },
    ]);
  });

  // Verbatim shape captured from a real n8n run (Date & Time tool, exec #5): toolInput
  // arrives empty (issue #23501) and the args live in messageLog[].tool_calls[].args,
  // keyed by toolCallId. The tool name is n8n's sanitized "Date_Time", not the node's
  // display name "Date & Time".
  it('parses the real n8n intermediateSteps shape, recovering args from messageLog', () => {
    const realStep = {
      action: {
        tool: 'Date_Time',
        toolInput: {},
        log: 'Calling Date_Time with input: {"id":"68dee6d5-5183-42bc-a5c6-9280ffe5daf8"}',
        messageLog: [
          {
            lc_serializable: true,
            content: 'Calling Date_Time with input: {"id":"68dee6d5-5183-42bc-a5c6-9280ffe5daf8"}',
            type: 'ai',
            tool_calls: [
              {
                id: '68dee6d5-5183-42bc-a5c6-9280ffe5daf8',
                name: 'Date_Time',
                args: { id: '68dee6d5-5183-42bc-a5c6-9280ffe5daf8' },
                type: 'tool_call',
              },
            ],
            invalid_tool_calls: [],
          },
        ],
        toolCallId: '68dee6d5-5183-42bc-a5c6-9280ffe5daf8',
        type: 'tool_call',
      },
      observation: '[{"currentDate":"2026-06-15T16:48:38.986-03:00"}]',
    };
    expect(extractToolCalls([agentSource([realStep])])).toEqual([
      {
        name: 'Date_Time',
        arguments: { id: '68dee6d5-5183-42bc-a5c6-9280ffe5daf8' },
        result: '[{"currentDate":"2026-06-15T16:48:38.986-03:00"}]',
        agentNodeName: 'AI Agent',
      },
    ]);
  });

  it('reads results as written for strings, serialized for objects, and none when absent', () => {
    const calls = extractToolCalls([
      agentSource([
        { action: { tool: 'a', toolInput: {} }, observation: 'plain text' },
        { action: { tool: 'b', toolInput: {} }, observation: { rows: [1] } },
        { action: { tool: 'c', toolInput: {} } },
        { action: { tool: 'd', toolInput: {} }, observation: '' },
      ]),
    ]);
    expect(calls.map((c) => c.result)).toEqual(['plain text', '{"rows":[1]}', undefined, undefined]);
  });

  it('keeps the result of each repeated call', () => {
    const calls = extractToolCalls([
      agentSource([
        { action: { tool: 'search', toolInput: { q: 'a' } }, observation: 'first' },
        { action: { tool: 'search', toolInput: { q: 'a' } }, observation: 'second' },
      ]),
    ]);
    expect(calls.map((c) => c.result)).toEqual(['first', 'second']);
  });

  it('matches the right tool_call by toolCallId when several are present', () => {
    const action = {
      tool: 'second',
      toolInput: {},
      toolCallId: 'id-2',
      messageLog: [
        {
          tool_calls: [
            { id: 'id-1', args: { a: 1 } },
            { id: 'id-2', args: { b: 2 } },
          ],
        },
      ],
    };
    const calls = extractToolCalls([agentSource([{ action, observation: 'x' }])]);
    expect(calls[0].arguments).toEqual({ b: 2 });
  });

  it('ignores sources without intermediateSteps and skipped sources', () => {
    const skipped: SpanSource = {
      nodeName: 'AI Agent',
      type: 'agent',
      status: 'skipped',
      items: [],
    };
    const plain: SpanSource = {
      nodeName: 'HTTP Request',
      type: 'http',
      status: 'success',
      items: [{ ok: true }],
    };
    expect(extractToolCalls([skipped, plain])).toEqual([]);
  });
});

describe('resolveModelIdentities', () => {
  const agentType = '@n8n/n8n-nodes-langchain.agent';
  const wire = (...models: string[]): WorkflowConnections =>
    Object.fromEntries(
      models.map((name) => [name, { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] }]),
    );
  const agent = (items: SpanSource['items'] = [{ output: 'hi' }]): SpanSource => ({
    nodeName: 'Agent',
    type: agentType,
    status: 'success',
    items,
  });
  const model = (nodeName: string, parameters?: SpanSource['parameters']): SpanSource => ({
    nodeName,
    type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
    status: 'success',
    items: [],
    parameters,
  });

  it.each([
    ['model.value', { model: { __rl: true, mode: 'list', value: 'gpt-4o-mini' } }, 'gpt-4o-mini'],
    ['model string', { model: 'claude-sonnet-4' }, 'claude-sonnet-4'],
    ['modelName', { modelName: 'models/gemini-2.0-flash' }, 'models/gemini-2.0-flash'],
  ])('reads a literal from %s', (_shape, parameters, expected) => {
    const identities = resolveModelIdentities([agent(), model('LM', parameters)], wire('LM'));
    expect(identities.get('LM')).toBe(expected);
  });

  it.each([
    ['an expression', { model: '={{ $json.model }}' }],
    ['a masked value', { model: '[REDACTED]' }],
    ['an empty value', { model: { value: '' } }],
    ['a masked model beside a literal modelName', { model: '[REDACTED]', modelName: 'leak' }],
    ['an expression beside a literal modelName', { model: '={{ $json.m }}', modelName: 'other' }],
  ])('emits nothing for %s', (_case, parameters) => {
    expect(resolveModelIdentities([agent(), model('LM', parameters)], wire('LM')).size).toBe(0);
  });

  it('emits nothing when two models are wired to the consumer', () => {
    const sources = [
      agent(),
      model('LM A', { model: 'gpt-4o' }),
      model('LM B', { model: 'gpt-4o-mini' }),
    ];
    expect(resolveModelIdentities(sources, wire('LM A', 'LM B')).size).toBe(0);
  });

  it('emits nothing for the whole trace when one captured consumer cannot resolve', () => {
    const connections: WorkflowConnections = {
      'LM A': { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] },
      'LM B': { ai_languageModel: [[{ node: 'Agent B', type: 'ai_languageModel' }]] },
    };
    const agentB: SpanSource = { ...agent(), nodeName: 'Agent B' };
    const sources = [
      agent(),
      agentB,
      model('LM A', { model: 'gpt-4o' }),
      model('LM B', { model: '={{ $json.m }}' }),
    ];
    expect(resolveModelIdentities(sources, connections).size).toBe(0);
  });

  it('emits nothing when a sub-node consumer runs on a second model', () => {
    const connections: WorkflowConnections = {
      'LM A': { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] },
      'LM B': { ai_languageModel: [[{ node: 'Fixing Parser', type: 'ai_languageModel' }]] },
      'Fixing Parser': { ai_outputParser: [[{ node: 'Agent', type: 'ai_outputParser' }]] },
    };
    const sources = [
      agent(),
      model('Fixing Parser', {}),
      model('LM A', { model: 'gpt-4o' }),
      model('LM B', { model: 'gpt-4o-mini' }),
    ];
    expect(resolveModelIdentities(sources, connections).size).toBe(0);
  });

  it('emits nothing when an AI tool consumer, absent from the sources, holds a model', () => {
    const connections: WorkflowConnections = {
      'LM A': { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] },
      'LM B': { ai_languageModel: [[{ node: 'Agent Tool', type: 'ai_languageModel' }]] },
    };
    const sources = [agent(), model('LM A', { model: 'gpt-4o' }), model('LM B', { model: 'gpt-4o-mini' })];
    expect(resolveModelIdentities(sources, connections).size).toBe(0);
  });

  it('still emits one model when a sub-node consumer runs on the same one', () => {
    const connections: WorkflowConnections = {
      LM: {
        ai_languageModel: [
          [
            { node: 'Agent', type: 'ai_languageModel' },
            { node: 'Fixing Parser', type: 'ai_languageModel' },
          ],
        ],
      },
    };
    const sources = [agent(), model('Fixing Parser', {}), model('LM', { model: 'gpt-4o' })];
    expect([...resolveModelIdentities(sources, connections)]).toEqual([['LM', 'gpt-4o']]);
  });

  it('emits nothing for a model selector wired to several models', () => {
    const connections: WorkflowConnections = {
      'LM A': { ai_languageModel: [[{ node: 'Selector', type: 'ai_languageModel' }]] },
      'LM B': { ai_languageModel: [[{ node: 'Selector', type: 'ai_languageModel' }]] },
      Selector: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] },
    };
    const sources = [
      agent(),
      model('Selector', {}),
      model('LM A', { model: 'gpt-4o' }),
      model('LM B', { model: 'gpt-4o-mini' }),
    ];
    expect(resolveModelIdentities(sources, connections).size).toBe(0);
  });

  it('resolves a model shared by two captured agents once', () => {
    const connections: WorkflowConnections = {
      LM: {
        ai_languageModel: [
          [
            { node: 'Agent', type: 'ai_languageModel' },
            { node: 'Agent B', type: 'ai_languageModel' },
          ],
        ],
      },
    };
    const sources = [agent(), { ...agent(), nodeName: 'Agent B' }, model('LM', { model: 'gpt-4o' })];
    expect([...resolveModelIdentities(sources, connections)]).toEqual([['LM', 'gpt-4o']]);
  });

  it('emits nothing when two consumers use different models, whatever their order', () => {
    const connections: WorkflowConnections = {
      'LM A': { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel' }]] },
      'LM B': { ai_languageModel: [[{ node: 'Agent B', type: 'ai_languageModel' }]] },
    };
    const sources = [
      agent(),
      { ...agent(), nodeName: 'Agent B' },
      model('LM A', { model: 'gpt-4o' }),
      model('LM B', { model: 'gpt-4o-mini' }),
    ];
    expect(resolveModelIdentities(sources, connections).size).toBe(0);
    expect(resolveModelIdentities([...sources].reverse(), connections).size).toBe(0);
  });

  it('emits nothing for a model that did not run', () => {
    const sources = [agent(), { ...model('LM', { model: 'gpt-4o' }), status: 'skipped' as const }];
    expect(resolveModelIdentities(sources, wire('LM')).size).toBe(0);
  });

  it('emits nothing when the consumer captured no output', () => {
    const sources = [agent([]), model('LM', { model: 'gpt-4o' })];
    expect(resolveModelIdentities(sources, wire('LM')).size).toBe(0);
  });

  it('adds the chat operation and request model to the model span only', () => {
    const sources = [agent(), model('LM', { model: 'gpt-4o' })];
    const identities = resolveModelIdentities(sources, wire('LM'));
    const spans = buildCanonicalTracePayload(sources, 'wf', {}, '', {}, [], undefined, identities)
      .spans;
    expect(spans.find((s) => s.name === 'LM')?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'gpt-4o',
    });
    expect(spans.find((s) => s.name === 'Agent')?.attributes).not.toHaveProperty(
      'gen_ai.request.model',
    );
  });
});
