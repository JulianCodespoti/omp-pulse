//! The preview listener against a real dev server on loopback: what gets in,
//! what comes back, and that it comes as it is made.

use super::*;
use crate::server::device_auth::DeviceRole;
use crate::server::saved_images::testkit::{Upstream, ok};
use axum::{
    Json,
    body::{Body, Bytes, to_bytes},
    extract::ws::{Message, WebSocketUpgrade},
    response::{Html, IntoResponse, Redirect},
    routing::{any, get, post},
};
use futures_util::StreamExt as _;
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

const APP: &str = "http://localhost:7682";

/// A daemon that listens for previews.
pub(super) struct Fixture {
    pub(super) preview: Arc<Preview>,
    root: std::path::PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn scratch() -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("pulse-preview-{:032x}", rand::random::<u128>()));
    std::fs::create_dir_all(&root).unwrap();
    root
}

async fn listening(root: &Path, origin: Option<&str>) -> Arc<Preview> {
    let mut cfg = crate::server::ws::tests::test_config();
    cfg.state_dir = root.to_path_buf();
    cfg.previews.origin = origin.map(str::to_owned);
    let devices = Arc::new(DeviceRegistry::open(root).unwrap());
    let preview = Preview::new(Arc::new(cfg), devices);
    preview.serve().await.unwrap();
    preview
}

impl Fixture {
    pub(super) async fn new() -> Self {
        Self::behind(None).await
    }

    /// With an address that somebody gave it.
    async fn behind(origin: Option<&str>) -> Self {
        let root = scratch();
        let preview = listening(&root, origin).await;
        Self { preview, root }
    }

    fn port(&self) -> u16 {
        self.preview.serving.get().unwrap().port
    }

    /// A browser that was let in.
    async fn open(&self, port: u16, path: &str) -> Browser {
        let opened = self.preview.open(None, APP, port, path).await;
        let (url, origin) = opened.unwrap();
        let mut browser = Browser {
            port: self.port(),
            origin: origin.clone(),
            cookies: Vec::new(),
        };
        let answer = browser.get(url.strip_prefix(&origin).unwrap(), &[]).await;
        assert_eq!(answer.status, 303);
        assert_eq!(answer.header("location"), Some(path));
        browser
    }
}

struct Browser {
    port: u16,
    origin: String,
    cookies: Vec<(String, String)>,
}

struct Answer {
    status: u16,
    headers: HeaderMap,
    body: Body,
}

impl Answer {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name)?.to_str().ok()
    }

    async fn text(self) -> String {
        let body = to_bytes(self.body, usize::MAX).await.unwrap();
        String::from_utf8(body.to_vec()).unwrap()
    }
}

const NAVIGATES: [(&str, &str); 3] = [
    ("sec-fetch-dest", "iframe"),
    ("sec-fetch-mode", "navigate"),
    ("sec-fetch-site", "same-site"),
];

impl Browser {
    async fn get(&mut self, path: &str, headers: &[(&str, &str)]) -> Answer {
        self.ask("GET", path, headers, Body::empty()).await
    }

    async fn ask(
        &mut self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Body,
    ) -> Answer {
        let cookies: Vec<String> = self
            .cookies
            .iter()
            .map(|(n, v)| format!("{n}={v}"))
            .collect();
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", self.origin.strip_prefix("http://").unwrap())
            .header("cookie", cookies.join("; "));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let answer = wire::send(self.port, false, request.body(body).unwrap())
            .await
            .unwrap();
        for set in answer.headers().get_all("set-cookie") {
            let pair = set.to_str().unwrap().split(';').next().unwrap();
            let (name, value) = pair.split_once('=').unwrap();
            self.cookies.retain(|(known, _)| known != name);
            self.cookies.push((name.into(), value.into()));
        }
        Answer {
            status: answer.status().as_u16(),
            headers: answer.headers().clone(),
            body: Body::new(answer.into_body()),
        }
    }
}

/// Serve `app` on loopback, as a dev server would.
pub(super) async fn dev_server(app: Router) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    crate::task::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

async fn say_headers(headers: HeaderMap) -> Json<Value> {
    let say = |(name, value): (&header::HeaderName, &HeaderValue)| {
        (name.to_string(), json!(value.to_str().unwrap()))
    };
    Json(headers.iter().map(say).collect())
}

