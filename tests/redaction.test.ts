import type { IDataObject } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import {
  buildRedactionPolicy,
  maskPii,
  REDACTED_VALUE,
  redactCapture,
  validateRedactionPath,
} from '../nodes/MiboTesting/redaction';

describe('validateRedactionPath', () => {
  it('accepts nested paths and one-segment wildcards', () => {
    expect(validateRedactionPath('customers.*.email')).toBe('customers.*.email');
  });

  it('rejects empty segments and unsupported wildcard syntax', () => {
    expect(() => validateRedactionPath('customers..email')).toThrow();
    expect(() => validateRedactionPath('.email')).toThrow();
    expect(() => validateRedactionPath('email*')).toThrow();
    expect(() => validateRedactionPath('customers[0].email')).toThrow();
  });
});

describe('redactCapture', () => {
  const source = {
    nodeName: 'Agent',
    type: 'agent',
    status: 'success' as const,
    parameters: {
      headers: { Authorization: 'Bearer secret-token', 'x-api-key': 'api-secret' },
      totalTokens: 12,
    },
    items: [
      {
        customers: [
          { email: 'alice@example.com', name: 'Alice' },
          { email: 'bob@example.com', name: 'Bob' },
        ],
        intermediateSteps: [
          {
            action: {
              tool: 'lookupCustomer',
              toolInput: { email: 'tool@example.com', query: 'safe' },
            },
          },
        ],
      },
    ],
  };

  it('redacts automatic secret keys while preserving shape and usage fields', () => {
    const policy = buildRedactionPolicy(true, false, {}, false);
    const result = redactCapture([source], {
      workflowId: 'workflow-1',
      workflowName: 'Workflow',
      timestamp: '2026-01-01T00:00:00.000Z',
      metadata: { password: 'metadata-secret' },
    }, policy);

    expect(result.sources[0].parameters).toEqual({
      headers: { Authorization: REDACTED_VALUE, 'x-api-key': REDACTED_VALUE },
      totalTokens: 12,
    });
    expect(result.sources[0].items[0].intermediateSteps).toEqual([
      {
        action: {
          tool: 'lookupCustomer',
          toolInput: { email: 'tool@example.com', query: 'safe' },
        },
      },
    ]);
    expect(result.summary).toMatchObject({
      automaticEnabled: true,
      manualEnabled: false,
      automaticMatches: 3,
      valuesRedacted: 3,
    });
  });

  it('recognizes safe dynamic secret-name patterns without masking token metrics', () => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture(
      [
        {
          ...source,
          items: [
            {
              databasePassword: 'db-secret',
              sessionToken: 'session-secret',
              mySecret: 'custom-secret',
              aiKey: 'ai-secret',
              openAiKey: 'openai-secret',
              llmKey: 'llm-secret',
              ordinaryKey: 'not-a-secret',
              gen_ai_key: 'semantic-attribute',
              gen_ai_message: { role: 'user', content: 'safe message' },
              promptTokens: 10,
              totalTokens: 12,
            },
          ],
        },
      ],
      {},
      policy,
    );

    expect(result.sources[0].items[0]).toMatchObject({
      databasePassword: REDACTED_VALUE,
      sessionToken: REDACTED_VALUE,
      mySecret: REDACTED_VALUE,
      aiKey: REDACTED_VALUE,
      openAiKey: REDACTED_VALUE,
      llmKey: REDACTED_VALUE,
      ordinaryKey: 'not-a-secret',
      gen_ai_key: 'semantic-attribute',
      gen_ai_message: { role: 'user', content: 'safe message' },
      promptTokens: 10,
      totalTokens: 12,
    });
  });

  it('redacts manual paths through arrays and nested tool arguments', () => {
    const policy = buildRedactionPolicy(true, true, {
      fieldPaths: [{ path: 'customers.*.email' }],
    } as unknown as IDataObject, false);
    const result = redactCapture([source], {
      workflowId: 'workflow-1',
      workflowName: 'Workflow',
      timestamp: '2026-01-01T00:00:00.000Z',
      user: { email: 'metadata@example.com' },
    }, policy);

    expect(result.sources[0].items[0].customers).toEqual([
      { email: REDACTED_VALUE, name: 'Alice' },
      { email: REDACTED_VALUE, name: 'Bob' },
    ]);
    const intermediateSteps = result.sources[0].items[0].intermediateSteps as IDataObject[];
    expect((intermediateSteps[0] as IDataObject).action).toEqual({
      tool: 'lookupCustomer',
      toolInput: { email: 'tool@example.com', query: 'safe' },
    });
    expect((result.metadata as IDataObject).user).toEqual({ email: 'metadata@example.com' });
    expect(result.metadata.workflowId).toBe('workflow-1');
    expect(result.summary.manualMatches).toBe(2);
  });

  it('continues a deep search below a partial selector match', () => {
    const policy = buildRedactionPolicy(false, true, {
      fieldPaths: [{ path: 'customer.email' }],
    } as unknown as IDataObject);
    const result = redactCapture(
      [
        {
          ...source,
          items: [{ customer: { nested: { customer: { email: 'private@example.com' } } } }],
        },
      ],
      {},
      policy,
    );

    expect(result.sources[0].items[0].customer).toEqual({
      nested: { customer: { email: REDACTED_VALUE } },
    });
  });

  it('leaves capture values unchanged when both modes are disabled', () => {
    const policy = buildRedactionPolicy(false, false, {}, false);
    const result = redactCapture([source], { workflowId: 'workflow-1' }, policy);

    expect(result.sources[0]).toEqual(source);
    expect(result.summary.valuesRedacted).toBe(0);
  });
});

