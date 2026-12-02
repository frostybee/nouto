import { withDefaultScheme } from './validation';

describe('withDefaultScheme', () => {
  it('adds http:// to a host without a scheme', () => {
    expect(withDefaultScheme('localhost/ratelimit-api/')).toBe('http://localhost/ratelimit-api/');
    expect(withDefaultScheme('api.example.com')).toBe('http://api.example.com');
    expect(withDefaultScheme('192.168.1.20')).toBe('http://192.168.1.20');
  });

  it('does not read a port as a scheme', () => {
    expect(withDefaultScheme('localhost:8080/x')).toBe('http://localhost:8080/x');
    expect(withDefaultScheme('127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(withDefaultScheme('[::1]:3000/x')).toBe('http://[::1]:3000/x');
  });

  it('leaves a URL that has a scheme alone', () => {
    expect(withDefaultScheme('http://localhost/x')).toBe('http://localhost/x');
    expect(withDefaultScheme('https://api.example.com')).toBe('https://api.example.com');
    expect(withDefaultScheme('HTTPS://api.example.com')).toBe('HTTPS://api.example.com');
    expect(withDefaultScheme('ws://localhost:9000')).toBe('ws://localhost:9000');
  });

  it('ignores a scheme that appears later in the URL', () => {
    expect(withDefaultScheme('localhost/redirect?to=http://other.test')).toBe(
      'http://localhost/redirect?to=http://other.test',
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
