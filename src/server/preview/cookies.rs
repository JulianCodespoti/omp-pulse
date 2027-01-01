//! The cookies of a dev server, on a host that it shares with everything else.
//!
//! Cookies know a host and no port. On the phone that host is this computer's
//! own name, which Pulse, other services and every other dev server here answer
//! to as well. So each cookie of a preview carries the preview's number in front
//! of its name (`pulse.5173.session`), and a dev server is only ever sent its
//! own. The page's helper does the same to `document.cookie`.

use axum::http::{HeaderMap, HeaderValue, header};

use super::pass::{Pass, cookies};

pub fn prefix(asked: u16) -> String {
    format!("pulse.{asked}.")
}

/// Leave in a request only what the preview's own pages were given.
pub fn hand_over(headers: &mut HeaderMap, asked: u16) {
    let prefix = prefix(asked);
    let own: Vec<String> = cookies(headers)
        .filter_map(|(name, value)| Some(format!("{}={value}", name.strip_prefix(&prefix)?)))
        .collect();
    headers.remove(header::COOKIE);
    if let Ok(own) = HeaderValue::try_from(own.join("; "))
        && !own.is_empty()
    {
        headers.insert(header::COOKIE, own);
    }
}

/// A `Set-Cookie` line of a dev server, as the phone may keep it. `beside`: it
/// comes from another server than the page, and is reached under a path of its
/// own, so a path that the cookie names would never match.
pub fn take_over(line: &str, pass: &Pass, beside: bool) -> Option<HeaderValue> {
    let mut parts = line.split(';').map(str::trim);
    let (name, value) = parts.next()?.split_once('=')?;
    let mut kept = format!("{}{}={value}", prefix(pass.asked), name.trim());
    // A browser refuses `SameSite=None` without `Secure`, and `Secure` on a plain address.
    let elsewhere = pass.is_secure() && pass.is_elsewhere();
    for attribute in parts {
        let key = attribute.split('=').next().unwrap_or_default().trim();
        let drops = ["domain", "partitioned", "secure"];
        if drops.iter().any(|drop| key.eq_ignore_ascii_case(drop))
            || key.eq_ignore_ascii_case("samesite") && (elsewhere || !pass.is_secure())
            || key.eq_ignore_ascii_case("path") && beside
        {
            continue;
        }
        kept.push_str("; ");
        kept.push_str(attribute);
    }
    if beside {
        kept.push_str("; Path=/");
    }
    if pass.is_secure() {
        kept.push_str("; Secure");
    }
    if elsewhere {
        kept.push_str("; SameSite=None; Partitioned");
    }
    HeaderValue::try_from(kept).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on(origin: &str) -> Pass {
        Pass::new(None, "https://desk.ts.net".into(), origin.into(), 5173)
    }

    fn taken(line: &str, pass: &Pass, beside: bool) -> String {
        let value = take_over(line, pass, beside).unwrap();
        value.to_str().unwrap().to_owned()
    }

    #[test]
    fn a_dev_server_sees_its_own_cookies_only() {
        let mut headers = HeaderMap::new();
        let sent = "__Host-pulse-preview-1a2b3c4d=secret; pulse.5173.sid=a=b; pulse.3000.sid=c";
        headers.append(header::COOKIE, sent.parse().unwrap());
        headers.append(
            header::COOKIE,
            "other=1; pulse.5173.theme=".parse().unwrap(),
        );
        hand_over(&mut headers, 5173);
        assert_eq!(headers[header::COOKIE], "sid=a=b; theme=");
        hand_over(&mut headers, 3000);
        assert!(!headers.contains_key(header::COOKIE));
    }

    #[test]
    fn a_cookie_is_kept_under_the_previews_number() {
        let secure = on("https://desk.ts.net:8443");
        assert_eq!(
            taken(
                "sid=1; Domain=localhost; Path=/api; HttpOnly; SameSite=Lax",
                &secure,
                false
            ),
            "pulse.5173.sid=1; Path=/api; HttpOnly; SameSite=Lax; Secure"
        );
        assert_eq!(
            taken("__Host-sid=1; Secure; Path=/", &secure, false),
            "pulse.5173.__Host-sid=1; Path=/; Secure"
        );
        assert!(take_over("nonsense", &secure, false).is_none());
    }

    #[test]
    fn a_plain_address_keeps_cookies_that_ask_for_a_secure_one() {
        let plain = on("http://192.168.1.5:7683");
        assert_eq!(
            taken("sid=1; Secure; SameSite=None; Max-Age=60", &plain, false),
            "pulse.5173.sid=1; Max-Age=60"
        );
    }

    #[test]
    fn another_host_or_another_server_still_gets_its_cookies_back() {
        assert_eq!(
            taken(
                "sid=1; SameSite=Strict",
                &on("https://previews.example.com"),
                false
            ),
            "pulse.5173.sid=1; Secure; SameSite=None; Partitioned"
        );
        assert_eq!(
            taken("sid=1; Path=/api", &on("http://localhost:7683"), true),
            "pulse.5173.sid=1; Path=/"
        );
    }
}
