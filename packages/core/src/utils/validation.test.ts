import { withDefaultScheme } from './validation';

// The same cases as the Rust copy (desktop: services/url_scheme.rs)
describe('withDefaultScheme', () => {
  it.each([
    ['localhost/ratelimit-api/', 'http://localhost/ratelimit-api/'],
    ['localhost:8080/x', 'http://localhost:8080/x'],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000'],
    ['192.168.1.20/ping', 'http://192.168.1.20/ping'],
    ['8.8.8.8', 'http://8.8.8.8'],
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