#[tokio::test]
async fn nothing_is_shown_without_a_ticket() {
    let fixture = Fixture::new().await;
    let port = dev_server(Router::new().fallback(|| async { "secret" })).await;
    let origin = format!("http://localhost:{}", fixture.port());
    let mut stranger = Browser {
        port: fixture.port(),
        origin,
        cookies: vec![],
    };
    for path in [
        "/",
        "/__pulse__/open",
        "/__pulse__/open?ticket=a.b",
        "/__pulse__/port/3001/",
    ] {
        let answer = stranger.get(path, &[]).await;
        assert_eq!(answer.status, 403, "{path}");
        assert!(!answer.text().await.contains("secret"), "{path}");
    }
    let mut browser = fixture.open(port, "/").await;
    assert_eq!(browser.get("/", &[]).await.text().await, "secret");
}

#[tokio::test]
async fn an_unpaired_device_loses_its_previews_at_once() {
    let fixture = Fixture::new().await;
    let port = dev_server(Router::new().fallback(|| async { "page" })).await;
    let devices = &fixture.preview.devices;
    let code = devices.issue_pairing_code(DeviceRole::Control, Some("phone"));
    let paired = devices.redeem_pairing_code(&code.unwrap().code, None);
    let phone = paired.unwrap().device.id;
    let opened = fixture.preview.open(Some(phone.clone()), APP, port, "/");
    let (url, origin) = opened.await.unwrap();
    let mut browser = Browser {
        port: fixture.port(),
        origin: origin.clone(),
        cookies: vec![],
    };
    let ticket = url.strip_prefix(&origin).unwrap();
    assert_eq!(browser.get(ticket, &[]).await.status, 303);
    assert_eq!(browser.get("/", &[]).await.status, 200);
    assert!(devices.revoke(&phone).unwrap());
    assert_eq!(browser.get("/", &[]).await.status, 403);
    assert_eq!(browser.get(ticket, &[]).await.status, 403);
}

#[tokio::test]
async fn another_service_on_this_host_cannot_act_through_the_cookie() {
    let fixture = Fixture::new().await;
    let port = dev_server(Router::new().fallback(|| async { "page" })).await;
    let mut browser = fixture.open(port, "/").await;
    let ours = browser.origin.clone();
    let cases: [(&[(&str, &str)], u16); 6] = [
        (&[("origin", &ours), ("sec-fetch-site", "same-origin")], 200),
        (&[("origin", "http://localhost:8787")], 403),
        (&[("origin", "null")], 403),
        (
            &[
                ("sec-fetch-site", "same-site"),
                ("sec-fetch-mode", "no-cors"),
            ],
            403,
        ),
        (
            &[
                ("sec-fetch-site", "cross-site"),
                ("sec-fetch-mode", "navigate"),
            ],
            200,
        ),
        (&[("sec-fetch-site", "same-origin")], 200),
    ];
    for (headers, status) in cases {
        assert_eq!(
            browser.get("/", headers).await.status,
            status,
            "{headers:?}"
        );
    }
}

#[tokio::test]
async fn a_page_gets_the_helper_and_its_cookies_come_back() {
    let fixture = Fixture::new().await;
    let page = || async {
        let headers = [
            ("set-cookie", "sid=42; HttpOnly; Path=/"),
            ("x-frame-options", "DENY"),
            ("etag", "\"1\""),
        ];
        (
            headers,
            Html("<!doctype html><head><title>Shop</title></head>"),
        )
    };
    // What a dev server with files does when it is asked for a part of one.
    let part = |headers: HeaderMap| async move {
        let status = match headers.contains_key("range") {
            true => StatusCode::PARTIAL_CONTENT,
            false => StatusCode::OK,
        };
        (status, Html("<head></head>"))
    };
    let app = Router::new()
        .route("/", get(page))
        .route("/part", get(part))
        .route("/who", any(say_headers));
    let port = dev_server(app).await;
    let mut browser = fixture.open(port, "/").await;
    let part = [
        &NAVIGATES[..],
        &[("range", "bytes=0-5"), ("if-range", "\"1\"")],
    ]
    .concat();
    let whole = browser.get("/part", &part).await;
    assert_eq!(whole.status, 200, "the helper goes into whole pages");
    let answer = browser.get("/", &NAVIGATES).await;
    assert_eq!(answer.header("x-frame-options"), None);
    assert_eq!(
        answer.header("etag"),
        None,
        "the page is not as the server made it"
    );
    assert_eq!(
        answer.header("content-security-policy"),
        Some("frame-ancestors 'self' http://localhost:7682")
    );
    let who = browser
        .get("/who", &[("sec-fetch-site", "same-origin")])
        .await;
    let who: Value = serde_json::from_str(&who.text().await).unwrap();
    assert_eq!(who["cookie"], "sid=42");
    assert_eq!(who["host"], format!("localhost:{port}"));
}

