import type { CanonicalTracePayload } from '../nodes/MiboTesting/types';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IExecuteFunctions } from 'n8n-workflow';
import {
  calculatePayloadSize,
  formatBytes,
  getPayloadSizeWarning,
  parseErrorResponse,
  sendTrace,
} from '../nodes/MiboTesting/mibo-client';

describe('parseErrorResponse', () => {
  it('returns message from generic error', () => {
    const error = { message: 'Connection refused' };
    expect(parseErrorResponse(error)).toBe('Connection refused');
  });

  it('returns fallback for unknown error', () => {
    expect(parseErrorResponse({})).toBe('Unknown response while sending the trace');
  });

  it('detects payload too large from message', () => {
    const error = { message: 'Request Entity Too Large' };
    const result = parseErrorResponse(error);
    expect(result).toContain('too large');
  });

  it('detects payload too large (alternate wording)', () => {
    const error = { message: 'Payload too large' };
    const result = parseErrorResponse(error);
    expect(result).toContain('too large');
  });

  it('handles PLATFORM_NOT_FOUND without restrictions', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'PLATFORM_NOT_FOUND',
            message: 'Platform not found',
          },
        },
      },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('Could not determine the target agent');
  });

  it('handles PLATFORM_NOT_FOUND with restrictions', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'PLATFORM_NOT_FOUND',
            message: 'API key is restricted to allowed platforms',
          },
        },
      },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('restricted to specific agents');
  });

  it('explains the code the public trace endpoint sends for an unknown Agent ID', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'CUSTOM_API_PLATFORM_NOT_FOUND',
            message: 'No authorized agent matches this request.',
          },
        },
      },
    };
    expect(parseErrorResponse(error)).toContain('Could not determine the target agent');
  });

  it('handles VALIDATION_ERROR with details', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Validation failed',
            details: [
              { path: 'data', msg: 'is required', location: 'body', type: 'field' },
            ],
          },
        },
      },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('Details: data: is required');
  });

  it('maps UNAUTHORIZED to an actionable message', () => {
    const error = {
      response: { data: { error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } } },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('Mibo rejected the API key');
    expect(result).not.toContain('Unauthorized');
  });

  it('maps API_KEY_EXPIRED to an actionable message', () => {
    const error = {
      response: { data: { error: { code: 'API_KEY_EXPIRED', message: 'API key expired' } } },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('has expired');
    expect(result).not.toContain('API key expired');
  });

  it('maps AUTH_ERROR to an actionable message', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'AUTH_ERROR',
            message: 'Internal server error during authentication',
          },
        },
      },
    };
    const result = parseErrorResponse(error);
    expect(result).toContain('Contact support');
  });

  it('falls back to server message for unknown error code', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 'SOME_NEW_CODE',
            message: 'Something unexpected',
          },
        },
      },
    };
    const result = parseErrorResponse(error);
    expect(result).toBe('Something unexpected');
  });
});

describe('calculatePayloadSize', () => {
  it('returns correct byte size', () => {
    const payload: CanonicalTracePayload = {
      spans: [{ span_id: 's1', parent_span_id: null, name: 'Webhook', attributes: {} }],
      metadata: {},
      externalMetadata: { workflowId: 'wf-1' },
    };
    const expected = new TextEncoder().encode(JSON.stringify(payload)).length;
    expect(calculatePayloadSize(payload)).toBe(expected);
  });

  it('handles unicode correctly', () => {
    const payload: CanonicalTracePayload = {
      spans: [{ span_id: 's1', parent_span_id: null, name: 'héllo wörld', attributes: {} }],
      metadata: {},
      externalMetadata: { workflowId: 'wf-1' },
    };
    const size = calculatePayloadSize(payload);
    expect(size).toBeGreaterThan(JSON.stringify(payload).length);
  });
});

