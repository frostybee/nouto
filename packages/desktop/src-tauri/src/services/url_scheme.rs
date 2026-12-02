// The scheme a URL gets when the user left it out.
// Rust equivalent of `withDefaultScheme` in @nouto/core (utils/validation.ts);
// keep the two in step, so Send, the runner and benchmarks agree.

/// Name endings reserved for local and private networks, which rarely serve HTTPS.
const LOCAL_SUFFIXES: [&str; 6] = [
    ".localhost",
    ".local",
    ".test",
    ".internal",
    ".lan",
    ".home.arpa",
];

/// Whether `url` starts with a scheme: a name followed by `://`.
/// A port colon (`localhost:8080`) is not a scheme.
fn has_scheme(url: &str) -> bool {
    match url.find("://") {
        Some(end) if end > 0 => url[..end]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '.' | '-')),
        _ => false,
    }
}

/// The scheme for a URL that has none. An explicit port 80 means `http` and port 443
/// means `https`, whatever the host. Otherwise a local or private host gets `http`:
/// `localhost`, an IP address, a single-label name such as `myserver`, or a name with
/// a reserved local ending. Any other host gets `https`.
fn default_scheme_for(url_without_scheme: &str) -> &'static str {
    // The authority ends at the path, query or fragment; drop any `user:pass@`
    let authority = url_without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority
        .rsplit('@')
        .next()
        .unwrap_or(authority)
        .to_ascii_lowercase();
    let (host, port) = match host_port.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => (host, port),
        _ => (host_port.as_str(), ""),
    };
    match port {
        "80" => return "http",
        "443" => return "https",
        _ => {}
    }
    // A bracketed IPv6 address
    if host_port.starts_with('[') {
        return "http";
    }
    let host = host.strip_suffix('.').unwrap_or(host);
    if host == "localhost" || !host.contains('.') {
        return "http";
    }
    // An IPv4 address. A host of only digits and dots is never a public name, and
    // counting a partial one (`192.168.1`) keeps the choice stable while it is typed.
    let is_numeric = host.chars().all(|c| c.is_ascii_digit() || c == '.');
    if is_numeric || LOCAL_SUFFIXES.iter().any(|suffix| host.ends_with(suffix)) {
        "http"
    } else {
        "https"
    }
}

/// The URL a request is sent to when the scheme is missing: `http://` for a local or
/// private host, `https://` for any other, unless an explicit port 80 or 443 decides.
/// Call it after variable substitution.
pub fn with_default_scheme(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() || has_scheme(trimmed) {
        return trimmed.to_string();
    }
    format!("{}://{}", default_scheme_for(trimmed), trimmed)
}

#[cfg(test)]
mod tests {
    use super::with_default_scheme;

    #[test]
    fn local_hosts_get_http() {
        for (input, expected) in [
            (
                "localhost/ratelimit-api/",
                "http://localhost/ratelimit-api/",
            ),
            ("localhost:8080/x", "http://localhost:8080/x"),
            ("127.0.0.1:3000", "http://127.0.0.1:3000"),
            ("192.168.1.20/ping", "http://192.168.1.20/ping"),
            ("8.8.8.8", "http://8.8.8.8"),
            ("192.168.1", "http://192.168.1"),
            ("[::1]:3000/x", "http://[::1]:3000/x"),
            ("myserver:9000/health", "http://myserver:9000/health"),
            ("api.test/users", "http://api.test/users"),
            ("printer.local", "http://printer.local"),
            ("app.localhost:5173", "http://app.localhost:5173"),
            ("svc.internal/x", "http://svc.internal/x"),
            ("nas.lan/files", "http://nas.lan/files"),
            ("router.home.arpa", "http://router.home.arpa"),
            ("LOCALHOST/x", "http://LOCALHOST/x"),
            (
                "user:pass@localhost:8080/x",
                "http://user:pass@localhost:8080/x",
            ),
        ] {
            assert_eq!(with_default_scheme(input), expected, "{input}");
        }
    }

    #[test]
    fn other_hosts_get_https() {
        for (input, expected) in [
            ("api.github.com", "https://api.github.com"),
            (
                "api.github.com/users?page=2",
                "https://api.github.com/users?page=2",
            ),
            ("example.com:8443/x", "https://example.com:8443/x"),
            (
                "example.com?next=localhost",
                "https://example.com?next=localhost",
            ),
            ("user@example.com/x", "https://user@example.com/x"),
            ("1.2.3.4.example.com", "https://1.2.3.4.example.com"),
            ("mylocal.com", "https://mylocal.com"),
        ] {
            assert_eq!(with_default_scheme(input), expected, "{input}");
        }
    }

    #[test]
    fn port_80_and_443_decide_the_scheme_whatever_the_host() {
        for (input, expected) in [
            ("example.com:80/x", "http://example.com:80/x"),
            ("api.github.com:80", "http://api.github.com:80"),
            ("localhost:443/x", "https://localhost:443/x"),
            ("127.0.0.1:443", "https://127.0.0.1:443"),
            ("[::1]:443/x", "https://[::1]:443/x"),
            ("myserver:443", "https://myserver:443"),
            ("nas.lan:443", "https://nas.lan:443"),
            (
                "user:pass@example.com:80/x",
                "http://user:pass@example.com:80/x",
            ),
            // Other ports leave the host rule in charge
            ("example.com:8080/x", "https://example.com:8080/x"),
            ("example.com:8443", "https://example.com:8443"),
            ("localhost:8443", "http://localhost:8443"),
            ("example.com:4430", "https://example.com:4430"),
            // A port-like number in the path does not count
            ("example.com/a:80", "https://example.com/a:80"),
        ] {
            assert_eq!(with_default_scheme(input), expected, "{input}");
        }
    }

    #[test]
    fn a_url_with_a_scheme_is_left_alone() {
        for url in [
            "http://api.github.com",
            "https://localhost:8443/x",
            "HTTPS://api.example.com",
            "ws://localhost:9000",
        ] {
            assert_eq!(with_default_scheme(url), url);
        }
    }

    #[test]
    fn a_scheme_later_in_the_url_does_not_count() {
        assert_eq!(
            with_default_scheme("localhost/redirect?to=http://other.test"),
            "http://localhost/redirect?to=http://other.test"
        );
        assert_eq!(
            with_default_scheme("example.com/redirect?to=http://other.test"),
            "https://example.com/redirect?to=http://other.test"
        );
    }

    #[test]
    fn whitespace_is_trimmed_and_empty_stays_empty() {
        assert_eq!(with_default_scheme("  localhost/x "), "http://localhost/x");
        assert_eq!(with_default_scheme(""), "");
        assert_eq!(with_default_scheme("   "), "");
    }
}
