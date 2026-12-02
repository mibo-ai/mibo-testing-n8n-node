export const DEFAULT_SERVER_URL = 'https://api.mibo-ai.com';
export const MIBO_APP_URL = 'https://app.mibo-ai.com';
export const DOCS_URL = 'https://docs.mibo-ai.com/n8n-node/setup/';
export const DEFAULT_TIMEOUT_SECONDS = 30;
export const RETRYABLE_STATUSES: readonly number[] = [429, 502, 503, 504];
export const RETRY_MAX_ATTEMPTS = 3;
export const RETRY_BUDGET_MS = 4000;
export const RETRY_BACKOFF_BASE_MS = 500;
export const RETRY_JITTER_RATIO = 0.5;
export const RETRY_MIN_ATTEMPT_MS = 1000;
// n8n's own Retry On Fail defaults and limits.
export const USER_RETRY_DEFAULT_TRIES = 3;
export const USER_RETRY_MAX_TRIES = 5;
export const USER_RETRY_DEFAULT_WAIT_MS = 1000;
export const USER_RETRY_MAX_WAIT_MS = 5000;
export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MAX_PAYLOAD_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_PAYLOAD_SIZE_MB = 10;

export const AUTO_EXCLUDED_NODE_TYPES = [
  'n8n-nodes-base.stickyNote',
  'n8n-nodes-base.n8n',
  'n8n-nodes-base.respondToWebhook',
  'n8n-nodes-base.noOp',
  'n8n-nodes-base.wait',
  'n8n-nodes-base.start',
  'n8n-nodes-base.manualTrigger',
];

/** Nodes that route each item to one output: the output index is the classification. */
export const BRANCH_OUTPUT_NODE_TYPES = [
  '@n8n/n8n-nodes-langchain.textClassifier',
  '@n8n/n8n-nodes-langchain.sentimentAnalysis',
];

export const INTERMEDIATE_STEPS_NODE_TYPES = ['@n8n/n8n-nodes-langchain.agent'];

export const ERROR_CODES = {
  UNAUTHORIZED:
    'Mibo rejected the API key. It does not exist or has been revoked. Keys created before you verified your email are revoked at verification. Create a new key in Mibo and update the credential. This is not the n8n API key.',
  API_KEY_EXPIRED:
    'The Mibo API key has expired. Create a new key in Mibo and update the credential.',
  VALIDATION_ERROR: 'The request body failed validation.',
  PLATFORM_NOT_FOUND: {
    withRestrictions:
      'The API key is restricted to specific agents. Verify that the agentId matches one of the allowed agents.',
    withoutRestrictions:
      'Could not determine the target agent. Send an agentId in the body, or restrict the API key to a single agent.',
  },
  AGENT_LIMIT_REACHED:
    'Your plan has no free agent slot, so Mibo holds this trace as pending and the workflow keeps running. To receive traces: archive an agent in Mibo or upgrade your plan; set Agent ID on this node to route several workflows to one agent; or set On Error to Continue on this node.',
  TRACE_LIMIT_REACHED:
    'Your plan has used its monthly trace quota, so Mibo did not store this trace. The workflow keeps running. Upgrade your plan or wait for the next billing period.',
  UNVERIFIED_TRACE_LIMIT_REACHED:
    'Your workspace reached the trace limit for unverified emails, so Mibo did not store this trace. The workflow keeps running. Verify your email in Mibo to continue.',
  AUTH_ERROR: 'Internal error while validating the API key. Contact support.',
  INTERNAL_SERVER_ERROR: 'Unexpected server error. Contact support if it persists.',
  PAYLOAD_TOO_LARGE:
    'The trace data is too large to send. Try reducing the number of target nodes or filtering nodes with large outputs (files, images, etc.).',
} as const;

/** Plan-limit rejections never stop a workflow: the node returns `sent: false` instead of throwing. */
export const NON_FATAL_LIMIT_CODES: readonly string[] = [
  'AGENT_LIMIT_REACHED',
  'TRACE_LIMIT_REACHED',
  'UNVERIFIED_TRACE_LIMIT_REACHED',
];

/** The public trace endpoint answers an Agent ID it cannot resolve with the first code. */
export const AGENT_NOT_FOUND_CODES: readonly string[] = [
  'CUSTOM_API_PLATFORM_NOT_FOUND',
  'PLATFORM_NOT_FOUND',
];