describe('formatBytes', () => {
  it('formats bytes', () => {
    expect(formatBytes(500)).toBe('500 B');
  });

  it('formats kilobytes', () => {
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('formats megabytes', () => {
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
  });
});

describe('getPayloadSizeWarning', () => {
  it('returns null when size is under 80% of limit', () => {
    const size = 7 * 1024 * 1024; // 7MB, limit is 10MB
    expect(getPayloadSizeWarning(size)).toBeNull();
  });

  it('returns warning when size exceeds 80% of limit', () => {
    const size = 8.5 * 1024 * 1024; // 8.5MB
    const result = getPayloadSizeWarning(size);
    expect(result).not.toBeNull();
    expect(result).toContain('Warning');
    expect(result).toContain('close to the');
  });

  it('returns warning at exactly 80%', () => {
    const size = 8 * 1024 * 1024 + 1; // just over 8MB
    expect(getPayloadSizeWarning(size)).not.toBeNull();
  });
});

describe('sendTrace', () => {
  it('does not follow redirects, so the API key never leaves the configured host', async () => {
    const httpRequest = vi.fn(async () => ({ headers: { 'x-mibo-trace-id': 't1' }, body: {} }));
    const node = { helpers: { httpRequest } } as unknown as IExecuteFunctions;
    await sendTrace(node, 'https://api.example.com', 'key', { spans: [] } as never, 1000);
    expect(httpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://api.example.com/public/traces',
        disableFollowRedirect: true,
      }),
    );
  });

  it.each([['an HTML page', '<html>Sign in</html>'], ['an empty body', '']])(
    'rejects a 200 with %s instead of reporting the trace as sent',
    async (_case, body) => {
      const httpRequest = vi.fn(async () => ({ headers: {}, body }));
      const node = { helpers: { httpRequest } } as unknown as IExecuteFunctions;
      await expect(
        sendTrace(node, 'https://api.example.com', 'key', { spans: [] } as never, 1000),
      ).rejects.toThrow('not JSON');
    },
  );

  it.each([
    ['an array body', {}, []],
    ['success false', {}, { success: false }],
    ['a missing trace id', {}, {}],
  ])('rejects a 200 with %s', async (_case, headers, body) => {
    const httpRequest = vi.fn(async () => ({ headers, body }));
    const node = { helpers: { httpRequest } } as unknown as IExecuteFunctions;
    await expect(
      sendTrace(node, 'https://api.example.com', 'key', { spans: [] } as never, 1000),
    ).rejects.toThrow('may not have arrived');
  });

  it('accepts an object body with a trace id header', async () => {
    const httpRequest = vi.fn(async () => ({ headers: { 'X-Mibo-Trace-Id': 't1' }, body: {} }));
    const node = { helpers: { httpRequest } } as unknown as IExecuteFunctions;
    await expect(
      sendTrace(node, 'https://api.example.com', 'key', { spans: [] } as never, 1000),
    ).resolves.toBeDefined();
  });
});

describe('sendTrace retry', () => {
  const ok = { headers: { 'x-mibo-trace-id': 't1' }, body: {} };
  const busy = (headers: Record<string, string> = {}) => ({
    response: { status: 503, headers, data: { error: { code: 'TRACE_INGEST_BUSY' } } },
  });
  const post = (httpRequest: ReturnType<typeof vi.fn>) =>
    sendTrace(
      { helpers: { httpRequest } } as unknown as IExecuteFunctions,
      'https://api.example.com',
      'key',
      { spans: [] } as never,
      1000,
      'req-1',
    );

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers after a busy answer, reusing the same request id', async () => {
    const httpRequest = vi.fn().mockRejectedValueOnce(busy()).mockResolvedValueOnce(ok);
    const result = post(httpRequest);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toBe(ok);
    const ids = httpRequest.mock.calls.map(([o]) => o.headers['x-request-id']);
    expect(ids).toEqual(['req-1', 'req-1']);
  });

  it('waits for Retry-After plus jitter when it fits the budget', async () => {
    const httpRequest = vi
      .fn()
      .mockRejectedValueOnce(busy({ 'Retry-After': '2' }))
      .mockResolvedValueOnce(ok);
    const result = post(httpRequest);
    await vi.advanceTimersByTimeAsync(1999);
    expect(httpRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    await expect(result).resolves.toBe(ok);
  });

  it('gives up at once when Retry-After exceeds the budget', async () => {
    const httpRequest = vi.fn().mockRejectedValue(busy({ 'retry-after': '30' }));
    await expect(post(httpRequest)).rejects.toMatchObject({ response: { status: 503 } });
    expect(httpRequest).toHaveBeenCalledTimes(1);
  });

  it('stops after three attempts within the budget', async () => {
    const httpRequest = vi.fn().mockRejectedValue(busy());
    const result = post(httpRequest).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toMatchObject({ response: { status: 503 } });
    expect(httpRequest).toHaveBeenCalledTimes(3);
  });

  it('retries a network error without an HTTP status', async () => {
    const httpRequest = vi
      .fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(ok);
    const result = post(httpRequest);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toBe(ok);
  });

  it('does not retry a 400', async () => {
    const httpRequest = vi.fn().mockRejectedValue({ response: { status: 400 } });
    await expect(post(httpRequest)).rejects.toMatchObject({ response: { status: 400 } });
    expect(httpRequest).toHaveBeenCalledTimes(1);
  });
});
