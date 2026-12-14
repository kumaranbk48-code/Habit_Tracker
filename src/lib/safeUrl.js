function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
const BASE64_URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;

const DEFAULT_ALLOWED_PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
  'notify.windows.com',
  'push.opera.com',
  'push.yandex.ru',
  'pushy.me',
];

function isPrivateOrReservedIpv4(hostname) {
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol / 192.0.0.0/24 & 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isIpv4Literal(hostname) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || /^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname);
}

function isBlockedIpv6OrHost(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local') || clean.endsWith('.internal') || clean.endsWith('.arpa')) {
    return true;
  }
  if (clean === 'metadata.google.internal' || clean === 'metadata' || clean === 'instance-data') {
    return true;
  }
  if (clean.includes(':')) {
    // Reject all IPv6 literal destinations for outbound server push requests (browser push services use DNS hostnames)
    return true;
  }
  if (isIpv4Literal(clean) || isPrivateOrReservedIpv4(clean)) {
    return true;
  }
  if (!clean.includes('.')) {
    return true;
  }
  return false;
}

export function isAllowedPushEndpointHost(hostname, extraHostsEnv = globalThis.process?.env?.PUSH_ALLOWED_HOSTS || '') {
  const clean = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!clean || isBlockedIpv6OrHost(clean)) return false;

  const extraHosts = String(extraHostsEnv || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  const allowed = [...DEFAULT_ALLOWED_PUSH_HOST_SUFFIXES, ...extraHosts];
  return allowed.some((suffix) => clean === suffix || clean.endsWith(`.${suffix}`));
}

export function normalizeSafeHttpUrl(rawUrl, { allowHttp = true, maxLength = 2048 } = {}) {
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: 'URL must be a string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'URL is required' };
  }
  if (trimmed.length > maxLength) {
    return { valid: false, error: `URL must be ${maxLength} characters or less` };
  }
  if (hasControlChars(trimmed)) {
    return { valid: false, error: 'URL contains invalid control characters' };
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    return { valid: false, error: 'URL must include an explicit http:// or https:// scheme' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Please enter a valid URL starting with https:// or http://' };
  }

  const proto = parsed.protocol.toLowerCase();
  const allowedProtos = allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtos.includes(proto)) {
    return {
      valid: false,
      error: allowHttp
        ? 'Only http:// and https:// URLs are allowed'
        : 'Only https:// URLs are allowed',
    };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded credentials are not allowed' };
  }

  if (!parsed.hostname) {
    return { valid: false, error: 'URL must contain a valid hostname' };
  }

  return { valid: true, url: parsed.toString(), parsed };
}

export function getSafeResourceHref(rawUrl) {
  const checked = normalizeSafeHttpUrl(rawUrl, { allowHttp: true });
  return checked.valid ? checked.url : null;
}

export function validatePushSubscriptionPayload(subscription, options = {}) {
  if (!subscription || typeof subscription !== 'object' || Array.isArray(subscription)) {
    return { valid: false, error: 'subscription object is required' };
  }

  const urlCheck = normalizeSafeHttpUrl(subscription.endpoint, { allowHttp: false, maxLength: 2048 });
  if (!urlCheck.valid) {
    return { valid: false, error: urlCheck.error };
  }

  const { parsed } = urlCheck;
  if (parsed.port && parsed.port !== '443') {
    return { valid: false, error: 'Push subscription endpoint must use standard HTTPS port 443' };
  }

  if (isBlockedIpv6OrHost(parsed.hostname)) {
    return { valid: false, error: 'Push subscription endpoint destination is not permitted' };
  }

  if (!isAllowedPushEndpointHost(parsed.hostname, options.extraHostsEnv)) {
    return { valid: false, error: 'Unsupported push notification provider host' };
  }

  const keys = subscription.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    return { valid: false, error: 'subscription.keys with p256dh and auth are required' };
  }

  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';

  if (p256dh.length < 16 || p256dh.length > 512 || !BASE64_URL_REGEX.test(p256dh)) {
    return { valid: false, error: 'subscription.keys.p256dh must be a valid base64url key' };
  }
  if (auth.length < 8 || auth.length > 256 || !BASE64_URL_REGEX.test(auth)) {
    return { valid: false, error: 'subscription.keys.auth must be a valid base64url key' };
  }

  const sanitizedSubscription = {
    endpoint: urlCheck.url,
    ...(subscription.expirationTime !== undefined && subscription.expirationTime !== null
      ? { expirationTime: Number(subscription.expirationTime) || null }
      : {}),
    keys: { p256dh, auth },
  };

  return {
    valid: true,
    endpoint: urlCheck.url,
    subscription: sanitizedSubscription,
  };
}

export function isSafePushEgressEndpoint(endpoint, { allowTestDomains = globalThis.process?.env?.NODE_ENV === 'test' } = {}) {
  const urlCheck = normalizeSafeHttpUrl(endpoint, { allowHttp: false, maxLength: 2048 });
  if (!urlCheck.valid) return false;
  const { parsed } = urlCheck;
  if (parsed.port && parsed.port !== '443') return false;
  if (isBlockedIpv6OrHost(parsed.hostname)) return false;
  if (isAllowedPushEndpointHost(parsed.hostname)) return true;
  if (allowTestDomains && (parsed.hostname.endsWith('.test') || parsed.hostname.endsWith('.example'))) {
    return true;
  }
  return false;
}
