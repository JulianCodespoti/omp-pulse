//! A page that talks to another server on this computer: an app on one port and
//! its API on the next.
//!
//! On this computer the browser holds such a request to the rules for other
//! origins (CORS). On the phone both servers answer on the preview's one origin
//! and the browser sees nothing to check, so a script in a page could read any
//! local service, also one that only trusts this computer. The same rules are
//! therefore kept here: what fails in a browser at the desk fails on the phone,
//! and what works there works.

use axum::{
    body::Body,
    extract::Request,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::Response,
};

use super::{
    proxy::{To, is_added, refusal},
    wire,
};

/// Says to the page's helper that a request has to fail as a browser would have
/// failed it: with an error, not with an answer.
pub const REFUSED: &str = "x-pulse-refused";

pub enum Rules {
    /// A picture, script or font: shown without the page reading it.
    None,
    /// The page reads the answer.
    Cors {
        page: String,
        /// What the server must allow before it is asked at all; none for a
        /// request that a plain form could have made.
        preflight: Option<Preflight>,
    },
}

pub struct Preflight {
    method: Method,
    headers: Vec<String>,
}

impl Rules {
    /// None for a page, which has an origin of its own and cannot be shown here.
    pub fn of(request: &Request, page: &str) -> Option<Self> {
        let sent = request.headers();
        // Scripts cannot set this one. Without it (a plain address) the strict
        // rules are the safe guess.
        let shown_as = sent
            .get("sec-fetch-dest")
            .and_then(|dest| dest.to_str().ok());
        match shown_as {
            Some("document" | "iframe" | "frame" | "embed" | "object") => return None,
            Some("empty") | None => {}
            Some(_) => return Some(Self::None),
        }
        let method = request.method().clone();
        let mut headers = unusual_headers(sent);
        headers.sort_unstable();
        let simple = is_simple(&method) && headers.is_empty();
        Some(Self::Cors {
            page: page.to_owned(),
            preflight: (!simple).then_some(Preflight { method, headers }),
        })
    }

    /// Whether the server lets the page ask this at all.
    pub async fn allow_asking(&self, to: &To) -> bool {
        let Self::Cors {
            page,
            preflight: Some(asks),
        } = self
        else {
            return true;
        };
        let question = Request::options(&to.path)
            .header(header::HOST, format!("localhost:{}", to.port))
            .header(header::ORIGIN, page)
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, asks.method.as_str())
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                asks.headers.join(","),
            )
            .body(Body::empty());
        let Ok(question) = question else {
            return false;
        };
        match wire::send(to.port, to.tls, question).await {
            Ok(answer) => answer.status().is_success() && asks.allowed(answer.headers(), page),
            // Not running: the request itself says so better.
            Err(_) => true,
        }
    }

    /// Whether the page may read this answer.
    pub fn allow_reading(&self, answer: &HeaderMap) -> bool {
        match self {
            Self::None => true,
            Self::Cors { page, .. } => is_open_to(answer, page),
        }
    }
}

fn is_simple(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::POST)
}

fn is_open_to(answer: &HeaderMap, page: &str) -> bool {
    answer
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_some_and(|open| open == "*" || open == page)
}

impl Preflight {
    fn allowed(&self, answer: &HeaderMap, page: &str) -> bool {
        let listed = |name| -> Vec<String> {
            let lines = answer.get_all(name).iter();
            lines
                .filter_map(|line| line.to_str().ok())
                .flat_map(|line| line.split(','))
                .map(|item| item.trim().to_ascii_lowercase())
                .collect()
        };
        let methods = listed(header::ACCESS_CONTROL_ALLOW_METHODS);
        let headers = listed(header::ACCESS_CONTROL_ALLOW_HEADERS);
        let any = |list: &[String]| list.iter().any(|item| item == "*");
        is_open_to(answer, page)
            && (is_simple(&self.method)
                || any(&methods)
                || methods.contains(&self.method.as_str().to_ascii_lowercase()))
            && self
                .headers
                .iter()
                .all(|ask| headers.contains(ask) || (any(&headers) && ask != "authorization"))
    }
}

/// The headers that only a script sets, which a server has to allow.
fn unusual_headers(headers: &HeaderMap) -> Vec<String> {
    const BROWSERS_OWN: [&str; 19] = [
        "accept",
        "accept-encoding",
        "accept-language",
        "cache-control",
        "connection",
        "content-language",
        "content-length",
        "cookie",
        "dnt",
        "host",
        "if-modified-since",
        "if-none-match",
        "last-event-id",
        "origin",
        "pragma",
        "priority",
        "range",
        "referer",
        "user-agent",
    ];
    headers
        .iter()
        .filter(|(name, value)| match name.as_str() {
            "content-type" => !is_form(value),
            name => !BROWSERS_OWN.contains(&name) && !name.starts_with("sec-") && !is_added(name),
        })
        .map(|(name, _)| name.as_str().to_owned())
        .collect()
}