#[tokio::test]
async fn what_a_dev_server_says_in_pieces_arrives_in_pieces() {
    let fixture = Fixture::new().await;
    let (say, said) = mpsc::unbounded_channel::<&'static str>();
    let said = Arc::new(tokio::sync::Mutex::new(Some(said)));
    let ticks = move || {
        let said = Arc::clone(&said);
        async move {
            let mut said = said.lock().await.take().unwrap();
            let pieces = futures_util::stream::poll_fn(move |cx| said.poll_recv(cx));
            let pieces =
                pieces.map(|piece| Ok::<_, std::io::Error>(Bytes::from_static(piece.as_bytes())));
            (
                [("content-type", "text/event-stream")],
                Body::from_stream(pieces),
            )
        }
    };
    let echo = |body: Body| async move { body };
    let app = Router::new()
        .route("/ticks", get(ticks))
        .route("/echo", post(echo));
    let port = dev_server(app).await;
    let mut browser = fixture.open(port, "/").await;
    say.send("data: 1\n\n").unwrap();
    let mut ticks = browser
        .get("/ticks", &[("accept-encoding", "gzip")])
        .await
        .body
        .into_data_stream();
    assert_eq!(ticks.next().await.unwrap().unwrap(), "data: 1\n\n");
    say.send("data: 2\n\n").unwrap();
    assert_eq!(ticks.next().await.unwrap().unwrap(), "data: 2\n\n");

    let megabytes = Body::from(vec![b'x'; 3 * 1024 * 1024]);
    let echoed = browser.ask("POST", "/echo", &[], megabytes).await;
    assert_eq!(echoed.text().await.len(), 3 * 1024 * 1024);
}

#[tokio::test]
async fn a_hot_reload_socket_works_with_its_own_protocol() {
    let fixture = Fixture::new().await;
    let hmr = |headers: HeaderMap, socket: WebSocketUpgrade| async move {
        let origin = headers["origin"].to_str().unwrap().to_owned();
        let answer = socket
            .protocols(["vite-hmr"])
            .on_upgrade(|mut socket| async move {
                socket.send(Message::text(origin)).await.unwrap();
                while let Some(Ok(message)) = socket.recv().await {
                    if socket.send(message).await.is_err() {
                        break;
                    }
                }
            });
        ([("set-cookie", "sid=42; Path=/")], answer)
    };
    let port = dev_server(Router::new().route("/", any(hmr))).await;
    let browser = fixture.open(port, "/").await;
    let (name, value) = &browser.cookies[0];
    let mut socket = TcpStream::connect(("127.0.0.1", fixture.port()))
        .await
        .unwrap();
    let origin = &browser.origin;
    let ask = format!(
        "GET /?token=a HTTP/1.1\r\nHost: {}\r\nOrigin: {origin}\r\nCookie: {name}={value}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n",
        origin.strip_prefix("http://").unwrap()
    );
    socket.write_all(ask.as_bytes()).await.unwrap();
    let mut seen = Vec::new();
    let expected = format!("http://localhost:{port}");
    // A frame of the server: fin and text, its length, its words.
    while !seen.ends_with(expected.as_bytes()) {
        let mut some = [0; 1024];
        let read = tokio::time::timeout(Duration::from_secs(5), socket.read(&mut some));
        let read = read.await.expect("the server speaks first").unwrap();
        assert!(read > 0, "{}", String::from_utf8_lossy(&seen));
        seen.extend_from_slice(&some[..read]);
    }
    let head = String::from_utf8_lossy(&seen).to_ascii_lowercase();
    let named = format!("set-cookie: pulse.{port}.sid=42;");
    assert!(head.contains(&named), "{head}");
    assert!(head.starts_with("http/1.1 101"), "{head}");
    assert!(head.contains("sec-websocket-protocol: vite-hmr"), "{head}");
    assert!(
        head.contains("sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo="),
        "{head}"
    );
    // "hi", masked with zeroes, and back.
    socket
        .write_all(&[0x81, 0x82, 0, 0, 0, 0, b'h', b'i'])
        .await
        .unwrap();
    let mut back = [0; 4];
    socket.read_exact(&mut back).await.unwrap();
    assert_eq!(back, [0x81, 2, b'h', b'i']);
}

