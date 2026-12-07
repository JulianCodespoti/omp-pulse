use super::*;

fn ok(reference: &str) -> SandboxImage {
    parse(reference).unwrap_or_else(|| panic!("{reference} should be accepted"))
}

#[test]
fn accepts_raster_images_under_the_exact_prefix() {
    for (reference, segments, mime) in [
        ("sandbox:/mnt/data/a.png", &["a.png"][..], "image/png"),
        (
            "sandbox:/mnt/data/x/y/z.JPG",
            &["x", "y", "z.JPG"],
            "image/jpeg",
        ),
        ("sandbox:/mnt/data/a.jpeg", &["a.jpeg"], "image/jpeg"),
        ("sandbox:/mnt/data/a.gif", &["a.gif"], "image/gif"),
        ("sandbox:/mnt/data/a.WebP", &["a.WebP"], "image/webp"),
        ("sandbox:/mnt/data/a.avif", &["a.avif"], "image/avif"),
        (
            "sandbox:/mnt/data/my%20shot.png",
            &["my shot.png"],
            "image/png",
        ),
        (
            "sandbox:/mnt/data/my shot.png",
            &["my shot.png"],
            "image/png",
        ),
        (
            "sandbox:/mnt/data/caf%C3%A9/%E2%9C%93.png",
            &["café", "✓.png"],
            "image/png",
        ),
        ("sandbox:/mnt/data/a%23b.png", &["a#b.png"][..], "image/png"),
        ("sandbox:/mnt/data/100%25.png", &["100%.png"], "image/png"),
        (
            "sandbox:/mnt/data/overview-rooms/overview-phone-first-screen.png",
            &["overview-rooms", "overview-phone-first-screen.png"],
            "image/png",
        ),
        ("sandbox:/mnt/data/a.tar.png", &["a.tar.png"], "image/png"),
    ] {
        let image = ok(reference);
        assert_eq!(image.segments, segments, "{reference}");
        assert_eq!(image.mime, mime, "{reference}");
    }
}

#[test]
fn one_file_has_one_identity_however_it_is_spelled() {
    assert_eq!(
        ok("sandbox:/mnt/data/a%20b.png"),
        ok("sandbox:/mnt/data/a b.png")
    );
    assert_eq!(
        ok("sandbox:/mnt/data/%61.png"),
        ok("sandbox:/mnt/data/a.png")
    );
    assert_ne!(ok("sandbox:/mnt/data/a.png"), ok("sandbox:/mnt/data/A.png"));
    assert_ne!(
        ok("sandbox:/mnt/data/a.png"),
        ok("sandbox:/mnt/data/d/a.png")
    );
}

