//! Carries a request of a preview to a dev server on this computer and brings
//! the answer back as it comes: uploads, event streams and sockets included.
//!
//! To the dev server this is a browser on the same computer, at
//! `http://localhost:5173`. Its host and origin checks expect exactly that, and
//! what it says about itself (redirects, cookies, a policy on who may frame it)
//! is put in terms of the preview's origin on the way back.

use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::{Body, Bytes, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header},
    response::Response,
};
use hyper_util::rt::TokioIo;
use serde_json::json;

use super::{
    Preview, RESERVED, beside, cookies, modules::join, page, pass::Pass, pass::Passes, wire,
};
use crate::server::{assets, http::host_name};

/// How soon a socket notices that its device was unpaired.
const LOOK_AGAIN: Duration = Duration::from_secs(15);
/// Asks for a script with its source map, which a comment finds its line with.
const WHOLE: &str = "x-pulse-whole";
/// How long the header may be that names a page's modules. A proxy of somebody's own
/// may have no more room than this for all headers, and would refuse the page.
const LONGEST_HINT: usize = 24 * 1024;
const LONGEST_HINT_ELSEWHERE: usize = 2500;
/// The longest script that is held for a moment, to send less of it.
const MAX_SCRIPT: usize = 8 * 1024 * 1024;
/// How long one waits for its turn to be held. It goes as it is after that: a dev server
/// that stops halfway through a few must not stop all others.
const TURN_WITHIN: Duration = Duration::from_secs(2);

/// The server that a request goes to.
pub struct To {
    pub port: u16,
    pub tls: bool,
    /// Not the page's own server but another one that it talks to, reached under
    /// `/__pulse__/port/{port}/`.
    pub beside: bool,
    /// Path and query, as the phone wrote them.
    pub path: String,
}

/// What a browser on this computer calls a server here.
pub fn origin(port: u16, tls: bool) -> String {
    let scheme = if tls { "https" } else { "http" };
    format!("{scheme}://localhost:{port}")
}

/// `page` is the origin of the page that asks, in the dev server's terms.
pub async fn forward(
    preview: &Arc<Preview>,
    passes: &Passes,
    pass: Pass,
    page: &str,
    to: To,
    mut request: Request,
) -> Response {
    let navigates = is_navigation(request.headers());
    let socket = is_socket(request.headers());
    let lean = request.method() == Method::GET && !request.headers().contains_key(WHOLE);
    let phone = socket.then(|| hyper::upgrade::on(&mut request));
    let Ok(uri) = to.path.parse::<Uri>() else {
        return refusal(StatusCode::BAD_REQUEST, "not an address");
    };
    *request.uri_mut() = uri;
    *request.version_mut() = axum::http::Version::HTTP_11;
    let rules = match to.beside && !socket {
        true => match beside::Rules::of(&request, page) {
            Some(rules) => rules,
            None => return refusal(StatusCode::NOT_FOUND, "a page of its own"),
        },
        false => beside::Rules::None,
    };
    ask(request.headers_mut(), &pass, page, &to, navigates);
    if matches!(rules, beside::Rules::Cors { .. })
        && let Ok(origin) = HeaderValue::from_str(page)
    {
        // At the desk a browser says who asks. Here it is one origin to it, so for a plain
        // read it does not, and a server that answers by name would not know the page.
        request.headers_mut().insert(header::ORIGIN, origin);
    }
    if socket {
        let headers = request.headers_mut();
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    }
    if !rules.allow_asking(&to).await {
        return beside::refused(page, to.port);
    }

    let mut answer = match wire::send(to.port, to.tls, request).await {
        Ok(answer) => answer,
        Err(error) => {
            tracing::debug!(port = to.port, %error, "a dev server did not answer");
            preview.servers.forget(to.port);
            return unreachable(&pass, to.port, navigates);
        }
    };
    if answer.status().as_u16() >= 400 && preview.servers.modules(to.port).has(&to.path) {
        // It was there when the page was followed: its imports have changed since.
        preview.servers.forget(to.port);
    }
    if !rules.allow_reading(answer.headers()) {
        return beside::refused(page, to.port);
    }
    if answer.status() == StatusCode::SWITCHING_PROTOCOLS
        && let Some(phone) = phone
    {
        let server = hyper::upgrade::on(&mut answer);
        keep_cookies(answer.headers_mut(), &pass, to.beside);
        let (preview, device) = (Arc::clone(preview), pass.device);
        crate::task::spawn(async move {
            let Ok((phone, server)) = tokio::try_join!(phone, server) else {
                return;
            };
            let (mut phone, mut server) = (TokioIo::new(phone), TokioIo::new(server));
            tokio::select! {
                // Either end closing it is how a socket ends.
                _ = tokio::io::copy_bidirectional(&mut phone, &mut server) => {}
                () = unpaired(&preview, device) => {}
            }
        });
        return answer.map(|_| Body::empty());
    }

    let (parts, body) = answer.into_parts();
    // A new one: the dev server may have answered in HTTP/1.0 (Python's does),
    // which is about that connection and not about the phone's.
    let mut response = Response::new(Body::new(body));
    *response.status_mut() = parts.status;
    *response.headers_mut() = parts.headers;
    bring_back(response.headers_mut(), passes, &pass, &to, navigates);
    if navigates && is_html(response.headers()) {
        response = as_preview(preview, response, passes, &pass, page).await;
    } else if lean && is_whole_script(&response) {
        response = without_source_map(preview, response).await;
    }
    response
}

