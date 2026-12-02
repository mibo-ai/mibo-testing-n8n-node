import type { IDataObject } from 'n8n-workflow';
import type { RedactionPolicy, RedactionResult, RedactionSummary, SpanSource } from './types';
import { limitDepth } from './utils';

export const REDACTED_VALUE = '[REDACTED]';

const AUTOMATIC_KEYS = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'apikey',
  'aikey',
  'secretkey',
  'xapikey',
  'accesstoken',
  'refreshtoken',
  'secret',
  'clientsecret',
  'privatekey',
]);

const AUTOMATIC_KEY_SUFFIXES = [
  'authorization',
  'cookie',
  'password',
  'passwd',
  'apikey',
  'secret',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'privatekey',
];

const CONTROLLED_TOKEN_PREFIXES = ['access', 'auth', 'bearer', 'csrf', 'id', 'refresh', 'session'];
const AI_KEY_MARKERS = [
  'openai',
  'anthropic',
  'azureopenai',
  'bedrock',
  'cohere',
  'gemini',
  'google',
  'llm',
  'mistral',
];

export const PII_MARKERS = {
  email: '[email]',
  phone: '[phone]',
  card: '[card]',
} as const;

// Lookarounds keep every pattern from matching inside a longer token such as an ID, a UUID or a
// version string. Each local part and run is bounded, so a long input cannot cause backtracking.
const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?){0,6}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;
// A `+` country code and 8 to 15 digits. The digit count bounds the match, so a number, postal
// code or date after the phone is left alone. Newlines and tabs never join digit groups.
const INTERNATIONAL_PHONE_PATTERN =
  /(?<![\w+])\+\d(?:[ \u00A0\u202F\u2009()-]{0,3}\d){7,14}(?!\w)/g;