#[test]
fn refuses_anything_but_the_exact_shape() {
    for reference in [
        // Prefix: scheme, authority, root and look-alikes.
        "",
        "sandbox:",
        "sandbox:/mnt/data",
        "sandbox:/mnt/data/",
        "/mnt/data/a.png",
        "Sandbox:/mnt/data/a.png",
        "SANDBOX:/mnt/data/a.png",
        "sandbox:/MNT/data/a.png",
        "sandbox:/mnt/DATA/a.png",
        "sandbox://mnt/data/a.png",
        "sandbox:///mnt/data/a.png",
        "sandbox://host/mnt/data/a.png",
        "sandbox:mnt/data/a.png",
        "sandbox:/mnt/database/a.png",
        "sandbox:/mnt/data2/a.png",
        "sandbox:/mnt/data.png",
        "sandbox:/mnt/data//a.png",
        "sandbox:/mnt/%64ata/a.png",
        "sandbox:/mnt%2Fdata/a.png",
        "sandbox:/tmp/a.png",
        "sandbox:/mnt/other/a.png",
        "sandbox:/other/mnt/data/a.png",
        " sandbox:/mnt/data/a.png",
        "sandbox:/mnt/data/a.png ",
        "file:///mnt/data/a.png",
        "https://example.test/mnt/data/a.png",
        // Queries and fragments, raw or escaped.
        "sandbox:/mnt/data/a.png?x=1",
        "sandbox:/mnt/data/a.png#frag",
        "sandbox:/mnt/data/a.png?",
        "sandbox:/mnt/data/a.png#",
        "sandbox:/mnt/data/a%3F.png",
        "sandbox:/mnt/data/a.png%3Fx",
        // Traversal and separators, raw and escaped.
        "sandbox:/mnt/data/../a.png",
        "sandbox:/mnt/data/x/../a.png",
        "sandbox:/mnt/data/x/..",
        "sandbox:/mnt/data/./a.png",
        "sandbox:/mnt/data/%2e%2e/a.png",
        "sandbox:/mnt/data/%2E%2E/a.png",
        "sandbox:/mnt/data/%2e/a.png",
        "sandbox:/mnt/data/.%2e/a.png",
        "sandbox:/mnt/data/x//a.png",
        "sandbox:/mnt/data/x/a.png/",
        "sandbox:/mnt/data/x%2Fa.png",
        "sandbox:/mnt/data/x%2fa.png",
        "sandbox:/mnt/data/..%2Fa.png",
        "sandbox:/mnt/data/x\\a.png",
        "sandbox:/mnt/data/x%5Ca.png",
        "sandbox:/mnt/data/x%5ca.png",
        "sandbox:/mnt/data/..\\a.png",
        // Control characters and malformed escapes.
        "sandbox:/mnt/data/a%00.png",
        "sandbox:/mnt/data/a\0.png",
        "sandbox:/mnt/data/a\n.png",
        "sandbox:/mnt/data/a%0A.png",
        "sandbox:/mnt/data/a%0D.png",
        "sandbox:/mnt/data/a%7F.png",
        "sandbox:/mnt/data/a%.png",
        "sandbox:/mnt/data/a%2.png",
        "sandbox:/mnt/data/a%zz.png",
        "sandbox:/mnt/data/a%FF.png",
        "sandbox:/mnt/data/a%C3.png",
        // Windows drives, streams, device names, trailing dots and spaces.
        "sandbox:/mnt/data/C:/a.png",
        "sandbox:/mnt/data/C%3A/a.png",
        "sandbox:/mnt/data/a.png:stream",
        "sandbox:/mnt/data/a.png::$DATA",
        "sandbox:/mnt/data/NUL.png",
        "sandbox:/mnt/data/nul.png",
        "sandbox:/mnt/data/x/Con.png",
        "sandbox:/mnt/data/com1.png",
        "sandbox:/mnt/data/LPT9.PNG",
        "sandbox:/mnt/data/COM%C2%B9.png",
        "sandbox:/mnt/data/aux.tar.png",
        "sandbox:/mnt/data/a.png.",
        "sandbox:/mnt/data/a.png%20",
        "sandbox:/mnt/data/a.%20",
        "sandbox:/mnt/data/dir./a.png",
        "sandbox:/mnt/data/a<b.png",
        "sandbox:/mnt/data/a%2Ab.png",
        "sandbox:/mnt/data/a%22b.png",
        "sandbox:/mnt/data/a%7Cb.png",
        // Not raster images, or not an image name at all.
        "sandbox:/mnt/data/a.svg",
        "sandbox:/mnt/data/a.svgz",
        "sandbox:/mnt/data/a.SVG",
        "sandbox:/mnt/data/a.html",
        "sandbox:/mnt/data/a.pdf",
        "sandbox:/mnt/data/a.bmp",
        "sandbox:/mnt/data/a.ico",
        "sandbox:/mnt/data/a.tiff",
        "sandbox:/mnt/data/a.png.txt",
        "sandbox:/mnt/data/a.png.svg",
        "sandbox:/mnt/data/a",
        "sandbox:/mnt/data/png",
        "sandbox:/mnt/data/.png",
        "sandbox:/mnt/data/x/.png",
        "sandbox:/mnt/data/dir.png/file",
        "sandbox:/mnt/data/a%2Epng%2Etxt",
    ] {
        assert!(
            parse(reference).is_none(),
            "{reference:?} should be refused"
        );
    }
    let long = format!("sandbox:/mnt/data/{}.png", "a".repeat(MAX_URI_LENGTH));
    assert!(parse(&long).is_none());
}

#[test]
fn claims_are_detected_in_any_case() {
    assert!(is_uri("sandbox:/mnt/data/a.png") && is_uri("SANDBOX:whatever") && is_uri("Sandbox:"));
    assert!(
        !is_uri("") && !is_uri("sandbo") && !is_uri("/mnt/data/sandbox:") && !is_uri("sandbox")
    );
    assert!(!is_uri("sandboxé:x") && !is_uri("sandbo\u{e9}:"));
}

#[test]
fn raster_types_are_a_closed_set() {
    for (name, mime) in [
        ("a.png", Some("image/png")),
        ("a.PNG", Some("image/png")),
        ("a.jpg", Some("image/jpeg")),
        ("a.jpeg", Some("image/jpeg")),
        ("a.gif", Some("image/gif")),
        ("a.webp", Some("image/webp")),
        ("a.avif", Some("image/avif")),
        ("a.svg", None),
        ("a.svgz", None),
        ("a.html", None),
        ("a", None),
        (".png", None),
        ("a.", None),
    ] {
        assert_eq!(raster_mime(name), mime, "{name}");
    }
}

#[test]
fn the_root_is_the_mount_by_default_and_must_be_absolute() {
    let default = Some(PathBuf::from("/mnt/data"));
    assert_eq!(root_from(None), default);
    assert_eq!(root_from(Some("".into())), default);
    let absolute = std::env::temp_dir();
    assert_eq!(root_from(Some(absolute.clone().into())), Some(absolute));
    assert_eq!(root_from(Some("relative/dir".into())), None);
    assert_eq!(root_from(Some(".".into())), None);
}