/// A kind of body that a form without any script can send.
fn is_form(kind: &HeaderValue) -> bool {
    let kind = kind.to_str().unwrap_or_default();
    let essence = kind.split(';').next().unwrap_or_default().trim();
    [
        "application/x-www-form-urlencoded",
        "multipart/form-data",
        "text/plain",
    ]
    .iter()
    .any(|form| essence.eq_ignore_ascii_case(form))
}

pub fn refused(page: &str, port: u16) -> Response {
    let why = format!("The server on port {port} does not allow requests from {page} (CORS).");
    let mut response = refusal(StatusCode::FORBIDDEN, &why);
    response
        .headers_mut()
        .insert(REFUSED, HeaderValue::from_static("cors"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = "http://localhost:5173";

    fn request(method: Method, headers: &[(&str, &str)]) -> Request {
        let mut request = Request::builder().method(method).uri("/orders");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.body(Body::empty()).unwrap()
    }

    fn preflight(method: Method, headers: &[(&str, &str)]) -> Option<Vec<String>> {
        match Rules::of(&request(method, headers), PAGE) {
            Some(Rules::Cors { preflight, .. }) => preflight.map(|asks| asks.headers),
            _ => panic!("these are read by the page"),
        }
    }

    fn answer(headers: &[(&'static str, &str)]) -> HeaderMap {
        let pairs = headers.iter();
        pairs
            .map(|(name, value)| (name.parse().unwrap(), value.parse().unwrap()))
            .collect()
    }

    #[test]
    fn only_what_a_script_reads_is_held_to_the_rules() {
        let shown =
            |dest: &str| Rules::of(&request(Method::GET, &[("sec-fetch-dest", dest)]), PAGE);
        assert!(matches!(shown("image"), Some(Rules::None)));
        assert!(matches!(shown("empty"), Some(Rules::Cors { .. })));
        assert!(shown("iframe").is_none(), "a page to read from outside");
        let plain = Rules::of(&request(Method::GET, &[("accept", "image/webp")]), PAGE);
        assert!(
            matches!(plain, Some(Rules::Cors { .. })),
            "{PAGE} can forge this"
        );
    }

    #[test]
    fn a_server_is_asked_first_where_a_browser_would() {
        let browser = [
            ("accept", "*/*"),
            ("cookie", "a=b"),
            ("sec-fetch-mode", "cors"),
            ("x-forwarded-for", "100.64.0.7"),
        ];
        assert_eq!(preflight(Method::GET, &browser), None);
        assert_eq!(
            preflight(
                Method::POST,
                &[("content-type", "text/plain;charset=UTF-8")]
            ),
            None
        );
        assert_eq!(preflight(Method::DELETE, &[]), Some(vec![]));
        assert_eq!(
            preflight(
                Method::POST,
                &[
                    ("x-trace", "1"),
                    ("content-type", "application/json"),
                    ("authorization", "b")
                ]
            ),
            Some(vec![
                "authorization".into(),
                "content-type".into(),
                "x-trace".into()
            ])
        );
    }

    #[test]
    fn a_server_opens_itself_or_stays_closed() {
        let asks = |method, headers: &[&str]| Preflight {
            method,
            headers: headers.iter().map(|name| (*name).to_owned()).collect(),
        };
        let token = ["authorization", "content-type"];
        let open = answer(&[
            ("access-control-allow-origin", PAGE),
            ("access-control-allow-methods", "GET, PUT"),
            (
                "access-control-allow-headers",
                "Content-Type, Authorization",
            ),
        ]);
        assert!(asks(Method::PUT, &token).allowed(&open, PAGE));
        assert!(!asks(Method::DELETE, &token).allowed(&open, PAGE));
        assert!(!asks(Method::PUT, &token).allowed(&open, "http://localhost:4000"));
        let wild = answer(&[
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", "*"),
            ("access-control-allow-headers", "*"),
        ]);
        assert!(asks(Method::DELETE, &token[1..]).allowed(&wild, PAGE));
        let by_wildcard = asks(Method::DELETE, &token).allowed(&wild, PAGE);
        assert!(!by_wildcard, "a token needs to be named");
        assert!(!is_open_to(&answer(&[]), PAGE));
    }
}
