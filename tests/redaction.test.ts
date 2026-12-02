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
    // Fable's failing samples: a card beside an expiry, a CVV or a leading number.
    ['tarjeta 4111 1111 1111 1111 12/27', 'tarjeta [card] 12/27'],
    ['4111111111111111 12/27', '[card] 12/27'],
    ['4111 1111 1111 1111 123', '[card] 123'],
    ['4111 1111 1111 1111 12/27 123', '[card] 12/27 123'],
    ['5555 5555 5555 4444 03/28', '[card] 03/28'],
    ['3782 822463 10005 1234', '[card] 1234'],
    ['ticket 7 4111 1111 1111 1111', 'ticket 7 [card]'],
    ['paid 100 4111 1111 1111 1111', 'paid 100 [card]'],
    ['id 42 4111111111111111', 'id 42 [card]'],
    ['4111-1111-1111-1111-123', '[card]-123'],
    ['Ana Lopez +34 612 345 678 4111 1111 1111 1111 12/27 123', 'Ana Lopez [phone] [card] 12/27 123'],
    // Fable's failing phone samples.
    ['+34 612 345 678 28001 Madrid', '[phone] 28001 Madrid'],
    ['Tel: +34 612 345 678\n28001 Madrid', 'Tel: [phone]\n28001 Madrid'],
    ['+34 612 345 678\t28001', '[phone]\t28001'],
    ['+34612345678 612345678', '[phone] 612345678'],
    ['+54 9 11 5555 1234 2026-11-30', '[phone] 2026-11-30'],
    ['Contact alice@example.com today', 'Contact [email] today'],
    ['mail first.last+tag@sub.example.co.uk.', 'mail [email].'],
    ['call +34 612 345 678 now', 'call [phone] now'],
    ['call +1 (555) 123-4567', 'call [phone]'],
    ['call +34612345678', 'call [phone]'],
    ['whatsapp:+5491155551234', 'whatsapp:[phone]'],
    ['call (555) 123-4567 or 555-123-4567', 'call [phone] or [phone]'],
    ['call 555.123.4567', 'call [phone]'],
    ['card 4111 1111 1111 1111 paid', 'card [card] paid'],
    ['card 4111-1111-1111-1111', 'card [card]'],
    ['card 5555555555554444', 'card [card]'],
    ['amex 378282246310005', 'amex [card]'],
    // LatAm and Spain local layouts.
    ['11 5555-1234', '[phone]'],
    ['15 5555-1234', '[phone]'],
    ['011 5555-1234', '[phone]'],
    ['(011) 4555-1234', '[phone]'],
    ['011-4555-1234', '[phone]'],
    ['54 9 11 5555-1234', '[phone]'],
    ['612 345 678', '[phone]'],
    ['612-345-678', '[phone]'],
    ['612 34 56 78', '[phone]'],
    ['55 1234 5678', '[phone]'],
    ['(55) 1234-5678', '[phone]'],
    ['(11) 91234-5678', '[phone]'],
    ['11 91234-5678', '[phone]'],
    ['tel 612 345 678.', 'tel [phone].'],
    // National layouts shared with the workspace redaction engine.
    // No-break (U+00A0), narrow no-break (U+202F) and thin (U+2009) spaces join groups like a plain space.
    ['Appelez le 06\u00A012\u00A034\u00A056\u00A078 svp', 'Appelez le [phone] svp'],
    ['Appelez le 06\u202F12\u202F34\u202F56\u202F78 svp', 'Appelez le [phone] svp'],
    ['Appelez le 06\u200912\u200934\u200956\u200978 svp', 'Appelez le [phone] svp'],
    ['Tel +33\u00A06\u00A012\u00A034\u00A056\u00A078', 'Tel [phone]'],
    ['Tel +33\u202F6\u202F12\u202F34\u202F56\u202F78', 'Tel [phone]'],
    ['Llame al 612\u00A0345\u00A0678', 'Llame al [phone]'],
    ['Call 555\u00A0123\u00A04567', 'Call [phone]'],
    ['(555)\u202F123-4567', '[phone]'],
    ['11\u00A091234-5678', '[phone]'],
    ['Tel 11\u202F91234-5678', 'Tel [phone]'],
    ['06 12\u00A034 56\u00A078', '[phone]'],
    ['06\u00A012\u202F34\u00A056\u202F78', '[phone]'],
    ['612 34\u00A056 78', '[phone]'],
    ['06 12 34 56 78', '[phone]'],
    ['call 01.23.45.67.89 now', 'call [phone] now'],
    ['0171 2345678', '[phone]'],
    ['0171-2345678', '[phone]'],
    ['030 123456', '[phone]'],
    ['0151 234 56789', '[phone]'],
    ['07911 123456', '[phone]'],
    ['020 7946 0958', '[phone]'],
    ['0121 496 0000', '[phone]'],
    ['02 1234 5678', '[phone]'],
    ['06 1234 5678', '[phone]'],
    ['021 123 4567', '[phone]'],
    ['912 345 678', '[phone]'],
    ['612.34.56.78', '[phone]'],
    ['order 612.34.56.78', 'order 612.34.56.78'],
    ['id 612 34 56 78', 'id 612 34 56 78'],
    // US, LatAm and `+` numbers are masked after a reference keyword.
    ['order 555-123-4567', 'order [phone]'],
    ['ref 11 5555-1234', 'ref [phone]'],
    ['id +34 612 345 678', 'id [phone]'],
    ['06.12.34.56.78', '[phone]'],
    ['Tel 0171 2345678', 'Tel [phone]'],
    ['ref 06 12 34 56 78 and call 06 12 34 56 78', 'ref 06 12 34 56 78 and call [phone]'],
    // WhatsApp identifiers.
    ['5491155551234@s.whatsapp.net', '[phone]'],
    ['5491155551234@c.us', '[phone]'],
    ['5491155551234-1612345678@g.us', '[phone]'],
    ['https://wa.me/5491155551234', 'https://wa.me/[phone]'],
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
    '2026-11-30 10:15:30',
    '1732960000000',
    '1732960000000000',
    'Total: $1,234.56 (+12.50 tax)',
    '1.234.567,89 EUR',
    'ORD-123-456-7890',
    'order 20261130123456',
    'order #1234567890',
    'version 2.1.0 build 12.34.56',
    'node@20.11.1 react@18.3.1 n8n-nodes-base.httpRequest@4.2',
    'req_1234567890abcdef',
    'gpt-4o-2024-08-06 claude-3-5-sonnet-20241022',
    'user@localhost',
    '@mention and a @ b',
    '4111111111111112',
    '9111111111111111',
    '123-45-6789',
    '-34.603722,-58.381592',
    'lat +34.052235, lon -118.243683',
    '10.0.19045.3803',
    '2026-11-30 2026-12-31',
    '1234 5678 9012 3456 7890 1234',
    '5491155551234',
    '612345678',
    'seq 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20',
    'dates 2026 11 30 2026 12 01 2026 12 02',
    '2026-11-30 2026-12-01 2026-12-02',
    '2024-2025 season, 1000-2000 units',
    'pages 12 2020-2030',
    // Order numbers, prices, dates, times and IDs that sit near national layouts.
    'order 0171234567',
    'order 06 12',
    'Order 2026 12 02 15 30 45',
    'at 10 30 45',
    '12/02/2026 15:30',
    '02-12-2026',
    '3 x 12 34 56 78 units',
    'EUR 1 234 567,89',
    'price 1 234 567.89',
    'execution 1234567',
    'wf-0171-2345678',
    'exec_06_12_34_56_78',
    'x 0171 2345678a',
    // Amounts, references and dated values that the national layouts must not take.
    '250 000 000',
    '250\u00A0000\u00A0000',
    '250\u202F000\u202F000',
    '1\u202F234,56 \u20AC',
    '12\u00A0500 \u20AC',
    'Total 250\u00A0000\u00A0000 and 1\u202F234,56 \u20AC and 12\u2009345\u2009678',
    'order 06\u00A012\u00A034\u00A056\u00A078',
    '06.12.26\u00A015.30',
    '699.99 12.50',
    '899.00 49.99',
    'total 899.99 10.00 909.99',
    '720.50 10.25 EUR',
    '650.00-12.50',
    '600 000 000',
    '200.000.000',
    '1 250 000 EUR',
    'invoice 0123 456789',
    'Ref: 0123 456789',
    'order #0123 456789',
    'build 0123.4567.8901',
    '06.12.26 15.30',
    '06 12.34 56.78',
    '612 34.56 78',
    '06.12.2026 15.30',
    '06-12-26 15-30',
    '02.12.26 10.15',
    '15.30 06.12.26',
    '12.05.2026 09.45.30',
  ])('leaves %s unchanged', (input) => {
    const result = maskPii(input);
    expect(result.value).toBe(input);
    expect(result.matches).toBe(0);
  });

  it('masks national layouts in a 1 MB input in linear time', () => {
    const start = Date.now();
    const result = maskPii('call 06 12 34 56 78 or 0171 2345678 now. 06 12 34 56 7a '.repeat(18_000));
    expect(Date.now() - start).toBeLessThan(5000);
    expect(result.matches).toBe(36_000);
  });

  it('counts every mask', () => {
    expect(maskPii('a@b.io, c@d.io and +34 612 345 678').matches).toBe(3);
  });

  it.each([
    ['"a@" repeated', 'a@'.repeat(5_000_000)],
    ['digit groups', '4 '.repeat(5_000_000)],
    ['digit groups ending in a letter', `${'1 '.repeat(5_000_000)}a`],
    ['phone-like groups', '555 123 '.repeat(1_250_000)],
    ['plus groups', '+1 2 '.repeat(2_000_000)],
    ['dashes', '1-'.repeat(5_000_000)],
    ['long local part', `${'a.'.repeat(5_000_000)}@x`],
  ])('stays fast on 10 MB of %s', (_name, input) => {
    const start = Date.now();
    maskPii(input);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe('generic phone keys', () => {
  it.each([
    ['a date', '2026-11-30'],
    ['a name', 'Ana Lopez'],
    ['a city', 'Buenos Aires'],
    ['a range', '1000-2000'],
    ['a number', 1732960000],
    ['a short id', '12345678'],
  ])('leaves %s under from and recipient_id unchanged', (_label, value) => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture(
      [{ nodeName: 'N', type: 't', status: 'success', items: [{ from: value, recipient_id: value }] }],
      { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' },
      policy,
    );
    expect(result.sources[0].items[0]).toEqual({ from: value, recipient_id: value });
  });

  it('masks an email under from through the email rule', () => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture(
      [{ nodeName: 'N', type: 't', status: 'success', items: [{ from: 'ana@example.com' }] }],
      { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' },
      policy,
    );
    expect(result.sources[0].items[0]).toEqual({ from: '[email]' });
  });

  it('masks the WhatsApp id shape, with or without a plus', () => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture(
      [{ nodeName: 'N', type: 't', status: 'success', items: [{ from: '+5491155551234', recipient_id: '34612345678' }] }],
      { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' },
      policy,
    );
    expect(result.sources[0].items[0]).toEqual({ from: '[phone]', recipient_id: '[phone]' });
  });
});

describe('phone-shaped keys', () => {
  it('masks bare-digit WhatsApp ids and numeric phones by key', () => {
    const policy = buildRedactionPolicy(true, false, {});
    const result = redactCapture(
      [
        {
          nodeName: 'WhatsApp Trigger',
          type: 'trigger',
          status: 'success',
          items: [
            {
              wa_id: '5491155551234',
              from: '5491155551234',
              recipient_id: '5491155551234',
              range: { from: 1732960000 },
              contacts: [{ phone: 34612345678, order_id: 5491155551234 }],
              display_phone_number: '34 612 345 678',
              mobile: 'n/a',
            },
          ],
        },
      ],
      { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' },
      policy,
    );
    expect(result.sources[0].items[0]).toEqual({
      wa_id: '[phone]',
      from: '[phone]',
      recipient_id: '[phone]',
      range: { from: 1732960000 },
      contacts: [{ phone: '[phone]', order_id: 5491155551234 }],
      display_phone_number: '[phone]',
      mobile: 'n/a',
    });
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

describe('phone ids in JSON embedded in free text', () => {
  const policy = buildRedactionPolicy(true, false, {});
  const maskReply = (reply: string) =>
    redactCapture(
      [{ nodeName: 'N', type: 't', status: 'success', items: [{ output: reply }] }],
      { workflowId: 'w', workflowName: 'W', timestamp: '2026-01-01T00:00:00.000Z' },
      policy,
    ).sources[0].items[0].output;

  it.each([
    ['wa_id quoted', 'Here is the data: {"wa_id":"5491155551234"}', 'Here is the data: {"wa_id":"[phone]"}'],
    ['wa_id unquoted', 'data {"wa_id": 5491155551234, "x": 1}', 'data {"wa_id": [phone], "x": 1}'],
    ['from quoted', 'msg {"from" : "5491155551234"} ok', 'msg {"from" : "[phone]"} ok'],
    ['escaped quotes from the E2E', String.raw`Here is the data: {\"wa_id\":\"5491155551234\"}`, String.raw`Here is the data: {\"wa_id\":\"[phone]\"}`],
    ['escaped unquoted value', String.raw`{\"wa_id\":5491155551234}`, String.raw`{\"wa_id\":[phone]}`],
    ['from epoch as a string, like structured data', '{"from":"1764500000000"}', '{"from":"[phone]"}'],
    ['recipient_id quoted', 'sent {"recipient_id":"34612345678"}', 'sent {"recipient_id":"[phone]"}'],
    ['phone quoted', 'x {"phone": "612345678"}', 'x {"phone": "[phone]"}'],
    ['msisdn unquoted', 'x {"msisdn":612345678}', 'x {"msisdn":[phone]}'],
  ])('masks %s', (_label, input, expected) => {
    expect(maskReply(input)).toBe(expected);
  });

  it.each([
    ['a non-phone key', '{"order_id":"5491155551234"}'],
    ['a key that only contains a phone key', '{"from_date":"5491155551234"}'],
    ['an unquoted number under recipient_id', '{"recipient_id":34612345678}'],
    ['an unquoted epoch under from', '{"from":1764500000000}'],
    ['an unquoted epoch under from, escaped', String.raw`{\"from\":1764500000000}`],
    ['from with a short number', '{"from":"20261201"}'],
    ['wa_id with a non-numeric value', '{"wa_id":"abc"}'],
    ['a bare number outside a key', 'call id 5491155551234 later'],
  ])('leaves %s unchanged', (_label, input) => {
    expect(maskReply(input)).toBe(input);
  });

  it('stays fast on a long run of key-like characters', () => {
    const input = `"${'a_'.repeat(5000)}": `.repeat(50);
    const start = Date.now();
    maskReply(input);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
