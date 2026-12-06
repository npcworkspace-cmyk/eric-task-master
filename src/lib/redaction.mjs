const SENSITIVE_KEY_PATTERN = /^(?:authorization|proxy[-_]?authorization|headers?|cookies?|set[-_]?cookie|manager[-_]?token|(?:access|refresh|id|auth|bearer|session)[-_]?token|tokens?|session(?:[-_]?id)?|api[-_]?key|apikey|x[-_]?api[-_]?key|client[-_]?secret|private[-_]?key|credentials?|jwt|passwords?|passwd|secrets?)$/i;

const NAMED_SECRET = /((?:^|[^a-z0-9_-])["']?(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|manager[-_]?token|(?:access|refresh|id|auth|bearer|session)[-_]?token|token|session(?:[-_]?id)?|api[-_]?key|apikey|x[-_]?api[-_]?key|client[-_]?secret|private[-_]?key|credential|jwt|password|passwd|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&\r\n}]+)/gi;
const PREFIXED_SECRET = /((?:^|[\s,;{])["']?(?:[a-z0-9]+[-_])+(?:api[-_]?key|token|session[-_]?id|private[-_]?key|credential|jwt|password|passwd|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&\r\n}]+)/gi;
const QUERY_SECRET = /([?&](?:authorization|auth|token|access_token|refresh_token|id_token|auth_token|bearer_token|session|session_token|session_id|sessionid|api_key|apikey|x-api-key|key|client_secret|private_key|credential|jwt|password|passwd|secret)=)[^&#\s]*/gi;
const AUTH_HEADER = /((?:^|[^a-z0-9_-])(?:authorization|proxy[-_]?authorization)\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\r\n}]+)/gi;
const COOKIE_HEADER = /((?:^|[\r\n])\s*(?:cookie|set-cookie)\s*:\s*)[^\r\n]*/gi;
const BEARER_VALUE = /(\bbearer\s+)[a-z0-9._~+/=-]+/gi;
const HTTP_URL = /(?:https?|socks5):\/\/[^\s"'<>]+/gi;
const URL_CREDENTIALS = /((?:https?|socks5):\/\/)[^\s/"'<>]*@/gi;
const URL_SIGNATURE = /([?&](?:sign|signature)=)[^&#\s]*/gi;
const FILE_URL = /file:\/\/\/[^\s"'<>]+/gi;
const WINDOWS_ABSOLUTE_PATH = /(^|[^A-Za-z0-9+.-])([A-Za-z]:[\\/][^\s"'<>]*)/gm;
const UNC_ABSOLUTE_PATH = /(^|[\s("'=,:;])(\\\\[^\s"'<>]+)/gm;
const POSIX_ABSOLUTE_PATH = /(^|[\s("'=,:;])(\/(?!\/)[^\s"'<>),;}:]+)/gm;

export function isSensitiveKey(key) {
  const normalized = String(key ?? '').trim();
  if (!normalized) return false;
  if (/^(?:sign|signature|extract[-_]?url|proxy[-_]?record)$/iu.test(normalized)) return true;
  if (SENSITIVE_KEY_PATTERN.test(normalized)) return true;
  const compact = normalized.replace(/[-_\s]/g, '').toLowerCase();
  return /^(?:authorization|proxyauthorization|headers?|cookies?|setcookie|managertoken|(?:access|refresh|id|auth|bearer|session)?tokens?|session(?:id)?|apikey|xapikey|clientsecret|privatekey|credentials?|jwt|passwords?|passwd|secrets?)$/.test(compact)
    || /(?:apikey|token|sessionid|privatekey|credential|jwt|password|passwd|secret)$/.test(compact);
}

export function redactSensitiveText(value) {
  return String(value)
    .replace(URL_CREDENTIALS, '$1[REDACTED]@')
    .replace(URL_SIGNATURE, '$1[REDACTED]')
    .replace(AUTH_HEADER, '$1[REDACTED]')
    .replace(COOKIE_HEADER, '$1[REDACTED]')
    .replace(PREFIXED_SECRET, '$1[REDACTED]')
    .replace(NAMED_SECRET, '$1[REDACTED]')
    .replace(QUERY_SECRET, '$1[REDACTED]')
    .replace(BEARER_VALUE, '$1[REDACTED]');
}

function hasSecretNamedValueShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'value')) {
    return false;
  }
  const descriptor = typeof value.name === 'string'
    ? value.name
    : typeof value.key === 'string'
      ? value.key
      : '';
  const looksLikeCookie = typeof value.name === 'string' && (
    typeof value.domain === 'string' || typeof value.path === 'string' ||
    typeof value.httpOnly === 'boolean' || typeof value.secure === 'boolean' ||
    typeof value.sameSite === 'string'
  );
  return looksLikeCookie || isSensitiveKey(descriptor) ||
    /(?:^|[-_])(auth|authorization|bearer|cookie|credential|jwt|password|secret|session|token)(?:$|[-_])/iu.test(descriptor);
}

function sanitizePublicHttpUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'socks5:'].includes(url.protocol)) return value;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '[REDACTED_URL]';
  }
}

export function redactPublicText(value, { pathReplacement = '[local-path-hidden]' } = {}) {
  const urls = [];
  const withUrlPlaceholders = redactSensitiveText(value)
    .replace(HTTP_URL, (url) => {
      const index = urls.push(sanitizePublicHttpUrl(url)) - 1;
      return `\uE000${index}\uE001`;
    });
  return withUrlPlaceholders
    .replace(FILE_URL, pathReplacement)
    .replace(WINDOWS_ABSOLUTE_PATH, (_match, prefix) => `${prefix}${pathReplacement}`)
    .replace(UNC_ABSOLUTE_PATH, (_match, prefix) => `${prefix}${pathReplacement}`)
    .replace(POSIX_ABSOLUTE_PATH, (_match, prefix) => `${prefix}${pathReplacement}`)
    .replace(/\uE000(\d+)\uE001/g, (_match, index) => urls[Number(index)] ?? '[REDACTED_URL]');
}

export function redactSensitiveValue(value, { depth = 0, maxDepth = 12, maxItems = 1_000 } = {}) {
  if (depth > maxDepth) return '[truncated]';
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) {
    const redacted = value.slice(0, maxItems).map((item) => redactSensitiveValue(item, {
      depth: depth + 1,
      maxDepth,
      maxItems
    }));
    if (value.length > maxItems) {
      redacted.push({
        __taskMasterTruncated: {
          kind: 'array',
          includedItems: maxItems,
          omittedItems: value.length - maxItems
        }
      });
    }
    return redacted;
  }
  if (!value || typeof value !== 'object') return value;
  const redactNamedValue = hasSecretNamedValueShape(value);
  const safe = {};
  const entries = Object.entries(value);
  for (const [key, item] of entries.slice(0, maxItems)) {
    if (isSensitiveKey(key)) continue;
    if (redactNamedValue && key === 'value') {
      safe.value = '[REDACTED]';
      continue;
    }
    safe[key] = redactSensitiveValue(item, { depth: depth + 1, maxDepth, maxItems });
  }
  if (entries.length > maxItems) {
    safe.__taskMasterTruncated = {
      kind: 'object',
      includedItems: maxItems,
      omittedItems: entries.length - maxItems
    };
  }
  return safe;
}

export function redactPublicValue(value, { depth = 0, maxDepth = 12, maxItems = 1_000 } = {}) {
  if (depth > maxDepth) return '[truncated]';
  if (typeof value === 'string') return redactPublicText(value);
  if (Array.isArray(value)) {
    const redacted = value.slice(0, maxItems).map((item) => redactPublicValue(item, {
      depth: depth + 1,
      maxDepth,
      maxItems
    }));
    if (value.length > maxItems) {
      redacted.push({
        __taskMasterTruncated: {
          kind: 'array',
          includedItems: maxItems,
          omittedItems: value.length - maxItems
        }
      });
    }
    return redacted;
  }
  if (!value || typeof value !== 'object') return value;
  const redactNamedValue = hasSecretNamedValueShape(value);
  const safe = {};
  const entries = Object.entries(value);
  for (const [key, item] of entries.slice(0, maxItems)) {
    if (isSensitiveKey(key)) continue;
    if (redactNamedValue && key === 'value') {
      safe.value = '[REDACTED]';
      continue;
    }
    safe[key] = redactPublicValue(item, { depth: depth + 1, maxDepth, maxItems });
  }
  if (entries.length > maxItems) {
    safe.__taskMasterTruncated = {
      kind: 'object',
      includedItems: maxItems,
      omittedItems: entries.length - maxItems
    };
  }
  return safe;
}