#[tokio::test]
async fn a_dev_server_with_a_certificate_of_its_own_works() {
    let fixture = Fixture::new().await;
    let secure = Upstream::start();
    secure.route("/", ok(b"over TLS".to_vec()));
    let mut browser = fixture.open(secure.port, "/").await;
    assert_eq!(browser.get("/", &NAVIGATES).await.text().await, "over TLS");
    let asked = secure.requests().pop().unwrap();
    let host = asked.headers.iter().find(|(name, _)| name == "host");
    assert_eq!(host.unwrap().1, format!("localhost:{}", secure.port));
}

#[tokio::test]
async fn a_sign_in_server_takes_the_page_over_and_hands_it_back() {
    let fixture = Fixture::new().await;
    let shop = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let shop_port = shop.local_addr().unwrap().port();
    let back = move || async move { Redirect::to(&format!("http://localhost:{shop_port}/home")) };
    let sign_in = Router::new()
        .route("/login", get(|| async { "sign in" }))
        .route("/done", get(back));
    let sign_in = dev_server(sign_in).await;
    let away = move || async move { Redirect::to(&format!("http://localhost:{sign_in}/login")) };
    let pay =
        move || async move { Redirect::temporary(&format!("http://localhost:{sign_in}/pay")) };
    let app = Router::new()
        .route("/", get(away))
        .route("/order", post(pay))
        .route("/home", get(|| async { "welcome" }));
    crate::task::spawn(async move { axum::serve(shop, app).await.unwrap() });

    let mut browser = fixture.open(shop_port, "/").await;
    for (path, expected) in [("/", "sign in"), ("/done", "welcome")] {
        let moved = browser.get(path, &NAVIGATES).await;
        let ticket = moved
            .header("location")
            .unwrap()
            .strip_prefix(&browser.origin)
            .unwrap()
            .to_owned();
        let opened = browser.get(&ticket, &NAVIGATES).await;
        assert_eq!(
            opened.header("clear-site-data"),
            None,
            "it is still the same preview"
        );
        let path = opened.header("location").unwrap().to_owned();
        assert_eq!(browser.get(&path, &NAVIGATES).await.text().await, expected);
    }
    // A form that its server sends on, with what was filled in.
    let sent = browser
        .ask("POST", "/order", &NAVIGATES, Body::from("beans"))
        .await;
    assert_eq!(sent.status, 307);
    let ticket = sent.header("location").unwrap();
    let ticket = ticket.strip_prefix(&browser.origin).unwrap().to_owned();
    let opened = browser
        .ask("POST", &ticket, &NAVIGATES, Body::from("beans"))
        .await;
    assert_eq!(
        (opened.status, opened.header("location")),
        (307, Some("/pay"))
    );
}

#[tokio::test]
async fn another_dev_server_starts_with_an_empty_browser() {
    let fixture = Fixture::new().await;
    let one = dev_server(Router::new().fallback(|| async { "one" })).await;
    let two = dev_server(Router::new().fallback(|| async { "two" })).await;
    let preview = &fixture.preview;
    let mut browser = fixture.open(one, "/").await;
    for (port, clears) in [(one, false), (two, true), (two, false), (one, true)] {
        let (url, origin) = preview.open(None, APP, port, "/").await.unwrap();
        let opened = browser.get(url.strip_prefix(&origin).unwrap(), &[]).await;
        let cleared = opened.header("clear-site-data");
        assert_eq!(cleared, clears.then_some("\"storage\""), "{port}");
    }
}