struct Tree(PathBuf);

impl Tree {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "pulse-sandbox-resolve-{:032x}",
            rand::random::<u128>()
        ));
        std::fs::create_dir_all(root.join("mnt/rooms")).unwrap();
        std::fs::create_dir_all(root.join("outside")).unwrap();
        Self(root.canonicalize().unwrap())
    }

    fn mount(&self) -> PathBuf {
        self.0.join("mnt")
    }

    fn resolve(&self, reference: &str) -> Result<PathBuf, ResolveError> {
        resolve(&self.mount(), &ok(reference))
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn resolves_inside_the_root_only() {
    let tree = Tree::new();
    std::fs::write(tree.mount().join("rooms/a b.png"), b"x").unwrap();
    std::fs::write(tree.mount().join("Top.PNG"), b"x").unwrap();
    std::fs::create_dir(tree.mount().join("dir.png")).unwrap();
    assert_eq!(
        tree.resolve("sandbox:/mnt/data/rooms/a%20b.png").unwrap(),
        tree.mount().join("rooms/a b.png")
    );
    assert_eq!(
        tree.resolve("sandbox:/mnt/data/Top.PNG").unwrap(),
        tree.mount().join("Top.PNG")
    );
    assert!(matches!(
        tree.resolve("sandbox:/mnt/data/rooms/missing.png"),
        Err(ResolveError::Missing)
    ));
    assert!(matches!(
        tree.resolve("sandbox:/mnt/data/nodir/a.png"),
        Err(ResolveError::Missing)
    ));
    // A directory resolves (the caller refuses non-files when reading).
    assert!(tree.resolve("sandbox:/mnt/data/dir.png").is_ok());
    // A root that is absent is missing, not a reason to look elsewhere.
    assert!(matches!(
        resolve(&tree.0.join("absent"), &ok("sandbox:/mnt/data/a.png")),
        Err(ResolveError::Missing)
    ));
}

#[cfg(unix)]
#[test]
fn links_cannot_leave_the_root_or_relabel_a_file() {
    use std::os::unix::fs::symlink;
    let tree = Tree::new();
    let mount = tree.mount();
    std::fs::write(tree.0.join("outside/secret.png"), b"S").unwrap();
    std::fs::write(tree.0.join("outside/notes.txt"), b"S").unwrap();
    std::fs::write(mount.join("real.png"), b"R").unwrap();
    std::fs::write(mount.join("rooms/real.jpg"), b"R").unwrap();
    symlink(tree.0.join("outside/secret.png"), mount.join("out.png")).unwrap();
    symlink(tree.0.join("outside"), mount.join("rooms/dir")).unwrap();
    symlink("../outside/secret.png", mount.join("rel.png")).unwrap();
    symlink(tree.0.join("outside/notes.txt"), mount.join("text.png")).unwrap();
    symlink("real.png", mount.join("alias.png")).unwrap();
    symlink("rooms/real.jpg", mount.join("renamed.png")).unwrap();
    symlink("rooms", mount.join("link-in")).unwrap();
    symlink(&mount, mount.join("self")).unwrap();
    for reference in [
        "sandbox:/mnt/data/out.png",
        "sandbox:/mnt/data/rooms/dir/secret.png",
        "sandbox:/mnt/data/rel.png",
    ] {
        assert!(
            matches!(tree.resolve(reference), Err(ResolveError::Escapes)),
            "{reference}"
        );
    }
    assert!(matches!(
        tree.resolve("sandbox:/mnt/data/text.png"),
        Err(ResolveError::Escapes)
    ));
    assert!(matches!(
        tree.resolve("sandbox:/mnt/data/renamed.png"),
        Err(ResolveError::NotImage)
    ));
    // Links that stay inside, and keep the type, are ordinary files.
    assert_eq!(
        tree.resolve("sandbox:/mnt/data/alias.png").unwrap(),
        mount.join("real.png")
    );
    assert_eq!(
        tree.resolve("sandbox:/mnt/data/link-in/real.jpg").unwrap(),
        mount.join("rooms/real.jpg")
    );
    assert_eq!(
        tree.resolve("sandbox:/mnt/data/self/real.png").unwrap(),
        mount.join("real.png")
    );
}

#[cfg(unix)]
#[test]
fn a_mount_that_is_itself_a_link_is_the_root() {
    let tree = Tree::new();
    std::fs::write(tree.0.join("outside/p.png"), b"P").unwrap();
    let link = tree.0.join("private-mount");
    std::os::unix::fs::symlink(tree.0.join("outside"), &link).unwrap();
    assert_eq!(
        resolve(&link, &ok("sandbox:/mnt/data/p.png")).unwrap(),
        tree.0.join("outside/p.png")
    );
}
