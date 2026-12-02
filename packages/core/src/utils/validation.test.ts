import { suggestUrlFix, withDefaultScheme } from './validation';

// The same cases as the Rust copy (desktop: services/url_scheme.rs)
describe('withDefaultScheme', () => {
  it.each([
    ['localhost/ratelimit-api/', 'http://localhost/ratelimit-api/'],
    ['localhost:8080/x', 'http://localhost:8080/x'],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000'],
    ['192.168.1.20/ping', 'http://192.168.1.20/ping'],
    ['8.8.8.8', 'http://8.8.8.8'],
    ['192.168.1', 'http://192.168.1'],
    ['[::1]:3000/x', 'http://[::1]:3000/x'],
    ['myserver:9000/health', 'http://myserver:9000/health'],
    ['api.test/users', 'http://api.test/users'],
    ['printer.local', 'http://printer.local'],
    ['app.localhost:5173', 'http://app.localhost:5173'],
    ['svc.internal/x', 'http://svc.internal/x'],
    ['LOCALHOST/x', 'http://LOCALHOST/x'],
    ['user:pass@localhost:8080/x', 'http://user:pass@localhost:8080/x'],
  ])('sends the local host %s over http://', (input, expected) => {
    expect(withDefaultScheme(input)).toBe(expected);
  });

  it.each([
    ['api.github.com', 'https://api.github.com'],
    ['api.github.com/users?page=2', 'https://api.github.com/users?page=2'],
    ['example.com:8443/x', 'https://example.com:8443/x'],
    ['example.com?next=localhost', 'https://example.com?next=localhost'],
    ['user@example.com/x', 'https://user@example.com/x'],
    ['1.2.3.4.example.com', 'https://1.2.3.4.example.com'],
    ['mylocal.com', 'https://mylocal.com'],
  ])('sends the host %s over https://', (input, expected) => {
    expect(withDefaultScheme(input)).toBe(expected);
  });

  it.each(['http://api.github.com', 'https://localhost:8443/x', 'HTTPS://api.example.com', 'ws://localhost:9000'])(
    'leaves %s alone, because it has a scheme',
    (url) => {
      expect(withDefaultScheme(url)).toBe(url);
    },
  );

  it('ignores a scheme that appears later in the URL', () => {
    expect(withDefaultScheme('localhost/redirect?to=http://other.test')).toBe(
      'http://localhost/redirect?to=http://other.test',
    );
    expect(withDefaultScheme('example.com/redirect?to=http://other.test')).toBe(
      'https://example.com/redirect?to=http://other.test',
    );
  });

  it('trims pasted whitespace before checking', () => {
    expect(withDefaultScheme('  localhost/x ')).toBe('http://localhost/x');
    expect(withDefaultScheme(' https://api.example.com\n')).toBe('https://api.example.com');
  });

  it('returns an empty string for an empty URL', () => {
    expect(withDefaultScheme('')).toBe('');
    expect(withDefaultScheme('   ')).toBe('');
  });
});

describe('suggestUrlFix', () => {
  it('suggests the scheme the request would be sent with', () => {
    expect(suggestUrlFix('localhost:3000/x')).toBe('http://localhost:3000/x');
    expect(suggestUrlFix('127.0.0.1:4021/ping')).toBe('http://127.0.0.1:4021/ping');
    expect(suggestUrlFix('192.168.1')).toBe('http://192.168.1');
    expect(suggestUrlFix('api.test/users')).toBe('http://api.test/users');
    expect(suggestUrlFix('api.github.com')).toBe('https://api.github.com');
    expect(suggestUrlFix('example.com:8443/x')).toBe('https://example.com:8443/x');
  });

  it('agrees with withDefaultScheme whenever it suggests a scheme', () => {
    for (const url of ['localhost', 'localhost:8080', '10.0.0.5/x', 'printer.local', 'api.github.com/users', 'a.b']) {
      expect(suggestUrlFix(url)).toBe(withDefaultScheme(url));
    }
  });

  it('waits while the host is still being typed', () => {
    expect(suggestUrlFix('api.')).toBeNull();
    expect(suggestUrlFix('192.168.')).toBeNull();
    expect(suggestUrlFix('my')).toBeNull();
  });

  it('suggests nothing for a URL that has a scheme, a variable, or nothing in it', () => {
    expect(suggestUrlFix('http://localhost:3000')).toBeNull();
    expect(suggestUrlFix('https://api.github.com')).toBeNull();
    expect(suggestUrlFix('ws://localhost:9000')).toBeNull();
    expect(suggestUrlFix('ftp://files.example.com')).toBeNull();
    expect(suggestUrlFix('{{baseUrl}}/users')).toBeNull();
    expect(suggestUrlFix('')).toBeNull();
  });

  it('still repairs a scheme with a single slash', () => {
    expect(suggestUrlFix('http:/example.com')).toBe('http://example.com');
    expect(suggestUrlFix('HTTPS:/example.com/x')).toBe('https://example.com/x');
  });
});
