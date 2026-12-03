// URL and request validation utilities

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates a URL string for use in HTTP requests
 */
export function validateUrl(url: string): ValidationResult {
  // Empty check
  if (!url || !url.trim()) {
    return { valid: false, error: 'URL is required' };
  }

  const trimmedUrl = url.trim();

  // Check for variable placeholders ({{var}}) - allow these to pass through
  // They will be substituted before the request is sent
  const hasVariables = /\{\{[^}]+\}\}/.test(trimmedUrl);

  // If the URL is entirely a variable placeholder, it's valid
  if (/^\{\{[^}]+\}\}$/.test(trimmedUrl)) {
    return { valid: true };
  }

  // Replace variable placeholders with dummy values for URL parsing
  const urlForParsing = trimmedUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder');

  // Check for protocol (http, https, ws, wss)
  if (!/^(https?|wss?):\/\//i.test(urlForParsing)) {
    // Allow URLs without protocol (will be treated as http)
    // But validate the rest of the URL
    const withProtocol = 'http://' + urlForParsing;
    return validateUrlFormat(withProtocol, hasVariables);
  }

  // For ws/wss URLs, convert to http/https for URL parsing validation
  if (/^wss?:\/\//i.test(urlForParsing)) {
    const httpUrl = urlForParsing.replace(/^ws(s?):\/\//i, 'http$1://');
    return validateUrlFormat(httpUrl, hasVariables);
  }

  return validateUrlFormat(urlForParsing, hasVariables);
}

function validateUrlFormat(url: string, hasVariables: boolean): ValidationResult {
  try {
    const parsed = new URL(url);

    // Check for valid hostname
    if (!parsed.hostname) {
      return { valid: false, error: 'Invalid hostname' };
    }

    // Check for localhost or IP addresses
    const isLocalhost = parsed.hostname === 'localhost';
    const isIP = /^(\d{1,3}\.){3}\d{1,3}$/.test(parsed.hostname);

    // For regular hostnames, check for valid domain format
    if (!isLocalhost && !isIP && !hasVariables) {
      // Must have at least one dot or be a valid single-word host
      const hostParts = parsed.hostname.split('.');
      if (hostParts.length === 1 && hostParts[0].length < 2) {
        return { valid: false, error: 'Invalid hostname' };
      }
    }

    // Check for spaces in the URL (excluding query string which allows encoded spaces)
    const pathAndSearch = parsed.pathname + parsed.search;
    if (pathAndSearch.includes(' ')) {
      return { valid: false, error: 'URL contains invalid spaces' };
    }

    return { valid: true };
  } catch (e) {
    return { valid: false, error: 'Invalid URL format' };
  }
}

/** Name endings reserved for local and private networks, which rarely serve HTTPS. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.test', '.internal', '.lan', '.home.arpa'];

/**
 * The scheme for a URL that has none. An explicit port 80 means `http` and port 443
 * means `https`, whatever the host. Otherwise a local or private host gets `http`:
 * `localhost`, an IP address, a single-label name such as `myserver`, or a name with
 * a reserved local ending. Any other host gets `https`.
 */
function defaultSchemeFor(urlWithoutScheme: string): 'http' | 'https' {
  // The authority ends at the path, query or fragment; drop any `user:pass@`
  const authority = urlWithoutScheme.split(/[/?#]/, 1)[0];
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase();
  const port = /:(\d+)$/.exec(hostPort)?.[1];
  if (port === '80') return 'http';
  if (port === '443') return 'https';
  // A bracketed IPv6 address
  if (hostPort.startsWith('[')) return 'http';
  const host = hostPort.replace(/:\d*$/, '').replace(/\.$/, '');
  if (host === 'localhost' || !host.includes('.')) return 'http';
  // An IPv4 address. A host of only digits and dots is never a public name, and
  // counting a partial one (`192.168.1`) keeps the choice stable while it is typed.
  if (/^[\d.]+$/.test(host)) return 'http';
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix)) ? 'http' : 'https';
}

/**
 * The URL a request is sent to when the user left out the scheme. A local or
 * private host (`localhost`, an IP address, `myserver`, `api.test`) gets `http://`,
 * because local servers rarely have a certificate. Any other host gets `https://`,
 * which saves the redirect a public API would answer plain HTTP with. An explicit
 * port 80 or 443 decides the scheme instead of the host.
 *
 * Send, the collection runner and benchmarks must agree on this, so they share it.
 * The desktop runner has the same rule in Rust (`services/url_scheme.rs`).
 * Call it after variable substitution, so `{{host}}/x` is judged by the host the
 * variable holds, and a variable can supply the scheme itself.
 *
 * With `kind` set to `'ws'` the same choice yields `ws://` and `wss://`, for
 * WebSocket URLs.
 */
export function withDefaultScheme(url: string, kind: 'http' | 'ws' = 'http'): string {
  const trimmed = url.trim();
  // A port colon (`localhost:8080`) is not a scheme: a scheme is followed by `://`
  if (!trimmed || /^[\w+.-]+:\/\//.test(trimmed)) return trimmed;
  const scheme = defaultSchemeFor(trimmed);
  return `${kind === 'ws' ? (scheme === 'http' ? 'ws' : 'wss') : scheme}://${trimmed}`;
}

/**
 * The URL a WebSocket connection is opened on. A URL without a scheme gets `ws://`
 * or `wss://` by the rule above. `http://` becomes `ws://` and `https://` becomes
 * `wss://`, so a pasted HTTP URL connects; not every WebSocket client accepts those.
 */
export function toWebSocketUrl(url: string): string {
  return withDefaultScheme(url, 'ws').replace(/^http(s?):\/\//i, (_match, s: string) => `ws${s.toLowerCase()}://`);
}

/**
 * Checks if a URL might be incomplete (user is still typing)
 */
export function isIncompleteUrl(url: string): boolean {
  if (!url || url.length < 3) return true;

  // Check if URL ends with protocol separator
  if (url.endsWith('://') || url.endsWith(':/')) return true;

  // Check if URL ends with a dot (domain being typed)
  if (url.endsWith('.')) return true;

  return false;
}

/**
 * Suggests a fix for common URL issues
 */
export function suggestUrlFix(url: string, kind: 'http' | 'ws' = 'http'): string | null {
  if (!url) return null;

  const trimmed = url.trim();

  // Fix malformed protocol (single slash instead of double)
  // e.g., "http:/example.com" -> "http://example.com"
  const malformedProtocol = trimmed.match(/^(https?:)\/?([^/].*)$/i);
  if (malformedProtocol) {
    const [, protocol, rest] = malformedProtocol;
    // Only suggest if the current URL doesn't already have correct double slashes
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
      return `${protocol.toLowerCase()}//${rest}`;
    }
  }

  // Missing scheme: suggest the one the request would be sent with anyway, so the
  // suggestion (applied as typed when auto-correct is on) never disagrees with Send
  if (trimmed && !trimmed.startsWith('http://') && !trimmed.startsWith('https://') && !trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
    // Check if it looks like a domain. A trailing dot means the host is still being typed.
    if (/^[a-zA-Z0-9]/.test(trimmed) && (trimmed.includes('.') || trimmed.startsWith('localhost')) && !trimmed.endsWith('.')) {
      const fixed = withDefaultScheme(trimmed, kind);
      return fixed !== trimmed ? fixed : null;
    }
  }

  return null;
}