/// Resolves once the device that opened a socket has been unpaired.
async fn unpaired(preview: &Preview, device: Option<String>) {
    let Some(device) = device else {
        return std::future::pending().await;
    };
    while !preview.devices.is_revoked(&device) {
        tokio::time::sleep(LOOK_AGAIN).await;
    }
}

fn text(headers: &HeaderMap, name: impl header::AsHeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

/// Whether the answer is shown as a page. Browsers say so, but only to an HTTPS
/// address or loopback: on a plain one the page is known by what it accepts.
pub fn is_navigation(headers: &HeaderMap) -> bool {
    match text(headers, "sec-fetch-dest") {
        Some(shown_as) => matches!(shown_as, "document" | "iframe" | "frame"),
        None => text(headers, header::ACCEPT).is_some_and(|a| a.starts_with("text/html")),
    }
}

fn is_socket(headers: &HeaderMap) -> bool {
    text(headers, header::UPGRADE).is_some_and(|to| to.eq_ignore_ascii_case("websocket"))
}

fn is_html(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::CONTENT_ENCODING)
        && text(headers, header::CONTENT_TYPE).is_some_and(|kind| {
            kind.trim_start()
                .to_ascii_lowercase()
                .starts_with("text/html")
        })
}

fn is_whole_script(response: &Response) -> bool {
    let headers = response.headers();
    let length = text(headers, header::CONTENT_LENGTH).and_then(|length| length.parse().ok());
    response.status() == StatusCode::OK
        && !headers.contains_key(header::CONTENT_ENCODING)
        && length.is_some_and(|length: usize| length <= MAX_SCRIPT)
        && text(headers, header::CONTENT_TYPE).is_some_and(|kind| kind.contains("javascript"))
}

/// A script without the source map that Vite writes into it: two thirds of what a page
/// loads, for a debugger that no phone has open.
async fn without_source_map(preview: &Preview, response: Response) -> Response {
    let Ok(Ok(_turn)) = tokio::time::timeout(TURN_WITHIN, preview.held.acquire()).await else {
        return response;
    };
    let (mut parts, body) = response.into_parts();
    let Ok(script) = to_bytes(body, MAX_SCRIPT).await else {
        return refusal(StatusCode::BAD_GATEWAY, "the dev server broke off");
    };
    let headers = &mut parts.headers;
    headers.append(header::VARY, HeaderValue::from_static(WHOLE));
    let Some(end) = map_at(&script) else {
        return Response::from_parts(parts, Body::from(script));
    };
    // A copy: a slice would hold on to the map for as long as the phone is reading.
    let script = Bytes::copy_from_slice(&script[..end]);
    headers.insert(header::CONTENT_LENGTH, script.len().into());
    headers.remove(header::ACCEPT_RANGES);
    // A strong tag would promise the very bytes that the dev server has.
    let tag = text(headers, header::ETAG).filter(|tag| tag.starts_with('"'));
    if let Some(weak) = tag.and_then(|tag| HeaderValue::try_from(format!("W/{tag}")).ok()) {
        headers.insert(header::ETAG, weak);
    }
    Response::from_parts(parts, Body::from(script))
}

