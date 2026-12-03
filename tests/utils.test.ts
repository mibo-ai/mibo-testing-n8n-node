import type { IExecuteFunctions, INode } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import {
  MiboTestingApi,
  MIBO_API_URL_EXPRESSION,
  MIBO_HTTPS_URL_PATTERN,
  MIBO_LOOPBACK_HTTP_URL_PATTERN,
} from '../credentials/MiboTestingApi.credentials';
import {
  agentsMissingIntermediateSteps,
  buildParentMap,
  buildSubNodeNames,
  buildToolNodeNames,
  fetchWorkflow,
  findRequestIdInData,
  isValidUUID,
  normalizeServerUrl,
  resolveMiboApiUrl,
  safeStringify,
} from '../nodes/MiboTesting/utils';

describe('isValidUUID', () => {
  it('accepts valid v4 UUIDs', () => {
    expect(isValidUUID('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
  });

  it('accepts valid v7 UUIDs', () => {
    expect(isValidUUID('019469a5-cb6b-7c5e-9e6a-1a2b3c4d5e6f')).toBe(true);
    expect(isValidUUID('01946a00-0000-7000-8000-000000000000')).toBe(true);
  });

  it('accepts uppercase UUIDs', () => {
    expect(isValidUUID('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
  });

  it('rejects invalid UUIDs', () => {
    expect(isValidUUID('')).toBe(false);
    expect(isValidUUID('not-a-uuid')).toBe(false);
    expect(isValidUUID('550e8400-e29b-41d4-a716')).toBe(false);
    expect(isValidUUID('550e8400e29b41d4a716446655440000')).toBe(false);
  });
});

describe('normalizeServerUrl', () => {
  it('removes trailing slashes', () => {
    expect(normalizeServerUrl('https://api.example.com/')).toBe('https://api.example.com');
    expect(normalizeServerUrl('https://api.example.com///')).toBe('https://api.example.com');
  });

  it('trims whitespace', () => {
    expect(normalizeServerUrl('  https://api.example.com  ')).toBe('https://api.example.com');
  });

  it('handles combined whitespace and trailing slashes', () => {
    expect(normalizeServerUrl('  https://api.example.com/  ')).toBe('https://api.example.com');
  });

  it('returns clean URL unchanged', () => {
    expect(normalizeServerUrl('https://api.example.com')).toBe('https://api.example.com');
  });
});

describe('findRequestIdInData', () => {
  it('finds x-request-id in direct headers', () => {
    const data = { headers: { 'x-request-id': 'abc-123' } };
    expect(findRequestIdInData(data)).toBe('abc-123');
  });

  it('finds X-Request-Id case-insensitively', () => {
    const data = { headers: { 'X-Request-Id': 'abc-123' } };
    expect(findRequestIdInData(data)).toBe('abc-123');
  });

  it('finds x-request-id in nested objects', () => {
    const data = {
      body: {
        nested: {
          headers: { 'x-request-id': 'deep-id' },
        },
      },
    };
    expect(findRequestIdInData(data)).toBe('deep-id');
  });

  it('does not overflow the stack on very deeply nested data', () => {
    let deep: Record<string, unknown> = { headers: { 'x-request-id': 'too-deep' } };
    for (let i = 0; i < 10_000; i++) deep = { child: deep };
    expect(() => findRequestIdInData(deep)).not.toThrow();
    expect(findRequestIdInData(deep)).toBeUndefined();
    expect(findRequestIdInData({ a: { b: { headers: { 'x-request-id': 'shallow' } } }, deep })).toBe('shallow');
  });

  it('returns undefined when no headers present', () => {
    const data = { body: 'hello', status: 200 };
    expect(findRequestIdInData(data)).toBeUndefined();
  });

  it('returns undefined when headers exist but no x-request-id', () => {
    const data = { headers: { 'content-type': 'application/json' } };
    expect(findRequestIdInData(data)).toBeUndefined();
  });

  it('does not recurse into arrays', () => {
    const data = { items: [{ headers: { 'x-request-id': 'in-array' } }] };
    expect(findRequestIdInData(data)).toBeUndefined();
  });
});

describe('buildParentMap', () => {
  it('maps each downstream node to its first upstream source', () => {
    const connections = {
      Webhook: { main: [[{ node: 'HTTP Request' }]] },
      'HTTP Request': { main: [[{ node: 'AI Agent' }]] },
    };
    const parents = buildParentMap(connections);
    expect(parents).toEqual({ 'HTTP Request': 'Webhook', 'AI Agent': 'HTTP Request' });
  });

  it('keeps the first parent when a node has multiple incoming edges', () => {
    const connections = {
      Source1: { main: [[{ node: 'Merge' }]] },
      Source2: { main: [[{ node: 'Merge' }]] },
    };
    const parents = buildParentMap(connections);
    expect(parents.Merge).toBe('Source1');
  });

  it('nests AI sub-nodes under the node they feed, keeping the agent on its main parent', () => {
    const connections = {
      Tool: { ai_tool: [[{ node: 'AI Agent' }]] },
      'Chat Model': { ai_languageModel: [[{ node: 'AI Agent' }]] },
      'HTTP Request': { main: [[{ node: 'AI Agent' }]] },
    };
    const parents = buildParentMap(connections);
    // The Agent keeps its main upstream node as parent...
    expect(parents['AI Agent']).toBe('HTTP Request');
    // ...while the model/tool nest under the Agent they feed.
    expect(parents.Tool).toBe('AI Agent');
    expect(parents['Chat Model']).toBe('AI Agent');
  });

  it('returns empty map for empty connections', () => {
    expect(buildParentMap({})).toEqual({});
  });
});

describe('buildSubNodeNames', () => {
  it('collects nodes that feed a parent via non-main connections', () => {
    const connections = {
      Webhook: { main: [[{ node: 'AI Agent' }]] },
      'Chat Model': { ai_languageModel: [[{ node: 'AI Agent' }]] },
      'Date & Time': { ai_tool: [[{ node: 'AI Agent' }]] },
    };
    const subNodes = buildSubNodeNames(connections);
    expect(subNodes.has('Chat Model')).toBe(true);
    expect(subNodes.has('Date & Time')).toBe(true);
    expect(subNodes.has('Webhook')).toBe(false);
  });

  it('returns an empty set for empty connections', () => {
    expect(buildSubNodeNames({}).size).toBe(0);
  });
});

describe('agentsMissingIntermediateSteps', () => {
  const connections = { Tool: { ai_tool: [[{ node: 'AI Agent' }]] } };

  it('flags an agent with tools whose returnIntermediateSteps is not enabled', () => {
    const nodes = [{ name: 'AI Agent', type: 'agent', parameters: { options: {} } }];
    expect(agentsMissingIntermediateSteps(connections, nodes)).toEqual(['AI Agent']);
  });

  it('does not flag an agent that enabled returnIntermediateSteps', () => {
    const nodes = [
      { name: 'AI Agent', type: 'agent', parameters: { options: { returnIntermediateSteps: true } } },
    ];
    expect(agentsMissingIntermediateSteps(connections, nodes)).toEqual([]);
  });

  it('returns empty when no tools are wired', () => {
    expect(agentsMissingIntermediateSteps({}, [])).toEqual([]);
  });
});

describe('buildToolNodeNames', () => {
  it('collects only ai_tool sources, not models or memory', () => {
    const connections = {
      'Date & Time': { ai_tool: [[{ node: 'AI Agent' }]] },
      'Chat Model': { ai_languageModel: [[{ node: 'AI Agent' }]] },
      Memory: { ai_memory: [[{ node: 'AI Agent' }]] },
      Webhook: { main: [[{ node: 'AI Agent' }]] },
    };
    const tools = buildToolNodeNames(connections);
    expect(tools.has('Date & Time')).toBe(true);
    expect(tools.has('Chat Model')).toBe(false);
    expect(tools.has('Memory')).toBe(false);
    expect(tools.has('Webhook')).toBe(false);
  });
});

describe('safeStringify', () => {
  it('stringifies plain objects', () => {
    expect(safeStringify({ a: 1 })).toBe('{"a":1}');
  });

  it('coerces BigInt to string instead of throwing', () => {
    const result = safeStringify({ big: 9007199254740993n });
    expect(result).toContain('9007199254740993');
  });

  it('replaces JSON nested deeper than the server accepts with a marker and never throws', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 5000; i++) deep = { next: deep };
    const result = safeStringify(deep);
    expect(result).toContain('truncated');
    expect(result.split('{').length).toBeLessThan(100);
  });
});

describe('fetchWorkflow', () => {
  const makeNode = (httpRequest: ReturnType<typeof vi.fn>) =>
    ({
      getNode: () => ({ name: 'Mibo Testing', type: 'miboTesting' }) as INode,
      helpers: { httpRequest },
    }) as unknown as IExecuteFunctions;

  it('returns nodes and connections on a valid response', async () => {
    const httpRequest = vi.fn(async () => ({
      nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} }],
      connections: { Webhook: { main: [] } },
    }));
    const result = await fetchWorkflow(makeNode(httpRequest), 'http://localhost:5678/api/v1', 'key', 'wf-1');
    expect(result.nodes).toEqual([
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} },
    ]);
    expect(result.connections).toEqual({ Webhook: { main: [] } });
  });

  it('throws NodeApiError preserving the HTTP status when the request fails', async () => {
    const httpRequest = vi.fn(async () => {
      throw { message: 'Request failed', response: { status: 403 } };
    });
    const node = makeNode(httpRequest);
    await expect(fetchWorkflow(node, 'http://localhost:5678/api/v1', 'key', 'wf-1')).rejects.toThrow(
      NodeApiError,
    );
    await expect(
      fetchWorkflow(node, 'http://localhost:5678/api/v1', 'key', 'wf-1'),
    ).rejects.toMatchObject({ httpCode: '403' });
  });

  it('tells the user the n8n API key was rejected on an auth failure', async () => {
    const httpRequest = vi.fn(async () => {
      throw { message: 'Request failed', response: { status: 401, data: { message: 'unauthorized' } } };
    });
    await expect(
      fetchWorkflow(makeNode(httpRequest), 'http://localhost:5678/api/v1', 'key', 'wf-1'),
    ).rejects.toMatchObject({
      message: 'n8n rejected the n8n API key',
      description: expect.stringContaining('workflow:read'),
    });
  });

  it('keeps the actionable description when the connection is refused', async () => {
    const httpRequest = vi.fn(async () => {
      throw { message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' };
    });
    const node = makeNode(httpRequest);
    await expect(
      fetchWorkflow(node, 'http://localhost:5678/api/v1', 'key', 'wf-1'),
    ).rejects.toMatchObject({ description: expect.stringContaining('n8n API Key') });
  });

  it('rethrows the NodeOperationError when the response shape is invalid', async () => {
    const httpRequest = vi.fn(async () => ({ nodes: 'not-an-array' }));
    const node = makeNode(httpRequest);
    await expect(
      fetchWorkflow(node, 'http://localhost:5678/api/v1', 'key', 'wf-1'),
    ).rejects.toThrow(NodeOperationError);
    await expect(
      fetchWorkflow(node, 'http://localhost:5678/api/v1', 'key', 'wf-1'),
    ).rejects.toThrow('Unexpected response from n8n API');
  });
});

