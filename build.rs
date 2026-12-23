//! The daemon's identity, the protocol numbers and, for a binary that carries
//! the web client, the rebuild trigger for it.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Everything the daemon is compiled from, except its tests. The last two are
/// `include_str!`ed by `src/plugins/skill.rs`.
///
/// INVARIANT: `scripts/release/release-id.sh daemon` lists the same inputs and
/// hashes them the same way, because a deploy has to know the ID without
/// compiling. It passes the one it worked out as `OMP_PULSE_DAEMON_ID`, and the
/// build stops when the two differ.
const DAEMON_INPUTS: [&str; 8] = [
    "src",
    "extensions",
    "build.rs",
    "Cargo.toml",
    "Cargo.lock",
    "protocol-version.json",
    "docs/user/plugins.md",
    "examples/plugins",
];

fn main() {
    // Cargo follows a directory to every file in it.
    for input in DAEMON_INPUTS {
        println!("cargo:rerun-if-changed={input}");
    }
    println!("cargo:rerun-if-env-changed=OMP_PULSE_DAEMON_ID");
    let daemon_id = daemon_id();
    if let Ok(expected) = std::env::var("OMP_PULSE_DAEMON_ID") {
        assert_eq!(
            expected, daemon_id,
            "the daemon's sources changed while it was being built, or \
             scripts/release/release-id.sh and build.rs no longer hash the same files"
        );
    }
    println!("cargo:rustc-env=OMP_PULSE_DAEMON_ID={daemon_id}");

    if std::env::var_os("CARGO_FEATURE_EMBEDDED_CLIENT").is_some() {
        embed_client();
    }

    // Protocol numbers come from one file, `protocol-version.json`, shared with
    // Gradle, the deploy manifest and the web build. They are emitted as
    // compile-time constants so `src/server/assets.rs` keeps plain `u32` values and a
    // malformed file fails the build instead of shipping a mismatched client.
    let (protocol_version, min_client_protocol_version) = read_protocol_metadata();
    println!("cargo:rustc-env=OMP_PULSE_PROTOCOL_VERSION={protocol_version}");
    println!("cargo:rustc-env=OMP_PULSE_MIN_CLIENT_PROTOCOL_VERSION={min_client_protocol_version}");
}

/// `src/server/assets.rs` embeds `public/app` with `include_dir!`, which reads
/// the tree at compile time without cargo knowing. Undeclared, a rebuilt client
/// left the binary serving whatever was embedded the last time some unrelated
/// `.rs` file happened to change.
///
/// INVARIANT: any directory embedded at compile time must be declared here.
fn embed_client() {
    println!("cargo:rerun-if-changed=public/app");
    // `include_dir!` happily embeds a tree without a page in it, and the result
    // is a daemon that starts and answers 404 on the phone's actual URL.
    if !Path::new("public/app/index.html").exists() {
        panic!(
            "public/app/index.html is missing: the web client has not been built, and this \
             binary would carry none. Build it first:\n\
             cd web && npx vite build --base=./ --outDir ../public/app --emptyOutDir --sourcemap false"
        );
    }
    let client_id = std::fs::read_to_string("public/app/release-id")
        .expect("public/app/release-id is missing; build the web client again");
    let client_id = client_id.trim();
    assert!(
        !client_id.is_empty()
            && client_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')),
        "public/app/release-id is not a valid identity"
    );
    println!("cargo:rustc-env=OMP_PULSE_CLIENT_ID={client_id}");
}

/// The first 20 digits of a SHA-256 over `sha256sum`'s listing of the inputs in
/// byte order.
fn daemon_id() -> String {
    let mut files = Vec::new();
    for input in DAEMON_INPUTS {
        collect(Path::new(input), &mut files);
    }
    let mut names: Vec<String> = files
        .iter()
        .map(|file| file.to_string_lossy().replace('\\', "/"))
        .collect();
    names.sort_unstable();
    let mut listing = Sha256::new();
    for name in names {
        let bytes = std::fs::read(&name).unwrap_or_else(|error| panic!("{name}: {error}"));
        listing.update(format!("{}  {name}\n", hex(&Sha256::digest(bytes))));
    }
    hex(&listing.finalize())[..20].to_owned()
}

/// Every file at or below `path` that ends up in the binary. Tests do not, and a
/// changed test must not put a new daemon live.
fn collect(path: &Path, files: &mut Vec<PathBuf>) {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    if path.is_dir() {
        if matches!(&*name, "test" | "tests" | "testdata") {
            return;
        }
        let entries = std::fs::read_dir(path)
            .unwrap_or_else(|error| panic!("cannot list {}: {error}", path.display()));
        for entry in entries.flatten() {
            collect(&entry.path(), files);
        }
    } else if !name.ends_with("tests.rs") {
        files.push(path.to_owned());
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Read `protocol-version.json` and check the shape the runtime depends on.
///
/// The file is the single authority for the protocol numbers, so every reader
/// (this script, Gradle, the deploy manifest, Vite) validates it the same way:
/// exactly two positive integers, and a minimum no greater than the version it
/// accepts. A build that reads it wrong must stop here, not ship a daemon that
/// reports a protocol no client can speak.
fn read_protocol_metadata() -> (u32, u32) {
    let raw = std::fs::read_to_string("protocol-version.json")
        .expect("protocol-version.json is missing; it is the single source for protocol numbers");
    let value: serde_json::Value = serde_json::from_str(&raw)
        .unwrap_or_else(|error| panic!("protocol-version.json is not valid JSON: {error}"));
    let object = value
        .as_object()
        .unwrap_or_else(|| panic!("protocol-version.json must be a JSON object"));
    assert!(
        object.len() == 2
            && object.contains_key("protocolVersion")
            && object.contains_key("minClientProtocolVersion"),
        "protocol-version.json must contain exactly protocolVersion and minClientProtocolVersion"
    );
    let read = |key: &str| -> u32 {
        let number = object
            .get(key)
            .unwrap_or_else(|| panic!("protocol-version.json is missing {key}"))
            .as_u64()
            .unwrap_or_else(|| panic!("{key} in protocol-version.json must be a positive integer"));
        u32::try_from(number)
            .unwrap_or_else(|_| panic!("{key} in protocol-version.json does not fit in u32"))
    };
    let protocol_version = read("protocolVersion");
    let min_client_protocol_version = read("minClientProtocolVersion");
    assert!(protocol_version > 0, "protocolVersion must be positive");
    assert!(
        min_client_protocol_version > 0,
        "minClientProtocolVersion must be positive"
    );
    assert!(
        min_client_protocol_version <= protocol_version,
        "minClientProtocolVersion must not exceed protocolVersion"
    );
    (protocol_version, min_client_protocol_version)
}