/// Where the map begins that is the last line of a script.
fn map_at(script: &[u8]) -> Option<usize> {
    const MAP: &[u8] = b"//# sourceMappingURL=data:";
    let script = script.trim_ascii_end();
    let line = script.iter().rposition(|byte| *byte == b'\n')? + 1;
    script[line..].starts_with(MAP).then_some(line)
}

/// Headers about one connection, which end where it does.
fn drop_hop_by_hop(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|line| line.to_str().ok())
        .flat_map(|line| line.split(','))
        .filter_map(|name| name.trim().parse().ok())
        .collect();
    for name in named {
        headers.remove(name);
    }
    for name in [
        header::CONNECTION,
        header::PROXY_AUTHENTICATE,
        header::PROXY_AUTHORIZATION,
        header::TE,
        header::TRAILER,
        header::TRANSFER_ENCODING,
        header::UPGRADE,
        HeaderName::from_static("keep-alive"),
        HeaderName::from_static("proxy-connection"),
    ] {
        headers.remove(name);
    }
}

/// Whether the way here added it. Tailscale's say who the person is.
pub fn is_added(name: &str) -> bool {
    name == "forwarded"
        || name == "x-real-ip"
        || name.starts_with("x-forwarded-")
        || name.starts_with("tailscale-")
        || name == WHOLE
}

/// Put a request of the phone in the dev server's terms.
fn ask(headers: &mut HeaderMap, pass: &Pass, page: &str, to: &To, navigates: bool) {
    drop_hop_by_hop(headers);
    let added: Vec<HeaderName> = headers
        .keys()
        .filter(|name| is_added(name.as_str()))
        .cloned()
        .collect();
    for name in added {
        headers.remove(name);
    }
    cookies::hand_over(headers, pass.asked);
    let set = |headers: &mut HeaderMap, name: HeaderName, value: &str| {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    };
    set(headers, header::HOST, &format!("localhost:{}", to.port));
    if headers.contains_key(header::ORIGIN) {
        set(headers, header::ORIGIN, page);
    }
    // Pulse's own address is none of the dev server's business.
    let referer = text(headers, header::REFERER)
        .and_then(|from| from.strip_prefix(pass.origin.as_str()))
        .map(|path| format!("{page}{path}"));
    headers.remove(header::REFERER);
    if let Some(referer) = referer {
        set(headers, header::REFERER, &referer);
    }
    if navigates {
        // A page in a frame of another origin is what some servers refuse, and
        // what is put into it must arrive as text. A page the browser has kept
        // would hold the helper of an earlier Pulse.
        for (name, value) in [
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "none"),
            ("accept-encoding", "identity"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        for name in [
            header::IF_NONE_MATCH,
            header::IF_MODIFIED_SINCE,
            // Nor can the helper go into a part of a page.
            header::RANGE,
            header::IF_RANGE,
        ] {
            headers.remove(name);
        }
    } else if to.beside && headers.contains_key("sec-fetch-site") {
        headers.insert("sec-fetch-site", HeaderValue::from_static("same-site"));
    }
}

/// Put the cookies that a dev server sets under the names that the phone keeps them by.
fn keep_cookies(headers: &mut HeaderMap, pass: &Pass, beside: bool) {
    let set: Vec<HeaderValue> = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|line| cookies::take_over(line.to_str().ok()?, pass, beside))
        .collect();
    headers.remove(header::SET_COOKIE);
    for cookie in set {
        headers.append(header::SET_COOKIE, cookie);
    }
}