describe('resolveMiboApiUrl', () => {
  const fakeNode = { getNode: () => ({ name: 'Mibo Testing' }) as INode } as unknown as IExecuteFunctions;

  it.each([undefined, null, '', '   '])('falls back to the default for %j', (value) => {
    expect(resolveMiboApiUrl(fakeNode, value)).toBe('https://api.mibo-ai.com');
  });

  it('normalizes whitespace and trailing slashes', () => {
    expect(resolveMiboApiUrl(fakeNode, ' https://mibo.example.com/// ')).toBe('https://mibo.example.com');
  });

  it.each(['http://localhost:3001', 'http://127.0.0.1:3001/', 'http://[::1]:3001'])(
    'allows http for loopback %s',
    (url) => {
      expect(resolveMiboApiUrl(fakeNode, url)).toBe(url.replace(/\/$/, ''));
    },
  );

  it.each([
    'http://mibo.example.com',
    'http://localhost.evil.com',
    'ftp://mibo.example.com',
    'mibo.example.com',
    'https://user:pass@mibo.example.com',
  ])('rejects %s', (url) => {
    expect(() => resolveMiboApiUrl(fakeNode, url)).toThrow();
  });

  it.each([
    'https://mibo.example.com/?x=1',
    'https://mibo.example.com#frag',
    'https://mibo.example.com/v1?',
    'http://localhost\\@evil.com',
    'https://mibo.example.com/a b',
  ])('rejects query, fragment or ambiguous syntax in %s', (url) => {
    expect(() => resolveMiboApiUrl(fakeNode, url)).toThrow();
  });

  it('returns the parsed origin and path', () => {
    expect(resolveMiboApiUrl(fakeNode, 'HTTPS://API.Mibo-AI.com:443/')).toBe('https://api.mibo-ai.com');
    expect(resolveMiboApiUrl(fakeNode, 'https://mibo.example.com/v1/')).toBe('https://mibo.example.com/v1');
  });

  it('never echoes the URL in the error', () => {
    expect(() => resolveMiboApiUrl(fakeNode, 'http://secret-host.example.com')).toThrow(/must use https/);
    expect(() => resolveMiboApiUrl(fakeNode, 'http://secret-host.example.com')).not.toThrow(/secret-host/);
  });
});