// National layouts that carry a separator or parenthesis, which tells them apart from plain IDs.
// The layouts follow Mibo's server-side redaction rules (national phone layouts), so the node and the
// server detect the same countries: US, Spain and Portugal mobile, LatAm, Portugal landline, France,
// UK, Italy landline and Germany. They are narrower than the server patterns on purpose, because
// amounts, references and dates have the same digit groups:
// - Spain and Portugal groups of `000`, and Portugal `2xx xxx xxx`, are amounts.
// - Spain keeps dots only in the `612.34.56.78` form. Portugal, Italy and Germany use no dot separator, so `200.000.000` and `0123.4567.8901` stay.
// - France needs one separator throughout, so a date and a time such as `06.12.26 15.30` stay.
// - A reference keyword or `#` just before the number leaves it alone. The US, LatAm and `+`
//   patterns have no such guard.
const NOT_REFERENCE = String.raw`(?<!\b(?:invoice|order|ref|reference|id|ticket|case)[ \u00A0\u202F\u2009:.]{0,3})(?<!#\s?)`;
const nationalPhone = (body: string): RegExp => new RegExp(body, 'gi');
const NATIONAL_PHONE_PATTERNS = [
  // us. Stricter than the source: a leading `-` or `.` keeps order IDs such as `ORD-123-456-7890`
  // intact, which the node has always left unchanged.
  /(?<![\w.+-])(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?![\w-])/g,
  // es-pt-mobile
  nationalPhone(
    String.raw`(?<![\w.,+-])${NOT_REFERENCE}[6-9]\d{2}(?:[ \u00A0\u202F\u2009-](?!000)\d{3}[ \u00A0\u202F\u2009-](?!000)\d{3}|(?:[ \u00A0\u202F\u2009]\d{2}){3}|(?:\.\d{2}){3}|(?:-\d{2}){3})(?![\w-]|[.,]\d)`,
  ),
  // latam
  /(?<![\w.,+-])(?:(?:\(0?\d{2,4}\)[ \u00A0\u202F\u2009-]?|(?:11|15|0\d{2,4})[ \u00A0\u202F\u2009-])\d{4}-\d{4}|54[ \u00A0\u202F\u2009]9[ \u00A0\u202F\u2009-]\d{2,4}[ \u00A0\u202F\u2009-]\d{4}[ \u00A0\u202F\u2009-]?\d{4}|(?:\(\d{2}\)[ \u00A0\u202F\u2009-]?|\d{2}[ \u00A0\u202F\u2009])9\d{4}-\d{4}|\(?(?:55|33|81)\)?[ \u00A0\u202F\u2009-]\d{4}[ \u00A0\u202F\u2009-]\d{4})(?![\w-]|[.,]\d)/g,
  // pt-landline
  nationalPhone(
    String.raw`(?<![\w.,+-])(?<!\d[ \u00A0\u202F\u2009-])${NOT_REFERENCE}2\d[ \u00A0\u202F\u2009-]\d{3}[ \u00A0\u202F\u2009-]\d{4}(?![\w-]|[.,]\d)`,
  ),
  // fr
  nationalPhone(
    String.raw`(?<![\w.,+-])(?<!\d[ \u00A0\u202F\u2009.-])${NOT_REFERENCE}0[1-9](?:(?:[ \u00A0\u202F\u2009]\d{2}){4}|(?:\.\d{2}){4}|(?:-\d{2}){4})(?![\w-]|[.,]\d)`,
  ),
  // uk
  nationalPhone(
    String.raw`(?<![\w.,+-])(?<!\d[ \u00A0\u202F\u2009-])${NOT_REFERENCE}(?:07\d{3}[ \u00A0\u202F\u2009-]\d{3}[ \u00A0\u202F\u2009-]?\d{3}|02\d[ \u00A0\u202F\u2009-]\d{4}[ \u00A0\u202F\u2009-]\d{4}|01\d{2,3}[ \u00A0\u202F\u2009-]\d{3}[ \u00A0\u202F\u2009-]\d{3,4}|01\d{3}[ \u00A0\u202F\u2009]\d{5,6})(?![\w-]|[.,]\d)`,
  ),
  // it-landline
  nationalPhone(
    String.raw`(?<![\w.,+-])(?<!\d[ \u00A0\u202F\u2009-])${NOT_REFERENCE}0[1-9]\d{0,2}(?:[ \u00A0\u202F\u2009-]\d{3,4}[ \u00A0\u202F\u2009-]\d{3,4}|[ \u00A0\u202F\u2009]\d{6,8})(?![\w-]|[.,]\d)`,
  ),
  // de
  nationalPhone(
    String.raw`(?<![\w.,+-])(?<!\d[ \u00A0\u202F\u2009-])${NOT_REFERENCE}(?:01[5-7]\d[ \u00A0\u202F\u2009/-]\d{7,8}|01[5-7]\d[ \u00A0\u202F\u2009-]\d{3}[ \u00A0\u202F\u2009-]\d{4,5}|0[2-9]\d{1,4}[ \u00A0\u202F\u2009/-]\d{5,8}(?:[ \u00A0\u202F\u2009-]\d{2,4})?)(?![\w-]|[.,]\d)`,
  ),
];

// WhatsApp identifiers: `5491155551234@s.whatsapp.net`, group `…-1612345678@g.us`, `wa.me/…`.
const WHATSAPP_JID_PATTERN =
  /(?<![\w-])\d{7,15}(?:-\d{1,20})?@(?:s\.whatsapp\.net|c\.us|g\.us)(?![\w-])/g;
const WHATSAPP_LINK_PATTERN = /(?<=wa\.me\/)\d{8,15}(?!\d)/g;
// A run of digits with single or double spaces or dashes inside. The run is scanned for card
// windows afterwards, so neighbouring numbers such as an expiry, a CVV or a leading ID cannot hide a
// card.
const DIGIT_RUN_PATTERN = /(?<![\w+-])\d(?:[ -]{0,2}\d)*/g;
const PHONE_KEYS = new Set([
  'phone',
  'phonenumber',
  'telephone',
  'telefono',
  'celular',
  'movil',
  'mobile',
  'mobilephone',
  'whatsapp',
  'whatsappnumber',
  'waid',
  'from',
  'recipientid',
  'msisdn',
  'displayphonenumber',
]);

