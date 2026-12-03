import type {
  IAuthenticateGeneric,
  ICredentialTestRequest,
  ICredentialType,
  Icon,
  INodeProperties,
} from 'n8n-workflow';

// The declarative credential test runs on save and sends the API key, so the https rule is
// enforced here too. n8n expressions cannot call `new URL`, hence the regexes. A value that fails
// resolves to a base URL with no scheme, which cannot be requested. Keep in sync with
// resolveMiboApiUrl in nodes/MiboTesting/utils.ts.
export const MIBO_HTTPS_URL_PATTERN = /^https:\/\/[^\s/?#@\\]+(\/[^\s?#\\]*)?$/i;
export const MIBO_LOOPBACK_HTTP_URL_PATTERN =
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[^\s?#\\]*)?$/i;

export const MIBO_API_URL_EXPRESSION = `={{(function (v) { return /${MIBO_HTTPS_URL_PATTERN.source}/i.test(v) || /${MIBO_LOOPBACK_HTTP_URL_PATTERN.source}/i.test(v) ? v : 'https://invalid.invalid'; })(String($credentials.miboUrl || 'https://api.mibo-ai.com').trim().replace(/\\/+$/, ''))}}`;

export class MiboTestingApi implements ICredentialType {
  name = 'miboTestingApi';
  displayName = 'Mibo Testing API';
  documentationUrl = 'https://docs.mibo-ai.com/n8n-node/setup';
  icon? = 'file:mibo-testing.svg' as Icon;
  properties: INodeProperties[] = [
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description:
        'Your Mibo Testing API key. You can find this in your Mibo Testing dashboard under Settings > API Keys.',
    },
    {
      displayName: 'Mibo API URL',
      name: 'miboUrl',
      type: 'string',
      default: 'https://api.mibo-ai.com',
      placeholder: 'e.g. https://api.mibo-ai.com',
      description:
        'Leave the default unless Mibo support gives you a different URL. Your Mibo API key is sent to this URL, so only enter an address you trust. Must be https, or http for localhost.',
    },
    {
      displayName: 'n8n API Key (Optional)',
      name: 'n8nApiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description:
        'Your n8n instance API key. This allows Mibo Testing to automatically read your workflow structure without needing an extra "Get Workflow" node. To create one: open your n8n instance, go to Settings > API, and click "Create an API Key". The key only needs the "workflow:read" scope.',
    },
    {
      displayName: 'n8n API URL',
      name: 'n8nBaseUrl',
      type: 'string',
      default: 'http://localhost:5678/api/v1',
      description:
        'The URL of your n8n Public API. The default works for most self-hosted setups. Change it if your n8n runs on a different port or domain. If left empty, the node will attempt to auto-detect it from your n8n environment.',
    },
  ];

  authenticate: IAuthenticateGeneric = {
    type: 'generic',
    properties: {
      headers: {
        'x-api-key': '={{$credentials?.apiKey}}',
        'Content-Type': 'application/json',
      },
    },
  };

  test: ICredentialTestRequest = {
    request: {
      baseURL: MIBO_API_URL_EXPRESSION,
      // A redirect would forward x-api-key to wherever it points.
      disableFollowRedirect: true,
      // Authenticated endpoint, so the test validates the key and not only reachability.
      url: '/public/api-keys/verify',
      method: 'GET',
    },
    rules: [
      {
        type: 'responseCode',
        properties: {
          value: 401,
          message: 'Mibo rejected the API key. It is invalid, revoked or expired.',
        },
      },
      {
        type: 'responseCode',
        properties: {
          value: 429,
          message: 'Mibo rate-limited the credential test. Try again in a minute.',
        },
      },
    ],
  };
}