/// Browsers take `Clear-Site-Data` only from an address that nobody can listen in on.
#[tokio::test]
async fn on_a_plain_address_at_home_a_page_empties_the_browser() {
    let fixture = Fixture::behind(Some("http://192.168.1.5:7683")).await;
    let port = dev_server(Router::new().fallback(|| async { "page" })).await;
    let mut browser = Browser {
        port: fixture.port(),
        origin: String::new(),
        cookies: Vec::new(),
    };
    for status in [200, 303] {
        let home = "http://192.168.1.5:7682";
        let opened = fixture
            .preview
            .open(None, home, port, "/a?b=</script>")
            .await;
        let (url, origin) = opened.unwrap();
        browser.origin.clone_from(&origin);
        let opened = browser.get(url.strip_prefix(&origin).unwrap(), &[]).await;
        assert_eq!(opened.status, status, "only when it is another dev server");
        assert_eq!(opened.header("clear-site-data"), None);
        let html = opened.text().await;
        let goes_on = html.contains(r#"location.replace("/a?b=\u003c/script>")"#);
        assert_eq!(goes_on, status == 200, "{html}");
    }
}

#[tokio::test]
async fn a_page_reads_an_api_beside_it_only_if_the_api_lets_it() {
    let fixture = Fixture::new().await;
    let page = dev_server(Router::new().fallback(|| async { "page" })).await;
    let allowed = format!("http://localhost:{page}");
    let orders =
        |headers: HeaderMap| async move { format!("for {}", headers["origin"].to_str().unwrap()) };
    let open = move |request: Request, next: middleware::Next| {
        let allowed = allowed.clone();
        async move {
            let mut response = if request.method() == "OPTIONS" {
                StatusCode::NO_CONTENT.into_response()
            } else {
                next.run(request).await
            };
            let headers = response.headers_mut();
            headers.insert("access-control-allow-origin", allowed.parse().unwrap());
            headers.insert(
                "access-control-allow-headers",
                "content-type".parse().unwrap(),
            );
            response
        }
    };
    let api = Router::new()
        .route("/orders", any(orders))
        .route(
            "/old/orders",
            any(|| async { (StatusCode::FOUND, [("location", "../orders?all=1")]) }),
        )
        .layer(middleware::from_fn(open))
        .route("/private", any(|| async { "private" }));
    let api = dev_server(api).await;
    let mut browser = fixture.open(page, "/").await;
    let ours = browser.origin.clone();
    let script: [(&str, &str); 3] = [
        ("sec-fetch-dest", "empty"),
        ("sec-fetch-site", "same-origin"),
        ("origin", &ours),
    ];
    let json = [&script[..], &[("content-type", "application/json")]].concat();
    let token = [&script[..], &[("authorization", "Bearer x")]].concat();

    let orders = format!("/__pulse__/port/{api}/orders?all=1");
    let private = format!("/__pulse__/port/{api}/private");
    let answer = browser.ask("POST", &orders, &json, Body::from("{}")).await;
    let named = format!("for http://localhost:{page}");
    assert_eq!(answer.text().await, named);
    // A browser leaves out of a plain read who asks, if it is for the same origin.
    let answer = browser.get(&orders, &script[..2]).await;
    assert_eq!(answer.text().await, named);
    let old = format!("/__pulse__/port/{api}/old/orders");
    let moved = browser.get(&old, &script).await;
    assert_eq!(moved.header("location"), Some(orders.as_str()));
    for (path, headers) in [(&private, &script[..]), (&orders, &token[..])] {
        let refused = browser.get(path, headers).await;
        assert_eq!(
            (refused.status, refused.header(beside::REFUSED)),
            (403, Some("cors"))
        );
        assert!(!refused.text().await.contains("private"));
    }
    let picture = [
        ("sec-fetch-dest", "image"),
        ("sec-fetch-site", "same-origin"),
    ];
    assert_eq!(
        browser.get(&private, &picture).await.status,
        200,
        "shown, not read"
    );
    assert_eq!(
        browser.get(&private, &NAVIGATES).await.status,
        404,
        "no page of its own here"
    );
}

#[tokio::test]
async fn pulse_itself_is_never_shown() {
    let fixture = Fixture::new().await;
    let port = dev_server(Router::new().fallback(|| async { "page" })).await;
    let mut browser = fixture.open(port, "/").await;
    for own in [fixture.preview.cfg.port, fixture.port(), 22] {
        assert!(!fixture.preview.may_show(own));
        let path = format!("/__pulse__/port/{own}/api/sessions");
        assert_eq!(browser.get(&path, &[]).await.status, 404, "{own}");
    }
}

#[tokio::test]
async fn a_dev_server_that_is_gone_says_so_where_the_page_was() {
    let fixture = Fixture::new().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(|| async { "page" });
    let server = crate::task::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut browser = fixture.open(port, "/").await;
    assert_eq!(browser.get("/", &NAVIGATES).await.status, 200);
    server.abort();
    let _ = server.await;
    let gone = browser.get("/", &NAVIGATES).await;
    assert_eq!(gone.status, 502);
    assert!(
        gone.text()
            .await
            .contains(&format!("\"port\":{port},\"pulse\":\"down\""))
    );
    assert_eq!(browser.get("/main.js", &[]).await.status, 502);
    let reopened = fixture.preview.open(None, APP, port, "/").await;
    assert_eq!(reopened.unwrap_err().code, "not_running");
}

#[tokio::test]
async fn scripts_shrink_on_their_way_to_a_phone_and_nowhere_else() {
    let fixture = Fixture::new().await;
    let script = || async {
        (
            [("content-type", "text/javascript")],
            "let a = 1;\n".repeat(20_000),
        )
    };
    let picture = || async { ([("content-type", "image/png")], vec![0_u8; 20_000]) };
    let mapped = || async {
        let map = "//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
        (
            [
                ("content-type", "text/javascript"),
                ("etag", "\"1\""),
                ("accept-ranges", "bytes"),
            ],
            format!("export let a = 1;\n{map}"),
        )
    };
    let app = Router::new()
        .route("/a.js", get(script))
        .route("/src/main.js", get(mapped))
        .route("/a.png", get(picture));
    let port = dev_server(app).await;
    let mut browser = fixture.open(port, "/").await;
    let far = [
        ("accept-encoding", "gzip"),
        ("x-forwarded-for", "100.64.0.7"),
    ];
    let answer = browser.get("/a.js", &far).await;
    assert_eq!(answer.header("content-encoding"), Some("gzip"));
    assert!(to_bytes(answer.body, usize::MAX).await.unwrap().len() < 20_000);
    assert_eq!(
        browser.get("/a.png", &far).await.header("content-encoding"),
        None
    );
    let here = browser.get("/a.js", &[("accept-encoding", "gzip")]).await;
    assert_eq!(here.header("content-encoding"), None);
    // Most of a module is its source map, which only a comment has a use for.
    let module = browser.get("/src/main.js", &far).await;
    assert_eq!(module.header("etag"), Some("W/\"1\""));
    assert_eq!(module.header("accept-ranges"), None);
    let by: Vec<_> = module.headers.get_all("vary").iter().collect();
    assert!(by.iter().any(|by| *by == "x-pulse-whole"), "{by:?}");
    assert_eq!(module.text().await, "export let a = 1;\n");
    let whole = browser.get("/src/main.js", &[("x-pulse-whole", "1")]).await;
    assert_eq!(whole.header("etag"), Some("\"1\""));
    assert!(whole.text().await.contains("sourceMappingURL=data:"));
}

#[tokio::test]
async fn the_next_daemon_has_the_same_port_and_knows_the_same_browsers() {
    let root = scratch();
    let port_of = |preview: &Preview| preview.serving.get().unwrap().port;
    let first = std::thread::scope(|scope| {
        // In a runtime of its own: its listener ends with it.
        let first = scope.spawn(|| {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async { port_of(&*listening(&root, None).await) })
        });
        first.join().unwrap()
    });
    let before = kept(&root.join(KEPT));
    assert_eq!(port_of(&*listening(&root, None).await), first);
    assert_eq!(last_port(&root), Some(first));
    assert_eq!(before, kept(&root.join(KEPT)));
    let _ = std::fs::remove_dir_all(&root);
}