// A phone-named JSON key followed by a bare number inside free text, such as an agent reply that
// quotes `{"wa_id":"5491155551234"}`. The key is at most 40 characters between quotes and the value
// is bounded, so the scan stays linear. The key list and digit rules are the ones used for
// structured values, so a quoted value is a string and an unquoted one is a number. A backslash
// before a quote covers JSON that sits inside a JSON string.
const EMBEDDED_PHONE_KEY_VALUE_PATTERN =
  /(\\?"([A-Za-z_ -]{1,40})\\?"\s*:\s*)(\\?"?)(\+?\d{7,15})(?!\d)/g;

function luhnValid(digits: string, start: number, length: number): boolean {
  let sum = 0;
  for (let i = 0; i < length; i++) {
    let digit = digits.charCodeAt(start + length - 1 - i) - 48;
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

// The issuer prefix and length rule out long numeric IDs and epoch timestamps that happen to
// pass the Luhn check.
function isPaymentCard(digits: string, start: number, length: number): boolean {
  // Most windows in a long digit run fail on length alone, so skip the prefix parsing for them.
  const first = digits[start];
  if (first === '4' ? length !== 13 && length !== 16 && length !== 19 : length < 14) return false;
  const prefix2 = Number(digits.slice(start, start + 2));
  const prefix3 = Number(digits.slice(start, start + 3));
  const prefix4 = Number(digits.slice(start, start + 4));
  const issuer =
    (digits[start] === '4' && (length === 13 || length === 16 || length === 19)) ||
    (length === 16 && ((prefix2 >= 51 && prefix2 <= 55) || (prefix4 >= 2221 && prefix4 <= 2720))) ||
    (length === 15 && (prefix2 === 34 || prefix2 === 37)) ||
    (length === 14 && (prefix2 === 36 || prefix2 === 38 || (prefix3 >= 300 && prefix3 <= 305))) ||
    (length >= 16 &&
      length <= 19 &&
      (prefix4 === 6011 || prefix2 === 65 || (prefix3 >= 644 && prefix3 <= 649))) ||
    (length >= 16 && length <= 19 && prefix2 === 35);
  return issuer && luhnValid(digits, start, length);
}

function maskCardWindows(run: string, next: string | undefined): { value: string; count: number } {
  // A run that continues into letters is part of a token such as a hex ID.
  if (next !== undefined && /[A-Za-z_]/.test(next)) return { value: run, count: 0 };
  const digitAt: number[] = [];
  for (let i = 0; i < run.length; i++) if (run[i] >= '0' && run[i] <= '9') digitAt.push(i);
  const digits = digitAt.map((i) => run[i]).join('');
  // Real card formatting has at most five groups (4-4-4-4 or 4-6-5), so a longer window is a
  // list of numbers such as `1 2 3 4 ...` or a run of dates.
  const groupOf: number[] = [];
  for (let d = 0, group = -1; d < digitAt.length; d++) {
    if (d === 0 || digitAt[d] - digitAt[d - 1] > 1) group++;
    groupOf.push(group);
  }
  const startsGroup = (d: number) => d === 0 || digitAt[d] - digitAt[d - 1] > 1;
  const endsGroup = (d: number) => d === digits.length - 1 || digitAt[d + 1] - digitAt[d] > 1;
  let out = '';
  let cursor = 0;
  let count = 0;
  for (let d = 0; d < digits.length; d++) {
    if (!startsGroup(d) || !'23456'.includes(digits[d])) continue;
    for (let length = 13; length <= 19 && d + length <= digits.length; length++) {
      if (!endsGroup(d + length - 1)) continue;
      if (groupOf[d + length - 1] - groupOf[d] >= 5) break;
      if (!isPaymentCard(digits, d, length)) continue;
      out += run.slice(cursor, digitAt[d]) + PII_MARKERS.card;
      cursor = digitAt[d + length - 1] + 1;
      count++;
      d += length - 1;
      break;
    }
  }
  return { value: out + run.slice(cursor), count };
}

export function maskPii(text: string): RedactionResult {
  let matches = 0;
  const mask = (marker: string) => {
    matches++;
    return marker;
  };
  let value = text;
  if (value.includes('@')) {
    value = value.replace(WHATSAPP_JID_PATTERN, () => mask(PII_MARKERS.phone));
    value = value.replace(EMAIL_PATTERN, () => mask(PII_MARKERS.email));
  }
  value = value.replace(
    EMBEDDED_PHONE_KEY_VALUE_PATTERN,
    (whole, head: string, key: string, quote: string, digits: string) => {
      if (!PHONE_KEYS.has(normalizeKey(key))) return whole;
      const masked = maskPhoneKeyValue(key, quote === '' ? Number(digits) : digits);
      if (!masked) return whole;
      matches += masked.matches;
      return `${head}${quote}${PII_MARKERS.phone}`;
    },
  );
  value = value.replace(DIGIT_RUN_PATTERN, (run, offset: number, whole: string) => {
    const result = maskCardWindows(run, whole[offset + run.length]);
    matches += result.count;
    return result.value;
  });
  value = value.replace(INTERNATIONAL_PHONE_PATTERN, () => mask(PII_MARKERS.phone));
  for (const pattern of NATIONAL_PHONE_PATTERNS) {
    value = value.replace(pattern, () => mask(PII_MARKERS.phone));
  }
  if (value.includes('wa.me/')) {
    value = value.replace(WHATSAPP_LINK_PATTERN, () => mask(PII_MARKERS.phone));
  }
  return { value, matches };
}

// A bare-digit phone, such as a WhatsApp `wa_id`, cannot be told from an ID by its shape. Its key
// is the signal.
function maskPhoneKeyValue(key: string, value: unknown): RedactionResult | undefined {
  // `from` and `recipient_id` are generic names, so only the WhatsApp ID shape counts: 11 to 15
  // unseparated digits. A date, a name, an email or a range under them is not a phone.
  const normalized = normalizeKey(key);
  if (normalized === 'from' || normalized === 'recipientid') {
    return typeof value === 'string' && /^\+?\d{11,15}$/.test(value)
      ? { value: PII_MARKERS.phone, matches: 1 }
      : undefined;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    const length = String(value).length;
    return length >= 7 && length <= 15 ? { value: PII_MARKERS.phone, matches: 1 } : undefined;
  }
  if (typeof value !== 'string' || !/^\+?[\d ()-]+$/.test(value)) return undefined;
  const length = value.replace(/\D/g, '').length;
  return length >= 7 && length <= 15 ? { value: PII_MARKERS.phone, matches: 1 } : undefined;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isAutomaticSensitiveKey(key: string): boolean {
  const normalizedKey = normalizeKey(key);
  if (AUTOMATIC_KEYS.has(normalizedKey)) return true;
  if (AUTOMATIC_KEY_SUFFIXES.some((suffix) => normalizedKey.endsWith(suffix))) return true;
  if (
    normalizedKey.endsWith('key') &&
    AI_KEY_MARKERS.some((marker) => normalizedKey.includes(marker))
  ) {
    return true;
  }
  return CONTROLLED_TOKEN_PREFIXES.some((prefix) => normalizedKey === `${prefix}token`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface AutomaticScope {
  secrets: boolean;
  pii: boolean;
}

function automaticRedaction(value: unknown, scope: AutomaticScope): RedactionResult {
  if (typeof value === 'string') return scope.pii ? maskPii(value) : { value, matches: 0 };

  if (Array.isArray(value)) {
    let summary = 0;
    const redacted = value.map((entry) => {
      const result = automaticRedaction(entry, scope);
      summary += result.matches;
      return result.value;
    });
    return { value: redacted, matches: summary };
  }

  if (!isObject(value)) return { value, matches: 0 };

  let matches = 0;
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (scope.secrets && isAutomaticSensitiveKey(key)) {
      redacted[key] = REDACTED_VALUE;
      matches++;
      continue;
    }
    const phone =
      scope.pii && PHONE_KEYS.has(normalizeKey(key)) ? maskPhoneKeyValue(key, entry) : undefined;
    const result = phone ?? automaticRedaction(entry, scope);
    redacted[key] = result.value;
    matches += result.matches;
  }
  return { value: redacted, matches };
}

function matchesSegment(segment: string, key: string): boolean {
  return segment === '*' || segment === key;
}

function redactSelectorMatch(value: unknown, segments: string[], index: number): RedactionResult {
  if (index === segments.length) {
    return value === REDACTED_VALUE ? { value, matches: 0 } : { value: REDACTED_VALUE, matches: 1 };
  }

  if (Array.isArray(value)) {
    let matches = 0;
    const nextIndex = segments[index] === '*' ? index + 1 : index;
    const redacted = value.map((entry) => {
      const result = redactSelectorMatch(entry, segments, nextIndex);
      matches += result.matches;
      return result.value;
    });
    return { value: redacted, matches };
  }

  if (!isObject(value)) return { value, matches: 0 };

  let matches = 0;
  const redacted: Record<string, unknown> = { ...value };
  for (const [key, entry] of Object.entries(value)) {
    if (!matchesSegment(segments[index], key)) continue;
    const result = redactSelectorMatch(entry, segments, index + 1);
    redacted[key] = result.value;
    matches += result.matches;
  }
  return { value: redacted, matches };
}

function redactSelectorSearch(value: unknown, segments: string[]): RedactionResult {
  if (Array.isArray(value)) {
    let matches = 0;
    const redacted = value.map((entry) => {
      const result = redactSelectorSearch(entry, segments);
      matches += result.matches;
      return result.value;
    });
    return { value: redacted, matches };
  }

  if (!isObject(value)) return { value, matches: 0 };

  let matches = 0;
  const redacted: Record<string, unknown> = { ...value };
  for (const [key, entry] of Object.entries(value)) {
    if (matchesSegment(segments[0], key)) {
      const matched = redactSelectorMatch(entry, segments, 1);
      const searched = redactSelectorSearch(matched.value, segments);
      redacted[key] = searched.value;
      matches += matched.matches + searched.matches;
    } else {
      const result = redactSelectorSearch(entry, segments);
      redacted[key] = result.value;
      matches += result.matches;
    }
  }
  return { value: redacted, matches };
}

function manualRedaction(value: unknown, selectors: string[]): RedactionResult {
  let redacted = value;
  let matches = 0;
  for (const selector of selectors) {
    const result = redactSelectorSearch(redacted, selector.split('.'));
    redacted = result.value;
    matches += result.matches;
  }
  return { value: redacted, matches };
}

export function validateRedactionPath(path: string): string {
  const segments = path.split('.');
  if (
    path.length === 0 ||
    segments.some((segment) => segment.length === 0 || (segment !== '*' && /[*.[\]]/.test(segment)))
  ) {
    throw new Error(`Invalid redaction path '${path}'`);
  }
  return segments.join('.');
}

export function buildRedactionPolicy(
  automaticEnabled: boolean,
  manualEnabled: boolean,
  fields: IDataObject,
  piiEnabled = true,
): RedactionPolicy {
  if (!manualEnabled) {
    return { automaticEnabled, piiEnabled, manualEnabled, selectors: [] };
  }

  const fieldPaths = fields.fieldPaths;
  const entries = Array.isArray(fieldPaths) ? fieldPaths : [];
  const selectors = [
    ...new Set(
      entries.map((entry) => validateRedactionPath(String((entry as IDataObject).path || ''))),
    ),
  ];
  return { automaticEnabled, piiEnabled, manualEnabled, selectors };
}

function automaticScope(policy: RedactionPolicy): AutomaticScope {
  return { secrets: policy.automaticEnabled, pii: policy.piiEnabled };
}

function redactWithPolicy(value: unknown, policy: RedactionPolicy): RedactionResult {
  let redacted = value;
  let automaticMatches = 0;
  let manualMatches = 0;

  if (policy.automaticEnabled || policy.piiEnabled) {
    const result = automaticRedaction(redacted, automaticScope(policy));
    redacted = result.value;
    automaticMatches = result.matches;
  }
  if (policy.manualEnabled) {
    const result = manualRedaction(redacted, policy.selectors);
    redacted = result.value;
    manualMatches = result.matches;
  }
  return { value: redacted, matches: automaticMatches + manualMatches };
}

const MAX_EMBEDDED_JSON_DEPTH = 5;

// n8n hands a tool's result to the agent as text, so `observation` is a JSON string or a
// structure that holds JSON strings, such as `[{"response": "{...}"}]`. Field-name rules
// cannot see inside them until they are decoded. Each string is decoded, redacted by the
// policy and encoded again, so the shape of the value is unchanged.
function redactEmbeddedValue(
  value: unknown,
  policy: RedactionPolicy,
  counter: { matches: number },
  depth: number,
): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trimStart();
    if (depth >= MAX_EMBEDDED_JSON_DEPTH || (trimmed[0] !== '{' && trimmed[0] !== '['))
      return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
    const result = redactWithPolicy(
      // JSON.parse accepts nesting far deeper than the recursive walks below survive.
      redactEmbeddedValue(limitDepth(parsed), policy, counter, depth + 1),
      policy,
    );
    counter.matches += result.matches;
    return JSON.stringify(limitDepth(result.value));
  }
  if (Array.isArray(value)) return value.map((v) => redactEmbeddedValue(v, policy, counter, depth));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactEmbeddedValue(v, policy, counter, depth)]),
    );
  }
  return value;
}

