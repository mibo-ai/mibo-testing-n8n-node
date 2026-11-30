import type { IDataObject, IExecuteFunctions, IHttpRequestMethods } from 'n8n-workflow';
import {
  AGENT_NOT_FOUND_CODES,
  ERROR_CODES,
  MAX_PAYLOAD_SIZE_MB,
  NON_FATAL_LIMIT_CODES,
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

  if (requestId) {
    headers['x-request-id'] = requestId;
  }

  const response = (await node.helpers.httpRequest({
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
