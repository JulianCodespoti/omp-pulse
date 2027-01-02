//! What lets a browser see a live preview: a signed ticket in the address that
//! opens it, which the preview's listener trades for a signed cookie.
//!
//! A page cannot send a bearer token for its own pictures, scripts and sockets,
//! so the preview's origin needs a cookie. It names the paired device, and is
//! good for previews only: the pairing token never leaves Pulse's own origin.
//! Nothing is kept per preview, so neither survives less than the other: a
//! daemon that was updated or restarted still knows every pass it signed.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, HeaderValue, header};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use hmac::{Hmac, KeyInit as _, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::cli::is_loopback;
use crate::server::http::host_name;

/// From the tap to the page's first request.
const TICKET_LASTS: Duration = Duration::from_secs(60);
/// A cookie that is used is renewed when half of this is over.
const COOKIE_LASTS: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pass {
    /// The paired device; none for the owner of this computer. A device that is
    /// unpaired loses its previews at once, whatever the cookie says.
    pub device: Option<String>,
    /// Pulse's own origin, which the page's helper may talk to.
    pub app: String,
    /// The origin that the preview is shown on.
    pub origin: String,
    /// The dev server that was asked for. Everything that its pages keep in the
    /// browser is kept apart under this number.
    pub asked: u16,
    /// The one that answers: another one once `asked` has redirected to it, as
    /// a sign-in server beside an app does.
    pub port: u16,
    /// When it ends, in seconds since 1970.
    until: u64,
    /// Where a ticket leads. A cookie has none, so neither passes for the other.
    path: Option<String>,
}

impl Pass {
    pub fn is_secure(&self) -> bool {
        self.origin.starts_with("https://")
    }

    /// Whether a browser gives the preview what it only gives to an address that nobody
    /// can listen in on.
    pub fn is_trustworthy(&self) -> bool {
        self.is_secure() || is_loopback(host(&self.origin))
    }

    /// Whether the preview has a host of its own. To a browser it is then a page
    /// of another site inside Pulse's, and only keeps cookies that say so.
    pub fn is_elsewhere(&self) -> bool {
        host(&self.app) != host(&self.origin)
    }

    /// The same preview, answered by another dev server.
    pub fn moved_to(&self, port: u16) -> Self {
        Self {
            port,
            ..self.clone()
        }
    }

    pub fn new(device: Option<String>, app: String, origin: String, port: u16) -> Self {
        Self {
            device,
            app,
            origin,
            asked: port,
            port,
            until: 0,
            path: None,
        }
    }
}

/// The host in an origin, without its port.
fn host(origin: &str) -> &str {
    let authority = origin.split_once("://").map_or(origin, |(_, rest)| rest);
    host_name(authority)
}

pub struct Passes {
    mac: Hmac<Sha256>,
    /// Two daemons on one computer share a host, and cookies know no ports.
    cookie: String,
}

impl Passes {
    /// `owner` is the digest of the owner's token: when that is replaced, every
    /// pass ends with it.
    pub fn new(secret: &[u8; 32], owner: Option<[u8; 32]>) -> Self {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret)
            .unwrap_or_else(|_| unreachable!("an HMAC key may have any length"));
        mac.update(&owner.unwrap_or_default());
        let name = mac.clone().finalize().into_bytes();
        let cookie = name[..4].iter().map(|byte| format!("{byte:02x}")).collect();
        Self { mac, cookie }
    }

    /// The address that opens `path` of a preview, for the next minute.
    pub fn ticket(&self, pass: &Pass, path: &str) -> String {
        let ticket = Pass {
            until: now() + TICKET_LASTS.as_secs(),
            path: Some(path.to_owned()),
            ..pass.clone()
        };
        format!(
            "{}{}open?ticket={}",
            pass.origin,
            super::RESERVED,
            self.sign(&ticket)
        )
    }

    /// The preview that a ticket opens, and where in it.
    pub fn admit(&self, ticket: &str) -> Option<(Pass, String)> {
        let mut pass = self.read(ticket)?;
        let path = pass.path.take()?;
        Some((pass, path))
    }

    /// The `Set-Cookie` that carries `pass` from here on.
    pub fn cookie(&self, pass: &Pass) -> Option<HeaderValue> {
        let signed = self.sign(&Pass {
            until: now() + COOKIE_LASTS.as_secs(),
            path: None,
            ..pass.clone()
        });
        let name = self.cookie_name(pass.is_secure());
        let site = match (pass.is_secure(), pass.is_elsewhere()) {
            (true, true) => "Secure; SameSite=None; Partitioned",
            (true, false) => "Secure; SameSite=Strict",
            (false, _) => "SameSite=Strict",
        };
        let seconds = COOKIE_LASTS.as_secs();
        HeaderValue::try_from(format!(
            "{name}={signed}; Path=/; Max-Age={seconds}; HttpOnly; {site}"
        ))
        .ok()
    }

    /// The pass that a request carries.
    pub fn carried(&self, headers: &HeaderMap) -> Option<Pass> {
        let names = [self.cookie_name(true), self.cookie_name(false)];
        cookies(headers)
            .filter(|(name, _)| names.iter().any(|known| known == name))
            .find_map(|(_, value)| self.read(value).filter(|pass| pass.path.is_none()))
    }

    /// Whether a page that is in use should be given a new cookie.
    pub fn is_ageing(pass: &Pass) -> bool {
        pass.until.saturating_sub(now()) < COOKIE_LASTS.as_secs() / 2
    }

    /// `__Host-` keeps other names of the same domain from setting it.
    fn cookie_name(&self, secure: bool) -> String {
        let prefix = if secure { "__Host-" } else { "" };
        format!("{prefix}pulse-preview-{}", self.cookie)
    }

    fn sign(&self, pass: &Pass) -> String {
        // A struct of strings and numbers always has a JSON form.
        let body = BASE64.encode(serde_json::to_vec(pass).unwrap_or_default());
        let mac = self.mac.clone().chain_update(&body).finalize().into_bytes();
        format!("{body}.{}", BASE64.encode(mac))
    }

    fn read(&self, signed: &str) -> Option<Pass> {
        let (body, mac) = signed.split_once('.')?;
        let mac = BASE64.decode(mac).ok()?;
        let checked = self.mac.clone().chain_update(body);
        checked.verify_slice(&mac).ok()?;
        let pass: Pass = serde_json::from_slice(&BASE64.decode(body).ok()?).ok()?;
        (pass.until > now()).then_some(pass)
    }
}