describe('redactCapture on deeply nested data', () => {
  const nest = (levels: number): string => '['.repeat(levels) + ']'.repeat(levels);
  const run = (observation: unknown, item: IDataObject = {}) =>
    redactCapture(
      [
        {
          nodeName: 'Agent',
          type: 'agent',
          status: 'success',
          items: [{ ...item, intermediateSteps: [{ observation }] }],
        },
      ],
      {},
      buildRedactionPolicy(true, true, { selectors: 'a.b' }),
    );

  it.each([3000, 10000])('does not throw on a JSON string nested %i levels', (levels) => {
    const { sources } = run(nest(levels));
    expect(JSON.stringify(sources)).toContain('nested too deeply');
  });

  it.each([3000, 10000])('does not throw on a structure nested %i levels', (levels) => {
    let deep: unknown = 'x';
    for (let i = 0; i < levels; i++) deep = { a: deep };
    expect(() => run(deep, { payload: deep as IDataObject })).not.toThrow();
  });
});

describe('maskPii', () => {
  it.each([
    ['Contact alice@example.com today', 'Contact [email] today'],
    ['mail first.last+tag@sub.example.co.uk.', 'mail [email].'],
    ['call +34 612 345 678 now', 'call [phone] now'],
    ['call +1 (555) 123-4567', 'call [phone]'],
    ['call +34612345678', 'call [phone]'],
    ['call (555) 123-4567 or 555-123-4567', 'call [phone] or [phone]'],
    ['call 555.123.4567', 'call [phone]'],
    ['card 4111 1111 1111 1111 paid', 'card [card] paid'],
    ['card 4111-1111-1111-1111', 'card [card]'],
    ['card 5555555555554444', 'card [card]'],
    ['amex 378282246310005', 'amex [card]'],
  ])('masks %s', (input, expected) => {
    expect(maskPii(input).value).toBe(expected);
  });

  it.each([
    '550e8400-e29b-41d4-a716-446655440000',
    '4bf92f3568bd4a1f9c3a5e1d2b7f8a90',
    '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    '2026-11-30T10:15:30.123Z',
    '2026-11-30T10:15:30+01:00',
    '2026-11-30T10:15:30+0100',
    '1732960000000',
    '1732960000000000',
    'Total: $1,234.56 (+12.50 tax)',
    'ORD-123-456-7890',
    'order 20261130123456',
    'order #1234567890',
    'version 2.1.0 build 12.34.56',
    'req_1234567890abcdef',
    'user@localhost',
    '@mention and a @ b',
    '4111111111111112',
    '9111111111111111',
    '123-45-6789',
  ])('leaves %s unchanged', (input) => {
    const result = maskPii(input);
    expect(result.value).toBe(input);
    expect(result.matches).toBe(0);
  });

  it('counts every mask', () => {
    expect(maskPii('a@b.io, c@d.io and +34 612 345 678').matches).toBe(3);
  });

  it('stays linear on long adversarial input', () => {
    const start = Date.now();
    maskPii(`${'a.'.repeat(50_000)}@${'1 '.repeat(50_000)}`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('default PII masking in redactCapture', () => {
  const sourceWith = (items: IDataObject[]) => ({
    nodeName: 'Agent',
    type: 'agent',
    status: 'success' as const,
    items,
  });
  const metadata = { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' };
  const items = [
    {
      output: 'Reach me at bob@example.com',
      intermediateSteps: [
        {
          observation: JSON.stringify([
            { response: JSON.stringify({ contact: 'call +34 612 345 678', id: 'req_42' }) },
          ]),
        },
      ],
    },
  ];

  it('masks PII in outputs, metadata and JSON strings inside tool results', () => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture([sourceWith(items)], { ...metadata, note: 'x@y.io' }, policy);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('bob@example.com');
    expect(serialized).not.toContain('612 345 678');
    expect(serialized).not.toContain('x@y.io');
    expect(serialized).toContain('[email]');
    expect(serialized).toContain('[phone]');
    expect(serialized).toContain('req_42');
    expect(result.summary).toMatchObject({ piiEnabled: true });
    expect(result.summary.valuesRedacted).toBeGreaterThanOrEqual(3);
  });

  it('masks PII even when secret protection is off', () => {
    const policy = buildRedactionPolicy(false, false, {});
    const result = redactCapture([sourceWith([{ output: 'bob@example.com', password: 'p' }])], metadata, policy);
    expect(result.sources[0].items[0]).toEqual({ output: '[email]', password: 'p' });
  });

  it('keeps raw values when PII masking is turned off', () => {
    const policy = buildRedactionPolicy(true, false, {}, false);
    const result = redactCapture([sourceWith(items)], metadata, policy);
    const serialized = JSON.stringify(result.sources);
    expect(serialized).toContain('bob@example.com');
    expect(serialized).toContain('612 345 678');
    expect(result.summary).toMatchObject({ piiEnabled: false, valuesRedacted: 0 });
  });
});
