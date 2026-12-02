import type { CanonicalTracePayload } from '../nodes/MiboTesting/types';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ hasSleepWithAbort: true }));

vi.mock('n8n-workflow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('n8n-workflow')>();
  return {
    ...actual,
    get sleepWithAbort() {
      return host.hasSleepWithAbort ? actual.sleepWithAbort : undefined;
    },
  };
});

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
  const failure = (status: number, headers: Record<string, string> = {}) => ({
    response: { status, headers },
  });
  const post = (
    httpRequest: ReturnType<typeof vi.fn>,
    signal?: AbortSignal,
    settings: Record<string, unknown> = {},
  ) =>
    sendTrace(
      // The test double implements only the two members sendTrace uses.
      {
        helpers: { httpRequest },
        getExecutionCancelSignal: () => signal,
        getNode: () => settings,
      } as unknown as IExecuteFunctions,
      'https://api.example.com',
      'key',
      { spans: [] } as unknown as CanonicalTracePayload,
      30_000,
      'req-1',
    );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['429', failure(429)],
    ['502', failure(502)],
    ['503', failure(503)],
    ['504', failure(504)],
    ['a network reset', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ])('delivers after %s, reusing the same request id', async (_case, error) => {
    const httpRequest = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(ok);
    const result = post(httpRequest);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toBe(ok);
    const ids = httpRequest.mock.calls.map(([o]) => o.headers['x-request-id']);
    expect(ids).toEqual(['req-1', 'req-1']);
  });

  it('generates one request id per send when none is given and reuses it on retries', async () => {
    const send = async () => {
      const httpRequest = vi
        .fn()
        .mockRejectedValueOnce(failure(504))
        .mockResolvedValueOnce(ok);
      const result = sendTrace(
        { helpers: { httpRequest }, getNode: () => ({}) } as unknown as IExecuteFunctions,
        'https://api.example.com',
        'key',
        { spans: [] } as unknown as CanonicalTracePayload,
        30_000,
      );
      await vi.advanceTimersByTimeAsync(4000);
      await result;
      return httpRequest.mock.calls.map(([o]) => o.headers['x-request-id']);
    };
    const first = await send();
    const second = await send();
    expect(first[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(first[1]).toBe(first[0]);
    expect(second[0]).not.toBe(first[0]);
  });

  it('waits for Retry-After before retrying', async () => {
    const httpRequest = vi
      .fn()
      .mockRejectedValueOnce(failure(503, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(ok);
    const result = post(httpRequest);
    await vi.advanceTimersByTimeAsync(1999);
    expect(httpRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(ok);
  });

  it('gives up without waiting when Retry-After exceeds the budget', async () => {
    const httpRequest = vi.fn().mockRejectedValue(failure(503, { 'retry-after': '30' }));
    await expect(post(httpRequest)).rejects.toMatchObject({ response: { status: 503 } });
    expect(httpRequest).toHaveBeenCalledTimes(1);
  });

  it('stops after three attempts', async () => {
    const httpRequest = vi.fn().mockRejectedValue(failure(503));
    const result = post(httpRequest).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toMatchObject({ response: { status: 503 } });
    expect(httpRequest).toHaveBeenCalledTimes(3);
  });

  it('keeps the first attempt timeout and bounds retries by the remaining budget', async () => {
    // The first attempt spends its whole 30 s, as a hung Mibo would.
    const httpRequest = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(httpRequest.mock.calls.length === 1 ? 30_000 : 0);
      throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
    });
    const result = post(httpRequest).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4000);
    await result;
    const timeouts = httpRequest.mock.calls.map(([o]) => (o as { timeout: number }).timeout);
    expect(timeouts[0]).toBe(30_000);
    expect(timeouts.slice(1).every((t) => t <= 4000 - 500)).toBe(true);
  });

  it('stops retrying once the execution is cancelled', async () => {
    const controller = new AbortController();
    const httpRequest = vi.fn().mockRejectedValue(failure(503));
    const result = post(httpRequest, controller.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(4000);
    await result;
    expect(httpRequest).toHaveBeenCalledTimes(1);
  });

  it("follows the user's Retry On Fail numbers, then reports the failure", async () => {
    const httpRequest = vi.fn().mockRejectedValue(failure(503));
    const result = post(httpRequest, undefined, {
      retryOnFail: true,
      maxTries: 4,
      waitBetweenTries: 2000,
    }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1999);
    expect(httpRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(httpRequest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toMatchObject({ response: { status: 503 } });
    expect(httpRequest).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['lengthens the wait to Retry-After', { 'Retry-After': '3' }, 1000, 3000, 2],
    ['ends the retries when Retry-After exceeds 5 s', { 'Retry-After': '30' }, 1000, 0, 1],
  ])('with Retry On Fail, %s', async (_case, headers, waitBetweenTries, waitMs, calls) => {
    const httpRequest = vi.fn().mockRejectedValue(failure(503, headers));
    const result = post(httpRequest, undefined, {
      retryOnFail: true,
      maxTries: 2,
      waitBetweenTries,
    }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(Math.max(waitMs - 1, 0));
    expect(httpRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(httpRequest).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ['non-numeric', { maxTries: 'abc', waitBetweenTries: 'abc' }, 3],
    ['empty', { maxTries: '', waitBetweenTries: '' }, 3],
    ['too large', { maxTries: 99, waitBetweenTries: 99_999 }, 5],
    ['too small', { maxTries: -4, waitBetweenTries: -5 }, 1],
  ])('bounds %s Retry On Fail settings', async (_case, values, attempts) => {
    const httpRequest = vi.fn().mockRejectedValue(failure(503));
    const result = post(httpRequest, undefined, { retryOnFail: true, ...values }).catch(
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(httpRequest).toHaveBeenCalledTimes(attempts);
  });

  it('with Retry On Fail, a Wait Between Tries of 0 retries without waiting', async () => {
    const httpRequest = vi.fn().mockRejectedValueOnce(failure(503)).mockResolvedValueOnce(ok);
    const result = post(httpRequest, undefined, {
      retryOnFail: true,
      maxTries: 2,
      waitBetweenTries: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toBe(ok);
  });

  it('keeps a single attempt on a host whose n8n-workflow has no sleepWithAbort', async () => {
    host.hasSleepWithAbort = false;
    try {
      const httpRequest = vi.fn().mockRejectedValue(failure(503));
      await expect(post(httpRequest)).rejects.toMatchObject({ response: { status: 503 } });
      expect(httpRequest).toHaveBeenCalledTimes(1);
    } finally {
      host.hasSleepWithAbort = true;
    }
  });

  it('does not retry a 400', async () => {
    const httpRequest = vi.fn().mockRejectedValue(failure(400));
    await expect(post(httpRequest)).rejects.toMatchObject({ response: { status: 400 } });
    expect(httpRequest).toHaveBeenCalledTimes(1);
  });
});
