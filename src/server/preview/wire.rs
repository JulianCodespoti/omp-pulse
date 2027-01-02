//! Connections to the dev servers on this computer, plain and over TLS.

use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::{body::Body, extract::Request, response::Response};
use hyper::{body::Incoming, client::conn::http1};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{
    self, ClientConfig, DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, ring},
    pki_types::{CertificateDer, ServerName, UnixTime},
};

/// Loopback answers at once or not at all.
const CONNECT_WITHIN: Duration = Duration::from_secs(3);
/// How long a server may take to show what it speaks. One that is still
/// compiling its first page says nothing for longer, and speaks plain HTTP.
const SPEAK_WITHIN: Duration = Duration::from_secs(1);
/// How long the handshake of TLS may take. What comes after it may take as long as a dev
/// server needs to compile a page: the phone says so, and closing the preview ends it.
const GREET_WITHIN: Duration = Duration::from_secs(10);

trait Wire: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Wire for T {}

/// Send one request on a connection of its own. Loopback makes one in well under
/// a millisecond, and a dev server that restarts leaves no dead one behind.
pub async fn send(port: u16, tls: bool, request: Request) -> io::Result<Response<Incoming>> {
    let stream = connect(port).await?;
    let wire: Box<dyn Wire> = if tls {
        Box::new(tokio::time::timeout(GREET_WITHIN, secure(stream)).await??)
    } else {
        Box::new(stream)
    };
    let (mut sender, connection) = http1::handshake::<_, Body>(TokioIo::new(wire))
        .await
        .map_err(io::Error::other)?;
    crate::task::spawn(async move {
        // It ends with its one answer. Whatever goes wrong reaches the reader
        // of that answer too.
        let _ = connection.with_upgrades().await;
    });
    sender.send_request(request).await.map_err(io::Error::other)
}

/// A server on `localhost` may listen on either loopback address only.
pub async fn connect(port: u16) -> io::Result<TcpStream> {
    let dial = async {
        match TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await {
            Ok(stream) => Ok(stream),
            Err(_) => TcpStream::connect((Ipv6Addr::LOCALHOST, port)).await,
        }
    };
    let stream = tokio::time::timeout(CONNECT_WITHIN, dial).await??;
    // Hot reload is small frames, and each would wait for the last one's ACK.
    stream.set_nodelay(true)?;
    Ok(stream)
}

async fn secure(stream: TcpStream) -> io::Result<impl Wire> {
    static TLS: LazyLock<Option<TlsConnector>> = LazyLock::new(|| {
        let provider = Arc::new(ring::default_provider());
        let trust = Arc::new(Loopback(Arc::clone(&provider)));
        let config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .ok()?
            .dangerous()
            .with_custom_certificate_verifier(trust)
            .with_no_client_auth();
        Some(TlsConnector::from(Arc::new(config)))
    });
    let connector = TLS
        .as_ref()
        .ok_or_else(|| io::Error::other("TLS is not available"))?;
    let name = ServerName::try_from("localhost").map_err(io::Error::other)?;
    connector.connect(name, stream).await
}

/// Whether the server on `port` speaks TLS. Plain HTTP is tried first: a dev
/// server that gets a TLS greeting writes an error into its log, which an agent
/// may be reading.
pub async fn speaks_tls(port: u16) -> io::Result<bool> {
    let mut stream = connect(port).await?;
    let ask = format!("HEAD / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(ask.as_bytes()).await?;
    let mut start = [0; 12];
    let plain = match tokio::time::timeout(SPEAK_WITHIN, stream.read_exact(&mut start)).await {
        Err(_) => true,
        // Go and nginx answer plain HTTP on a TLS port with a 400 that says so.
        Ok(Ok(_)) => start.starts_with(b"HTTP/") && !start.ends_with(b" 400"),
        Ok(Err(_)) => false,
    };
    if plain {
        return Ok(false);
    }
    let greeting = secure(connect(port).await?);
    Ok(matches!(
        tokio::time::timeout(SPEAK_WITHIN, greeting).await,
        Ok(Ok(_))
    ))
}

/// Dev servers sign their own certificates. The connection never leaves this
/// computer, so there is nobody whose certificate it could be mistaken for.
#[derive(Debug)]
struct Loopback(Arc<CryptoProvider>);

impl ServerCertVerifier for Loopback {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.0.signature_verification_algorithms;
        rustls::crypto::verify_tls12_signature(message, cert, dss, algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.0.signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(message, cert, dss, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}