/// Every cookie of a request, by name.
pub fn cookies(headers: &HeaderMap) -> impl Iterator<Item = (&str, &str)> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|line| line.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "https://desk.tail1.ts.net";

    fn passes(secret: u8) -> Passes {
        Passes::new(&[secret; 32], Some([7; 32]))
    }

    fn pass(origin: &str) -> Pass {
        Pass::new(Some("phone".into()), APP.into(), origin.into(), 5173)
    }

    fn ticket_of(url: &str) -> &str {
        url.split_once("ticket=").unwrap().1
    }

    fn carrying(cookie: &HeaderValue) -> HeaderMap {
        let pair = cookie.to_str().unwrap().split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        let all = format!("theme=dark; {pair}; other=1");
        headers.insert(header::COOKIE, all.parse().unwrap());
        headers
    }

    #[test]
    fn a_ticket_opens_its_page_and_a_cookie_keeps_it_open() {
        let passes = passes(1);
        let pass = pass("https://desk.tail1.ts.net:8443");
        let url = passes.ticket(&pass, "/pricing?plan=a#top");
        assert!(url.starts_with("https://desk.tail1.ts.net:8443/__pulse__/open?ticket="));
        let (admitted, path) = passes.admit(ticket_of(&url)).unwrap();
        assert_eq!(path, "/pricing?plan=a#top");
        assert_eq!(admitted.device.as_deref(), Some("phone"));
        let carried = passes
            .carried(&carrying(&passes.cookie(&admitted).unwrap()))
            .unwrap();
        assert_eq!((carried.asked, carried.port), (5173, 5173));
        assert!(!Passes::is_ageing(&carried));
    }

    #[test]
    fn a_ticket_is_no_cookie_and_a_cookie_no_ticket() {
        let passes = passes(1);
        let pass = pass("http://localhost:7683");
        let ticket = passes.ticket(&pass, "/");
        let forged = format!("pulse-preview-{}={}", passes.cookie, ticket_of(&ticket));
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, forged.parse().unwrap());
        assert_eq!(passes.carried(&headers), None);
        let cookie = passes.cookie(&pass).unwrap();
        let value = cookie.to_str().unwrap().split(['=', ';']).nth(1).unwrap();
        assert_eq!(passes.admit(value), None);
    }

    #[test]
    fn nobody_else_can_make_or_change_a_pass() {
        let ours = passes(1);
        let pass = pass("http://localhost:7683");
        let url = ours.ticket(&pass, "/");
        let ticket = ticket_of(&url);
        assert!(passes(2).admit(ticket).is_none(), "another daemon's key");
        let rekeyed = Passes::new(&[1; 32], Some([8; 32]));
        assert!(rekeyed.admit(ticket).is_none(), "a replaced owner token");
        let (body, mac) = ticket.split_once('.').unwrap();
        let mut other: serde_json::Value =
            serde_json::from_slice(&BASE64.decode(body).unwrap()).unwrap();
        other["port"] = 22.into();
        let other = BASE64.encode(other.to_string());
        assert!(ours.admit(&format!("{other}.{mac}")).is_none());
    }

    #[test]
    fn a_pass_ends() {
        let passes = passes(1);
        let over = Pass {
            until: now(),
            path: Some("/".into()),
            ..pass("http://localhost:7683")
        };
        assert!(passes.admit(&passes.sign(&over)).is_none());
    }

    #[test]
    fn the_cookie_says_what_its_site_needs() {
        let passes = passes(1);
        let text = |origin| {
            let cookie = passes.cookie(&pass(origin)).unwrap();
            cookie.to_str().unwrap().to_owned()
        };
        let beside = text("https://desk.tail1.ts.net:8443");
        assert!(beside.starts_with("__Host-pulse-preview-"), "{beside}");
        assert!(beside.ends_with("HttpOnly; Secure; SameSite=Strict"));
        let plain = text("http://192.168.1.5:7683");
        assert!(plain.starts_with("pulse-preview-"), "{plain}");
        assert!(!plain.contains("Secure"), "a plain address drops it");
        assert!(text("https://previews.example.com").ends_with("SameSite=None; Partitioned"));
    }
}