/// Put an answer of the dev server in the preview's terms.
fn bring_back(headers: &mut HeaderMap, passes: &Passes, pass: &Pass, to: &To, navigates: bool) {
    drop_hop_by_hop(headers);
    for name in [
        // Written for a page that is not in a frame and has no helper in it.
        header::CONTENT_SECURITY_POLICY,
        header::CONTENT_SECURITY_POLICY_REPORT_ONLY,
        header::X_FRAME_OPTIONS,
        // These are about the host, and so about Pulse and all else on it.
        header::STRICT_TRANSPORT_SECURITY,
        header::ALT_SVC,
        HeaderName::from_static("clear-site-data"),
    ] {
        headers.remove(name);
    }
    keep_cookies(headers, pass, to.beside);
    if let Some(elsewhere) =
        text(headers, header::LOCATION).and_then(|to_| moved(to_, passes, pass, to, navigates))
        && let Ok(elsewhere) = HeaderValue::try_from(elsewhere)
    {
        headers.insert(header::LOCATION, elsewhere);
    }
    // Every dev server answers on the one origin of previews, so what a browser
    // keeps of one must not be shown for another. The cookie tells them apart.
    headers.append(header::VARY, HeaderValue::from_static("cookie"));
    if !headers.contains_key(header::CACHE_CONTROL) {
        // Left alone, a browser guesses how long a file stays good from its
        // age, and shows yesterday's stylesheet after today's change.
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
}

/// Where a redirect to this computer leads on the phone, if it is one.
fn moved(location: &str, passes: &Passes, pass: &Pass, to: &To, navigates: bool) -> Option<String> {
    let under = |port: u16, path: &str| format!("{RESERVED}port/{port}{path}");
    let Some((port, path)) = on_this_computer(location) else {
        // The browser reads it from the address that it has of that page, which is right for
        // the page's own server. Another one's is under a path that the server knows nothing of.
        let first = location.split(['/', '?', '#']).next().unwrap_or_default();
        let leads_away = location.starts_with("//") || first.contains(':');
        return (to.beside && !leads_away).then(|| under(to.port, &join(&to.path, location)));
    };
    if port == pass.port {
        return Some(path);
    }
    if navigates {
        return Some(passes.ticket(&pass.moved_to(port), &path));
    }
    Some(under(port, &path))
}

/// The port and path of an absolute address of this computer.
fn on_this_computer(address: &str) -> Option<(u16, String)> {
    let (default, rest) = match address.split_once("//")? {
        ("http:", rest) => (80, rest),
        ("https:", rest) => (443, rest),
        _ => return None,
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    let host = host_name(authority);
    let here = matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0");
    let port = match authority[host.len()..].strip_prefix(':') {
        Some(port) => port.parse().ok()?,
        None => default,
    };
    let root = if path.starts_with('/') { "" } else { "/" };
    here.then(|| (port, format!("{root}{path}")))
}

/// A page of the dev server, as Pulse shows it: with the helper in it, and for
/// nobody else to put in a frame.
async fn as_preview(
    preview: &Preview,
    response: Response,
    passes: &Passes,
    pass: &Pass,
    page: &str,
) -> Response {
    let (mut parts, body) = response.into_parts();
    let (start, body) = page::start(body).await;
    let longest = match preview.cfg.previews.origin {
        Some(_) => LONGEST_HINT_ELSEWHERE,
        None => LONGEST_HINT,
    };
    let modules = preview.servers.modules(pass.port);
    if let Some(hint) = modules.hint(&String::from_utf8_lossy(&start), longest) {
        parts.headers.append(header::LINK, hint);
    }
    let headers = &mut parts.headers;
    for name in [
        header::CONTENT_LENGTH,
        header::ETAG,
        header::LAST_MODIFIED,
        header::ACCEPT_RANGES,
    ] {
        headers.remove(name);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(policy) = HeaderValue::try_from(format!("frame-ancestors 'self' {}", pass.app)) {
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    }
    if Passes::is_ageing(pass)
        && let Some(cookie) = passes.cookie(pass)
    {
        headers.append(header::SET_COOKIE, cookie);
    }
    let agent = format!("{RESERVED}agent.js?v={}", assets::client_id());
    let about = json!({ "app": pass.app, "agent": agent, "page": page, "asked": pass.asked });
    let body = match helper(&about).await {
        Some(helper) => page::with_helper(body, helper),
        None => body,
    };
    Response::from_parts(parts, body)
}

/// The script that goes into a page, with what it has to know.
pub async fn helper(about: &serde_json::Value) -> Option<Bytes> {
    let script = assets::find("/app/preview/boot.js", "")?.bytes().await?;
    let about = about.to_string().replace('<', "\\u003c");
    let mut tag = format!("<script>self.__pulse__={about};").into_bytes();
    tag.extend_from_slice(&script);
    tag.extend_from_slice(b"</script>");
    Some(tag.into())
}

pub fn refusal(status: StatusCode, why: &str) -> Response {
    let mut response = Response::new(Body::from(why.to_owned()));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// A page of Pulse's own in the preview's place. In a frame it only tells Pulse,
/// which has better words and a way on; by itself it says `words`.
pub fn notice(status: StatusCode, app: &str, tell: &serde_json::Value, words: &str) -> Response {
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=width=device-width>\
         <title>Pulse</title><style>:root{{color-scheme:light dark}}body{{display:grid;place-items:center;\
         min-height:90vh;margin:0 2rem;font:1rem/1.5 system-ui;text-align:center}}</style><p hidden>{words}</p>\
         <script>parent===self?document.querySelector(\"p\").hidden=false:parent.postMessage({tell},{app})</script>",
        tell = tell.to_string().replace('<', "\\u003c"),
        app = json!(app).to_string().replace('<', "\\u003c"),
    );
    let mut response = refusal(status, &html);
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
}

fn unreachable(pass: &Pass, port: u16, navigates: bool) -> Response {
    let words = format!("Nothing answers on port {port} of your computer.");
    if !navigates {
        return refusal(StatusCode::BAD_GATEWAY, &words);
    }
    let tell = json!({ "pulse": "down", "port": port });
    notice(StatusCode::BAD_GATEWAY, &pass.app, &tell, &words)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_map_that_ends_a_script_is_left_out() {
        let map = "//# sourceMappingURL=data:application/json;base64,eyJ9";
        let script = format!("export let a = 1;\n{map}\n");
        assert_eq!(map_at(script.as_bytes()), Some(18));
        // One that a library writes into code of its own.
        assert_eq!(map_at(format!("let b = `\n{map}\n`;").as_bytes()), None);
        assert_eq!(map_at(b"let c;\n//# sourceMappingURL=c.js.map"), None);
        assert_eq!(map_at(b""), None);
    }

    fn parts() -> (Passes, Pass) {
        let origin = "https://desk.ts.net:8443".to_owned();
        (
            Passes::new(&[1; 32], None),
            Pass::new(None, "https://desk.ts.net".into(), origin, 5173),
        )
    }

    fn to(port: u16, beside: bool) -> To {
        To {
            port,
            tls: false,
            beside,
            path: "/".into(),
        }
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(*name, value.parse().unwrap());
        }
        headers
    }

    #[test]
    fn a_dev_server_is_asked_as_by_a_browser_beside_it() {
        let (_, pass) = parts();
        let mut sent = headers(&[
            ("host", "desk.ts.net:8443"),
            ("origin", "https://desk.ts.net:8443"),
            ("referer", "https://desk.ts.net:8443/cart?a=1"),
            ("connection", "keep-alive, x-hop"),
            ("x-hop", "1"),
            ("x-forwarded-for", "100.64.0.7"),
            ("tailscale-user-login", "someone@example.com"),
            ("authorization", "Bearer of-the-app"),
            ("accept-encoding", "gzip"),
        ]);
        ask(
            &mut sent,
            &pass,
            "http://localhost:5173",
            &to(5173, false),
            false,
        );
        let expected = headers(&[
            ("host", "localhost:5173"),
            ("origin", "http://localhost:5173"),
            ("referer", "http://localhost:5173/cart?a=1"),
            ("authorization", "Bearer of-the-app"),
            ("accept-encoding", "gzip"),
        ]);
        assert_eq!(sent, expected);
    }

    #[test]
    fn a_page_is_asked_for_whole_and_without_pulses_address() {
        let (_, pass) = parts();
        let mut sent = headers(&[
            ("referer", "https://desk.ts.net/"),
            ("sec-fetch-dest", "iframe"),
            ("sec-fetch-site", "same-site"),
            ("accept-encoding", "gzip, br"),
            ("if-none-match", "W/\"1\""),
        ]);
        assert!(is_navigation(&sent));
        ask(
            &mut sent,
            &pass,
            "http://localhost:5173",
            &to(5173, false),
            true,
        );
        let expected = headers(&[
            ("host", "localhost:5173"),
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "none"),
            ("accept-encoding", "identity"),
        ]);
        assert_eq!(sent, expected);
    }

    #[test]
    fn a_page_on_a_plain_address_is_known_by_what_it_accepts() {
        assert!(is_navigation(&headers(&[(
            "accept",
            "text/html,*/*;q=0.8"
        )])));
        assert!(!is_navigation(&headers(&[("accept", "*/*")])));
        let script = [("accept", "text/html"), ("sec-fetch-dest", "empty")];
        assert!(!is_navigation(&headers(&script)));
    }

    #[test]
    fn what_a_dev_server_says_about_its_host_stays_there() {
        let (passes, pass) = parts();
        let mut answer = headers(&[
            ("content-security-policy", "frame-ancestors 'none'"),
            ("x-frame-options", "DENY"),
            ("strict-transport-security", "max-age=1"),
            ("clear-site-data", "\"cookies\""),
            ("set-cookie", "sid=1; Path=/"),
            ("set-cookie", "theme=dark"),
            ("transfer-encoding", "chunked"),
            ("etag", "W/\"2\""),
        ]);
        bring_back(&mut answer, &passes, &pass, &to(5173, false), false);
        let expected = headers(&[
            ("etag", "W/\"2\""),
            ("set-cookie", "pulse.5173.sid=1; Path=/; Secure"),
            ("set-cookie", "pulse.5173.theme=dark; Secure"),
            ("vary", "cookie"),
            ("cache-control", "no-cache"),
        ]);
        assert_eq!(answer, expected);
    }

    #[test]
    fn a_redirect_stays_in_the_preview() {
        let (passes, pass) = parts();
        let page = |location: &str| moved(location, &passes, &pass, &to(5173, false), true);
        assert_eq!(
            page("http://localhost:5173/a?b#c").as_deref(),
            Some("/a?b#c")
        );
        assert_eq!(page("http://127.0.0.1:5173").as_deref(), Some("/"));
        assert_eq!(page("http://[::1]:5173?x").as_deref(), Some("/?x"));
        for elsewhere in [
            "/login",
            "next",
            "//cdn.example/x",
            "https://example.com/localhost",
        ] {
            assert_eq!(page(elsewhere), None, "{elsewhere}");
        }
        // A sign-in server of its own takes the page over, and hands it back.
        let sign_in = page("http://localhost:4000/login?next=/").unwrap();
        let (_, ticket) = sign_in.split_once("ticket=").unwrap();
        let (moved_to, path) = passes.admit(ticket).unwrap();
        assert_eq!((moved_to.asked, moved_to.port), (5173, 4000));
        assert_eq!(path, "/login?next=/");
    }

    #[test]
    fn a_redirect_of_a_server_beside_the_page_stays_beside_it() {
        let (passes, pass) = parts();
        let api = |location: &str| moved(location, &passes, &pass, &to(3001, true), false);
        assert_eq!(
            api("/v2/orders").as_deref(),
            Some("/__pulse__/port/3001/v2/orders")
        );
        assert_eq!(
            api("http://localhost:3001/v2").as_deref(),
            Some("/__pulse__/port/3001/v2")
        );
        assert_eq!(api("http://localhost:5173/home").as_deref(), Some("/home"));
        for (location, leads) in [
            ("orders?all=1", Some("/__pulse__/port/3001/orders?all=1")),
            ("//cdn.example/orders", None),
            ("https://shop.example/orders", None),
        ] {
            assert_eq!(api(location).as_deref(), leads, "{location}");
        }
    }
}
