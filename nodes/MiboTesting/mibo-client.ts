import { randomUUID } from 'node:crypto';
import type {
  IDataObject,
  IExecuteFunctions,
  IHttpRequestMethods,
  IHttpRequestOptions,
} from 'n8n-workflow';
import { sleepWithAbort } from 'n8n-workflow';
import {
  AGENT_NOT_FOUND_CODES,
  ERROR_CODES,
  MAX_PAYLOAD_SIZE_MB,
  NON_FATAL_LIMIT_CODES,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BUDGET_MS,
  RETRY_JITTER_RATIO,
  RETRY_MIN_ATTEMPT_MS,
  USER_RETRY_DEFAULT_TRIES,
  USER_RETRY_DEFAULT_WAIT_MS,
  USER_RETRY_MAX_TRIES,
  USER_RETRY_MAX_WAIT_MS,
  RETRY_MAX_ATTEMPTS,
  RETRYABLE_STATUSES,
} from './constants';
import type { CanonicalTracePayload, MiboErrorResponse, MiboSuccessResponse } from './types';

export function parseErrorResponse(error: unknown): string {
  const err = error as { message?: string; response?: { data?: MiboErrorResponse } };
  const errorData = err.response?.data;
  const errorMessage = err.message?.toLowerCase() || '';

  // Check for payload too large error
  if (errorMessage.includes('entity too large') || errorMessage.includes('payload too large')) {
    return ERROR_CODES.PAYLOAD_TOO_LARGE;
  }

  if (errorData?.error?.code) {
    const code = errorData.error.code;
    let baseMessage: string;
    if (AGENT_NOT_FOUND_CODES.includes(code)) {
      const serverMessage = errorData.error.message || '';
      const hasRestrictions =
        serverMessage.toLowerCase().includes('restricted') ||
        serverMessage.toLowerCase().includes('allowed');
      baseMessage = hasRestrictions
        ? ERROR_CODES.PLATFORM_NOT_FOUND.withRestrictions
        : ERROR_CODES.PLATFORM_NOT_FOUND.withoutRestrictions;
    } else {
      const errorCode = ERROR_CODES[code as keyof typeof ERROR_CODES];
      baseMessage = (typeof errorCode === 'string' ? errorCode : null) || errorData.error.message;
    }

    if (errorData.error.details?.length) {
      const details = errorData.error.details.map((d) => `${d.path}: ${d.msg}`).join('; ');
      return `${baseMessage} Details: ${details}`;
    }

    return baseMessage;
  }

  return err.message || 'Unknown response while sending the trace';
}

export function isPlanLimitError(error: unknown): boolean {
  const code = (error as { response?: { data?: MiboErrorResponse } }).response?.data?.error?.code;
  return typeof code === 'string' && NON_FATAL_LIMIT_CODES.includes(code);
}

function httpStatus(error: unknown): number | undefined {
  const err = error as {
    response?: { status?: unknown };
    httpCode?: unknown;
    statusCode?: unknown;
  };
  const status = Number(err.response?.status ?? err.httpCode ?? err.statusCode);
  return Number.isInteger(status) ? status : undefined;
}

/**
 * A rejected key or a bad Agent ID is a setup mistake the user must see, so it throws. Anything
 * else (5xx, 429, timeout, network error, a body that is not Mibo's) is Mibo being unavailable,
 * and tracing must never break the user's workflow.
 */
export function isSetupError(error: unknown): boolean {
  const code = (error as { response?: { data?: MiboErrorResponse } }).response?.data?.error?.code;
  if (typeof code === 'string' && AGENT_NOT_FOUND_CODES.includes(code)) return true;
  const status = httpStatus(error);
  return status === 401 || status === 403;
}

