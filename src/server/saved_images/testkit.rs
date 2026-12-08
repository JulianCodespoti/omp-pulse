//! A hermetic HTTPS upstream for tests: a real TLS server on 127.0.0.1 whose
//! certificate chains to a private test CA. Production code has no way to
//! trust that CA; tests hand it to [`SavedImages::with_tls`] only.
//!
//! `testdata/ca.pem` is a throwaway CA whose private key was deleted after it
//! signed `testdata/leaf.pem` (127.0.0.1 / localhost, 100 years). The leaf key
//! is test-only and protects nothing.

use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

const CA_PEM: &[u8] = include_bytes!("testdata/ca.pem");
const LEAF_PEM: &[u8] = include_bytes!("testdata/leaf.pem");
const LEAF_KEY_PEM: &[u8] = include_bytes!("testdata/leaf-key.pem");

/// A 1x1 PNG.
pub(crate) fn png() -> Vec<u8> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
        .unwrap()
}

/// A different, equally small PNG (one pixel of another colour).
pub(crate) fn other_png() -> Vec<u8> {
    let mut bytes = png();
    let last = bytes.len() - 20;
    bytes[last] ^= 0xFF;
    bytes
}

pub(crate) fn tls_trusting_test_ca() -> ureq::tls::TlsConfig {
    let ca = ureq::tls::Certificate::from_pem(CA_PEM).unwrap();
    ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::new_with_certs(&[ca]))
        .build()
}

#[derive(Clone)]
pub(crate) enum Route {
    /// 200 (or `status`) with `body`; `length: false` omits Content-Length so
    /// the body is delimited by closing the connection.
    Body {
        status: u16,
        body: Vec<u8>,
        length: bool,
    },
    Redirect(String),
    /// Accept the request, then answer only after `open_gate` (or never).
    Gated(Vec<u8>),
}

pub(crate) fn ok(body: Vec<u8>) -> Route {
    Route::Body {
        status: 200,
        body,
        length: true,
    }
}

pub(crate) struct Recorded {
    pub path: String,
    /// Lower-cased header names.
    pub headers: Vec<(String, String)>,
}

#[derive(Default)]
struct Shared {
    routes: Mutex<HashMap<String, Route>>,
    requests: Mutex<Vec<Recorded>>,
    gate: AtomicBool,
    stop: AtomicBool,
}

pub(crate) struct Upstream {
    pub port: u16,
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Upstream {
    pub(crate) fn start() -> Self {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let chain = vec![CertificateDer::from_pem_slice(LEAF_PEM).unwrap()];
        let key = PrivateKeyDer::from_pem_slice(LEAF_KEY_PEM).unwrap();
        let tls = Arc::new(
            rustls::ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(chain, key)
                .unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = Arc::new(Shared::default());
        let accept = Arc::clone(&shared);
        let thread = std::thread::spawn(move || {
            for stream in listener.incoming() {
                if accept.stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let (tls, shared) = (Arc::clone(&tls), Arc::clone(&accept));
                std::thread::spawn(move || serve(stream, tls, &shared));
            }
        });
        Self {
            port,
            shared,
            thread: Some(thread),
        }
    }

    /// `https://127.0.0.1:<port>`, the exact origin an operator would list.
    pub(crate) fn origin(&self) -> String {
        format!("https://127.0.0.1:{}", self.port)
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin())
    }

    pub(crate) fn route(&self, path: &str, route: Route) {
        self.shared
            .routes
            .lock()
            .unwrap()
            .insert(path.to_string(), route);
    }

    pub(crate) fn open_gate(&self) {
        self.shared.gate.store(true, Ordering::SeqCst);
    }

    pub(crate) fn requests(&self) -> Vec<Recorded> {
        self.shared
            .requests
            .lock()
            .unwrap()
            .iter()
            .map(|r| Recorded {
                path: r.path.clone(),
                headers: r.headers.clone(),
            })
            .collect()
    }

    pub(crate) fn request_count(&self) -> usize {
        self.shared.requests.lock().unwrap().len()
    }

    /// Stop listening and drop every connection: the upstream is gone.
    pub(crate) fn stop(mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        self.shared.gate.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn serve(tcp: TcpStream, config: Arc<rustls::ServerConfig>, shared: &Shared) {
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(conn) = rustls::ServerConnection::new(config) else {
        return;
    };
    let mut stream = rustls::StreamOwned::new(conn, tcp);
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&head).into_owned();
    let mut lines = text.split("\r\n");
    let path = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .unwrap_or("")
        .to_string();
    let headers = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    shared.requests.lock().unwrap().push(Recorded {
        path: path.clone(),
        headers,
    });
    let route = shared
        .routes
        .lock()
        .unwrap()
        .get(path.split('?').next().unwrap_or(""))
        .cloned();
    let (status, extra, body, length) = match route {
        None => (404, String::new(), Vec::new(), true),
        Some(Route::Body {
            status,
            body,
            length,
        }) => (status, String::new(), body, length),
        Some(Route::Redirect(to)) => (302, format!("Location: {to}\r\n"), Vec::new(), true),
        Some(Route::Gated(body)) => {
            let started = Instant::now();
            while !shared.gate.load(Ordering::SeqCst) && started.elapsed() < Duration::from_secs(20)
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            if shared.stop.load(Ordering::SeqCst) {
                return;
            }
            (200, String::new(), body, true)
        }
    };
    let mut response = format!("HTTP/1.1 {status} X\r\n{extra}Connection: close\r\n");
    if length {
        response.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    response.push_str("\r\n");
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.write_all(&body);
    stream.conn.send_close_notify();
    let _ = stream.flush();
}