function redactObservations(
  item: IDataObject,
  policy: RedactionPolicy,
  counter: { matches: number },
) {
  const steps = item.intermediateSteps;
  if (!Array.isArray(steps)) return item;
  return {
    ...item,
    intermediateSteps: steps.map((step) =>
      isObject(step) && step.observation !== undefined
        ? { ...step, observation: redactEmbeddedValue(step.observation, policy, counter, 0) }
        : step,
    ),
  };
}

export function redactCapture(
  sources: SpanSource[],
  metadata: IDataObject,
  policy: RedactionPolicy,
): { sources: SpanSource[]; metadata: IDataObject; summary: RedactionSummary } {
  let automaticMatches = 0;
  let manualMatches = 0;

  // Every walk below is recursive, so captured data is depth-capped before any of them runs.
  const redact = (input: unknown): unknown => {
    const value = limitDepth(input);
    const result = redactWithPolicy(value, policy);
    const automatic =
      policy.automaticEnabled || policy.piiEnabled
        ? automaticRedaction(value, automaticScope(policy))
        : { value, matches: 0 };
    automaticMatches += automatic.matches;
    if (policy.manualEnabled) {
      manualMatches += manualRedaction(automatic.value, policy.selectors).matches;
    }
    return result.value;
  };

  const embedded = { matches: 0 };
  const redactItem = (item: IDataObject): IDataObject =>
    redact(redactObservations(limitDepth(item) as IDataObject, policy, embedded)) as IDataObject;
  const redactedSources = sources.map((source) => ({
    ...source,
    parameters: source.parameters ? (redact(source.parameters) as IDataObject) : undefined,
    items: source.items.map(redactItem),
    ...(source.branches && { branches: source.branches.map((branch) => branch.map(redactItem)) }),
  }));
  if (policy.automaticEnabled || policy.piiEnabled) automaticMatches += embedded.matches;
  else manualMatches += embedded.matches;

  const protectedMetadata = new Set(['workflowId', 'workflowName', 'timestamp']);
  const userMetadata: IDataObject = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!protectedMetadata.has(key)) userMetadata[key] = value;
  }
  const redactedMetadata = {
    ...metadata,
    ...((redact(userMetadata) as unknown as IDataObject) || {}),
  };

  return {
    sources: redactedSources,
    metadata: redactedMetadata,
    summary: {
      automaticEnabled: policy.automaticEnabled,
      piiEnabled: policy.piiEnabled,
      manualEnabled: policy.manualEnabled,
      valuesRedacted: automaticMatches + manualMatches,
      automaticMatches,
      manualMatches,
    },
  };
}