export function calculatePayloadSize(payload: CanonicalTracePayload): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getPayloadSizeWarning(sizeBytes: number): string | null {
  const sizeMB = sizeBytes / (1024 * 1024);
  if (sizeMB > MAX_PAYLOAD_SIZE_MB * 0.8) {
    return `Warning: Payload size (${formatBytes(sizeBytes)}) is close to the ${MAX_PAYLOAD_SIZE_MB}MB limit. Consider reducing target nodes.`;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function retryAfterMs(error: unknown): number | undefined {
  const response = isRecord(error) ? error.response : undefined;
  const headers = isRecord(response) && isRecord(response.headers) ? response.headers : {};
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after');
  const seconds = Number(entry?.[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/**
 * Transient means the same request may succeed a moment later: a busy or rate-limited Mibo, a bad
 * gateway, or no HTTP answer at all (reset, timeout). Every other 4xx or 5xx is final. A missing
 * status also covers a bad URL or refused connection, which costs one short wait before the same
 * outcome.
 */
function isTransient(error: unknown): boolean {
  const status = httpStatus(error);
  return status === undefined || RETRYABLE_STATUSES.includes(status);
}

/** n8n treats a missing, empty or non-numeric setting as unset, and limits the UI to a range. */
function boundedSetting(value: unknown, fallback: number, min: number, max: number): number {
  // Zero is a valid wait, so only a missing or empty value takes the default.
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  return Number.isFinite(number) ? Math.min(Math.max(number, min), max) : fallback;
}

/**
 * The first attempt keeps the user's full timeout. Retries are bounded: they share
 * RETRY_BUDGET_MS, counted from the first failure, for waiting and for the attempts themselves,
 * with at most RETRY_MAX_ATTEMPTS attempts in total, because the node blocks the user's workflow.
 * The wait is Retry-After (or exponential backoff) plus proportional jitter so rejected requests
 * do not collide again. A wait that does not leave room for a meaningful attempt, including a
 * Retry-After beyond the budget, ends the retries with the last error. Cancelling the execution
 * stops the wait and the request. Retrying is safe: every attempt carries the same x-request-id,
 * which Mibo stores as the trace's external id, so a repeat updates the trace instead of
 * duplicating it.
 */
async function postWithRetry(
  node: IExecuteFunctions,
  options: IHttpRequestOptions & { timeout: number },
): Promise<unknown> {
  const cancelSignal = node.getExecutionCancelSignal?.();
  const settings = node.getNode?.();
  // The user's Retry On Fail setting replaces the built-in policy. n8n's own loop is not used
  // because it needs a throw, and a Mibo outage must never stop the user's workflow.
  const own = settings?.retryOnFail === true;
  const maxAttempts = own
    ? boundedSetting(settings.maxTries, USER_RETRY_DEFAULT_TRIES, 1, USER_RETRY_MAX_TRIES)
    : RETRY_MAX_ATTEMPTS;
  const userWaitMs = boundedSetting(
    settings?.waitBetweenTries,
    USER_RETRY_DEFAULT_WAIT_MS,
    0,
    USER_RETRY_MAX_WAIT_MS,
  );
  let timeout = options.timeout;
  let budgetEndsAt = 0;
  for (let attempt = 1; ; attempt++) {
    let failure: unknown;
    try {
      return await node.helpers.httpRequest({ ...options, timeout, abortSignal: cancelSignal });
    } catch (error) {
      failure = error;
    }
    if (attempt === 1) budgetEndsAt = Date.now() + RETRY_BUDGET_MS;
    if (cancelSignal?.aborted || attempt >= maxAttempts || !isTransient(failure)) {
      throw failure;
    }
    const retryAfter = retryAfterMs(failure);
    // Older n8n hosts ship an n8n-workflow without sleepWithAbort. They keep the single attempt.
    if (typeof sleepWithAbort !== 'function') throw failure;
    if (own) {
      // The user's wait is the floor. Retry-After can lengthen it up to n8n's own wait limit; a
      // longer one ends the retries. Jitter on top keeps requests rejected together apart.
      if ((retryAfter ?? 0) > USER_RETRY_MAX_WAIT_MS) throw failure;
      const waitMs = Math.max(userWaitMs, retryAfter ?? 0);
      await sleepWithAbort(waitMs * (1 + Math.random() * RETRY_JITTER_RATIO), cancelSignal);
      continue;
    }
    const baseMs = retryAfter ?? RETRY_BACKOFF_BASE_MS * 2 ** (attempt - 1);
    const delayMs = baseMs * (1 + Math.random() * RETRY_JITTER_RATIO);
    const remainingMs = budgetEndsAt - Date.now() - delayMs;
    if (remainingMs < RETRY_MIN_ATTEMPT_MS) throw failure;
    await sleepWithAbort(delayMs, cancelSignal);
    timeout = Math.min(options.timeout, remainingMs);
  }
}

export async function sendTrace(
  node: IExecuteFunctions,
  serverUrl: string,
  apiKey: string,
  payload: CanonicalTracePayload,
  timeout: number,
  requestId?: string,
): Promise<MiboSuccessResponse> {
  const headers: IDataObject = {
    'x-api-key': apiKey,
    'Content-Type': 'application/json',
  };

  // Mibo deduplicates only on x-request-id. Without one a retry after a lost response would store
  // a second trace, so a send with no id gets one key, reused by every attempt of that send.
  headers['x-request-id'] = requestId || randomUUID();

  const response = (await postWithRetry(node, {
    method: 'POST' as IHttpRequestMethods,
    url: `${serverUrl}/public/traces`,
    headers,
    body: payload,
    json: true,
    returnFullResponse: true,
    // A redirect would forward x-api-key to wherever it points; a 3xx surfaces as an error instead.
    disableFollowRedirect: true,
    timeout,
  })) as MiboSuccessResponse;
  // A proxy or captive portal can answer 200 with HTML. Only a JSON body is Mibo's answer.
  if (typeof response?.body !== 'object' || response.body === null) {
    throw new Error('Mibo returned a response that is not JSON, so the trace may not have arrived');
  }
  // Mibo answers 200 or 201 with an object body and the trace id in X-Mibo-Trace-Id. An array,
  // `success: false` or a missing id is not that answer.
  const body = response.body as Record<string, unknown>;
  if (Array.isArray(body) || body.success === false) {
    throw new Error('Mibo returned an unexpected response, so the trace may not have arrived');
  }
  if (!traceIdHeader(response)) {
    throw new Error('Mibo returned no trace id, so the trace may not have arrived');
  }
  return response;
}

export function traceIdHeader(response: MiboSuccessResponse): string | undefined {
  const value = Object.entries(response.headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'x-mibo-trace-id',
  )?.[1];
  return value || undefined;
}