describe('credential test base URL rule', () => {
  // The credential test expression embeds these patterns; n8n expressions cannot call new URL.
  const accepted = (value: string) =>
    MIBO_HTTPS_URL_PATTERN.test(value) || MIBO_LOOPBACK_HTTP_URL_PATTERN.test(value);

  it.each([
    'https://api.mibo-ai.com',
    'https://mibo.example.com/v1',
    'http://localhost:3001',
    'http://127.0.0.1:3001/v1',
    'http://[::1]:3001',
  ])('accepts %s', (value) => {
    expect(accepted(value)).toBe(true);
  });

  it.each([
    'http://mibo.example.com',
    'http://localhost.evil.com',
    'http://localhost@evil.com',
    'https://user:pw@mibo.example.com',
    'https://mibo.example.com/?x=1',
    'https://mibo.example.com#f',
    'https://mibo.example.com\\@evil.com',
    'ftp://mibo.example.com',
    'mibo.example.com',
  ])('rejects %s', (value) => {
    expect(accepted(value)).toBe(false);
  });

  it('embeds both patterns in the credential test expression and falls back to an unrequestable URL', () => {
    expect(MIBO_API_URL_EXPRESSION).toContain(MIBO_HTTPS_URL_PATTERN.source);
    expect(MIBO_API_URL_EXPRESSION).toContain(MIBO_LOOPBACK_HTTP_URL_PATTERN.source);
    expect(MIBO_API_URL_EXPRESSION).toContain("'https://invalid.invalid'");
  });

  it('is wired into the credential test request, which does not follow redirects', () => {
    const { request } = new MiboTestingApi().test;
    expect(request.baseURL).toBe(MIBO_API_URL_EXPRESSION);
    expect(request.disableFollowRedirect).toBe(true);
  });

  it('verifies the key through the authenticated endpoint and explains rejections', () => {
    const { request, rules } = new MiboTestingApi().test;
    expect(request.url).toBe('/public/api-keys/verify');
    expect(request.method).toBe('GET');
    expect(rules).toEqual([
      expect.objectContaining({ type: 'responseCode', properties: expect.objectContaining({ value: 401 }) }),
      expect.objectContaining({ type: 'responseCode', properties: expect.objectContaining({ value: 429 }) }),
    ]);
  });
});
