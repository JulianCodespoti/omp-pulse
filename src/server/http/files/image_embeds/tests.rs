use super::*;
use serde_json::json;

fn scan_transcript(
    reader: impl BufRead,
    mut accept: impl FnMut(Embed<'_>) -> bool,
) -> io::Result<bool> {
    let scan = scan_entries(reader, &mut 0, &mentions_embed, &mut |entry| {
        displayed_texts(entry, &mut |text| scan_text(text, &mut accept))
    })?;
    Ok(matches!(scan, Scan::Found))
}

fn entry(role: &str, text: &str) -> Vec<u8> {
    json!({"type":"message","message":{"role":role,"content":[{"type":"text","text":text}]}})
        .to_string()
        .into_bytes()
}

fn local(text: &str, path: &str) -> bool {
    scan_transcript(&entry("assistant", text)[..], |e| local_matches(e, path)).unwrap()
}

fn remote(text: &str, url: &str) -> bool {
    scan_transcript(&entry("assistant", text)[..], |e| remote_matches(e, url)).unwrap()
}

#[test]
fn markdown_images_match_exactly_in_every_path_form() {
    let text = "![After](/tmp/omp-image-15c0.webp)\n![B](file:///tmp/before.png \"t\")\n\
                ![C](<./shots/a b.png>)\n![D](shots/d%20e.png)\n![E](./e.png 'title')";
    assert!(local(text, "/tmp/omp-image-15c0.webp"));
    assert!(local(text, "/tmp/before.png"));
    assert!(local(text, "shots/a b.png") && local(text, "./shots/a b.png"));
    assert!(local(text, "shots/d e.png") && local(text, "shots/d%20e.png"));
    assert!(local(text, "e.png") && local(text, "./e.png"));
    // Prefixes, suffixes and look-alike directories are different references.
    assert!(!local(text, "/tmp/omp-image-15c"));
    assert!(!local(text, "x/e.png") && !local(text, "/e.png"));
    assert!(!local(text, "shots/a.png"));
    assert!(local("![x](file:///C:/review/a.png)", "C:/review/a.png"));
    assert!(local("![x](C:/review/a.png)", "C:/review/a.png"));
    assert!(!local(
        "![x](file:////server/share/a.png)",
        "//server/share/a.png"
    ));
}

#[test]
fn reference_style_nested_and_parenthesised_images_are_images() {
    assert!(local(
        "[![Build](docs/badge(1).png)](https://example.test/ci)",
        "docs/badge(1).png"
    ));
    assert!(local(
        "![alt][shot]\n\n[shot]: docs/ref.png",
        "docs/ref.png"
    ));
    assert!(!local(
        "[![Build](docs/b.png)](docs/link.png)",
        "docs/link.png"
    ));
    assert!(!local("[plain link](docs/link.png)", "docs/link.png"));
    // Only scheme-less computer paths and file:// URLs are local; other schemes never are.
    assert!(!local(
        "![x](data:image/png;base64,AAAA)",
        "data:image/png;base64,AAAA"
    ));
    assert!(!local("![x](//host/a.png)", "//host/a.png"));
    assert!(!local("![x](/api/blob/a.png)", "/api/blob/a.png"));
}

#[test]
fn html_img_follows_the_phones_rules() {
    let path = "ui-audit-captures/design-concepts/inapp/exercise-picker-cards/screen-dark.png";
    let img = format!(r#"<img src="{path}" alt="Select Exercise mockup" width="340">"#);
    assert!(local(&img, path));
    assert!(local(
        &format!("text <IMG\n  ALT='x'\n  SRC='{path}' /> more"),
        path
    ));
    assert!(local(&format!(r#"<img alt="a > b" src="{path}">"#), path));
    assert!(
        local(
            "Before <img src=a.png height=9 loading=lazy> after",
            "a.png"
        ),
        "bare src is shown"
    );
    assert!(
        local("<img src=\"&#46;/a&#x2e;png\">", "./a.png"),
        "entities decode before matching"
    );
    assert!(local(
        r#"<p align="center">
  <img src="docs/b.png" alt="B" width="200px">
</p>"#,
        "docs/b.png"
    ));
    // Tags the phone leaves as text.
    for tag in [
        r#"<img src="a.png" onerror="x">"#,
        r#"<img src="a.png" style="position:fixed">"#,
        r#"<img src="a.png" srcset="b.png 2x">"#,
        r#"<img data-src="a.png">"#,
        r#"<img/src="a.png">"#,
        r#"<img src="a.png"onerror="x">"#,
        r#"<imgx src="a.png">"#,
        r#"<img-x src="a.png">"#,
        r#"<a href="a.png">x</a>"#,
        r#"<img src="a.png""#,
        r#"<img alt="no source">"#,
        r#"<img src="">"#,
        r#"<img src="file:///a.png">"#,
        r#"<img src="data:image/png;base64,AAAA">"#,
        r#"<img src="\\a.png">"#,
        r#"<div onclick="x"><img src="a.png"></div>"#,
        r#"<p style="x">
<img src="a.png">
</p>"#,
        "<div>\ncaption\n<img src=\"a.png\">\n</div>",
    ] {
        assert!(!local(tag, "a.png"), "{tag}");
    }
    // The first of a repeated attribute wins, as in a browser.
    assert!(local(r#"<img src="x.png" src="a.png">"#, "x.png"));
    assert!(!local(r#"<img src="x.png" src="a.png">"#, "a.png"));
    assert!(!local(r#"<img src alt="x" src="a.png">"#, "a.png"));
}

#[test]
fn inert_and_code_contexts_are_not_evidence() {
    let p = "a.png";
    for text in [
        "```\n![x](a.png)\n<img src=\"a.png\">\n```",
        "~~~md\n![x](a.png)\n~~~",
        "```\n![x](a.png)",
        "> ```\n> ![x](a.png)\n> ```",
        "`![x](a.png)`",
        "``![x](`a.png`)``",
        r#"`<img src="a.png">`"#,
        "    ![x](a.png)",
        "    <img src=\"a.png\">",
        "\\![x](a.png)",
        "see a.png or [a link](a.png)",
        "<!-- ![x](a.png) -->",
        "<!--\n<img src=\"a.png\">\n-->",
        "<script>\n<img src=\"a.png\">\n</script>",
        "<pre>\n<img src=\"a.png\">\n</pre>",
        "<style>\n</style>\n<textarea>\n<img src=\"a.png\">\n</textarea>",
        "x <code><img src=\"a.png\"></code> y",
        "x <script><img src=\"a.png\"></script> y",
        "<details>\n<img src=\"a.png\">\n</details>",
    ] {
        assert!(!local(text, p), "{text:?}");
    }
    assert!(local("```\ncode\n```\n![x](a.png)", p));
    assert!(local("`x` then ![x](a.png)", p));
    assert!(local("x </code><img src=\"a.png\">", p));
    assert!(local("<!-- c -->\n\n![x](a.png)", p));
    assert!(local("> quoted ![x](a.png)", p));
    assert!(local("- item\n  ![x](a.png)", p));
    assert!(local("| a |\n|---|\n| ![x](a.png) |", p));
    // A shorter fence does not close a longer one.
    assert!(!local("````\n```\n![x](a.png)\n````", p));
}

#[test]
fn remote_urls_match_byte_for_byte_after_entity_decoding() {
    let url = "https://images.example.test/a.png?x=1&y=2";
    assert!(remote(
        "![x](https://images.example.test/a.png?x=1&y=2)",
        url
    ));
    assert!(remote(
        "![x](https://images.example.test/a.png?x=1&amp;y=2)",
        url
    ));
    assert!(remote(
        r#"<img src="https://images.example.test/a.png?x=1&amp;y=2">"#,
        url
    ));
    assert!(remote(
        r#"<img src='https://images.example.test/a.png?x=1&#38;y=2'>"#,
        url
    ));
    // A bare value ends at `=`, so this tag is not a picture for the phone either.
    assert!(!remote(
        r#"<img src=https://images.example.test/a.png?x=1&y=2>"#,
        url
    ));
    assert!(remote(
        "<img src=https://h.test/a&#46;png>",
        "https://h.test/a.png"
    ));
    assert!(!remote(
        "![x](https://images.example.test/a.png?x=1&y=3)",
        url
    ));
    assert!(!remote(
        "mentioned https://images.example.test/a.png?x=1&y=2",
        url
    ));
    assert!(!remote(
        "`![x](https://images.example.test/a.png?x=1&y=2)`",
        url
    ));
    assert!(!remote("![x](/etc/a.png)", "/etc/a.png"));
    assert!(!remote("![x](file:///etc/a.png)", "file:///etc/a.png"));
    // No canonicalisation: encoding, case, trailing slash and default port are all different URLs.
    let encoded = "![x](https://h.test/a%20b.png)";
    assert!(remote(encoded, "https://h.test/a%20b.png"));
    assert!(!remote(encoded, "https://h.test/a b.png"));
    assert!(
        !remote("![x](https://h.test/a b.png)", "https://h.test/a b.png"),
        "a space ends the destination"
    );
    assert!(!remote(
        "![x](https://h.test/%61.png)",
        "https://h.test/a.png"
    ));
    assert!(!remote(
        "![x](https://H.test/a.png)",
        "https://h.test/a.png"
    ));
    assert!(!remote("![x](https://h.test)", "https://h.test/"));
    assert!(!remote(
        "![x](https://h.test:443/a.png)",
        "https://h.test/a.png"
    ));
    // Markdown admits plain http (a private Tailscale origin); the phone's HTML rule is https only.
    assert!(remote(
        "![x](http://100.64.0.2:8080/a.png)",
        "http://100.64.0.2:8080/a.png"
    ));
    assert!(!remote(
        r#"<img src="http://100.64.0.2:8080/a.png">"#,
        "http://100.64.0.2:8080/a.png"
    ));
    assert!(!remote(
        r#"<img src="https://user:pw@h.test/a.png">"#,
        "https://user:pw@h.test/a.png"
    ));
    assert!(!remote(r#"<img src="https:///a.png">"#, "https:///a.png"));
}

#[test]
fn only_displayed_message_text_grants_anything() {
    let md = "![x](a.png) ![y](https://h.test/y.png)";
    let granted = |line: Value| {
        let bytes = line.to_string().into_bytes();
        (
            scan_transcript(&bytes[..], |e| local_matches(e, "a.png")).unwrap(),
            scan_transcript(&bytes[..], |e| remote_matches(e, "https://h.test/y.png")).unwrap(),
        )
    };
    let message = |role: &str, content: Value| json!({"type":"message","message":{"role":role,"content":content}});
    for role in ["user", "assistant"] {
        assert_eq!(
            granted(message(role, json!(md))),
            (true, true),
            "{role} string"
        );
        assert_eq!(
            granted(message(role, json!([{"type":"text","text":md}]))),
            (true, true)
        );
    }
    assert_eq!(
        granted(json!({"type":"custom_message","customType":"collab-prompt","content":md})),
        (true, true)
    );
    for denied in [
        json!({"type":"session","cwd":md,"title":md,"id":md}),
        json!({"type":"session_info","name":md}),
        message("toolResult", json!([{"type":"text","text":md}])),
        message("bashExecution", json!(md)),
        message("system", json!(md)),
        message("assistant", json!([{"type":"thinking","thinking":md}])),
        message(
            "assistant",
            json!([{"type":"toolCall","name":"x","arguments":{"text":md,"path":md}}]),
        ),
        message("assistant", json!([{"type":"image","text":md}])),
        json!({"type":"custom_message","customType":"other","content":md}),
        json!({"type":"compaction","summary":md}),
        json!({"type":"message","metadata":md,"message":{"role":"assistant","content":[],"usage":md}}),
        json!({"type":"message","message":{"content":md}}),
        json!({"type":"message","message":{"role":"assistant","content":[{"type":"text","note":md}]}}),
        json!({"![x](a.png)":"![y](https://h.test/y.png)"}),
    ] {
        assert_eq!(granted(denied.clone()), (false, false), "{denied}");
    }
    // A user turn is also read as its blocks joined bare; an assistant block stands alone.
    let split = json!([{"type":"text","text":"![x](a."},{"type":"text","text":"png)"}]);
    assert!(granted(message("user", split.clone())).0);
    assert!(!granted(message("assistant", split)).0);
}

#[test]
fn json_escapes_and_stream_shape_are_decoded() {
    let line = |text: &str| {
        format!(
            r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"text","text":"{text}"}}]}}}}"#
        )
    };
    let transcript = [
        line(r"![x](\/tmp\/a.png)"),
        line(r#"\u003cimg src=\"c.png\">"#),
        "not json ![x](d.png)".to_string(),
        String::new(),
        line(r"![x](e.png)"),
    ]
    .join("\n");
    let bytes = transcript.as_bytes();
    for path in ["/tmp/a.png", "c.png", "e.png"] {
        assert!(
            scan_transcript(bytes, |e| local_matches(e, path)).unwrap(),
            "{path}"
        );
    }
    assert!(!scan_transcript(bytes, |e| local_matches(e, "d.png")).unwrap());
    assert!(!scan_transcript(&b""[..], |e| local_matches(e, "a.png")).unwrap());
    // No trailing newline and a stream read in tiny chunks give the same answer.
    let mut chunked = io::BufReader::with_capacity(7, bytes);
    assert!(scan_transcript(&mut chunked, |e| local_matches(e, "e.png")).unwrap());
}

#[test]
fn oversized_entries_are_skipped_without_hiding_later_ones() {
    let big = "x".repeat(MAX_ENTRY_BYTES + 1);
    let mut transcript = entry("assistant", &format!("![x](big.png) {big}"));
    transcript.push(b'\n');
    transcript.extend(entry("assistant", "![x](small.png)"));
    assert!(!scan_transcript(&transcript[..], |e| local_matches(e, "big.png")).unwrap());
    assert!(scan_transcript(&transcript[..], |e| local_matches(e, "small.png")).unwrap());
}

fn sandbox_ref(text: &str, wanted: &str) -> bool {
    let wanted = sandbox::parse(wanted).expect("wanted reference is valid");
    scan_transcript(&entry("assistant", text)[..], |e| {
        sandbox_matches(e, &wanted)
    })
    .unwrap()
}

#[test]
fn sandbox_images_and_links_are_evidence_for_the_same_file() {
    let text = "![Revised phone mockup](sandbox:/mnt/data/overview-rooms/overview-phone-first-screen.png) \
                and [Full scrolling phone mockup](sandbox:/mnt/data/overview-rooms/overview-phone-full.png) \
                · [Desktop mockup](<sandbox:/mnt/data/overview rooms/desktop.png> \"t\")\n\n\
                <sandbox:/mnt/data/auto.png>\n\n[ref][r]\n\n[r]: sandbox:/mnt/data/ref.webp";
    for wanted in [
        "sandbox:/mnt/data/overview-rooms/overview-phone-first-screen.png",
        "sandbox:/mnt/data/overview-rooms/overview-phone-full.png",
        "sandbox:/mnt/data/overview%20rooms/desktop.png",
        "sandbox:/mnt/data/overview rooms/desktop.png",
        "sandbox:/mnt/data/auto.png",
        "sandbox:/mnt/data/ref.webp",
    ] {
        assert!(sandbox_ref(text, wanted), "{wanted}");
    }
    for wanted in [
        "sandbox:/mnt/data/overview-rooms/overview-phone-first-screen.PNG",
        "sandbox:/mnt/data/overview-phone-full.png",
        "sandbox:/mnt/data/overview-rooms/overview-phone.png",
        "sandbox:/mnt/data/ref.png",
    ] {
        assert!(!sandbox_ref(text, wanted), "{wanted}");
    }
    assert!(sandbox_ref(
        r#"<img src="sandbox:/mnt/data/a.png" alt="Preview">"#,
        "sandbox:/mnt/data/a.png"
    ));
    // Nested and escaped spellings of one file are one file.
    assert!(sandbox_ref(
        "[![a](sandbox:/mnt/data/in.png)](sandbox:/mnt/data/out.png)",
        "sandbox:/mnt/data/in.png"
    ));
    assert!(sandbox_ref(
        "![a](sandbox:/mnt/data/a%20b.png)",
        "sandbox:/mnt/data/a b.png"
    ));
}

#[test]
fn only_the_exact_sandbox_shape_is_evidence_for_a_sandbox_read() {
    // Whatever else the conversation embeds, the wanted file must be named by
    // a valid reference, not by a near miss.
    for text in [
        "![x](sandbox:/mnt/data/../data/a.png)",
        "![x](sandbox://mnt/data/a.png)",
        "![x](SANDBOX:/mnt/data/a.png)",
        "![x](sandbox:/mnt/database/a.png)",
        "![x](sandbox:/mnt/data/a.png?x=1)",
        "[x](sandbox:/mnt/data/a.png#top)",
        "![x](sandbox:/mnt/data/a.png.svg)",
        "![x](/mnt/data/a.png)",
        "![x](a.png)",
        // Mentioned, shown as code, or in markup that is not a picture or link.
        "see sandbox:/mnt/data/a.png",
        "`![x](sandbox:/mnt/data/a.png)` `[x](sandbox:/mnt/data/a.png)`",
        "```\n![x](sandbox:/mnt/data/a.png)\n[x](sandbox:/mnt/data/a.png)\n```",
        "    [x](sandbox:/mnt/data/a.png)",
        "<!-- ![x](sandbox:/mnt/data/a.png) -->",
        "<a href=\"sandbox:/mnt/data/a.png\">x</a>",
        "<img src=\"sandbox:/mnt/data/a.png\" onerror=\"x\">",
        "\\![x]\\(sandbox:/mnt/data/a.png)",
    ] {
        assert!(!sandbox_ref(text, "sandbox:/mnt/data/a.png"), "{text}");
    }
}

#[test]
fn sandbox_references_come_only_from_displayed_message_text() {
    let a = sandbox::parse("sandbox:/mnt/data/a.png").unwrap();
    let wanted = |e: Embed<'_>| sandbox_matches(e, &a);
    let tool = json!({"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"[x](sandbox:/mnt/data/a.png)"}]}});
    let meta = json!({"type":"session","cwd":"[x](sandbox:/mnt/data/a.png)","title":"![x](sandbox:/mnt/data/a.png)"});
    let transcript = format!("{meta}\n{tool}\n");
    assert!(!scan_transcript(transcript.as_bytes(), wanted).unwrap());
    let transcript = format!(
        "{meta}\n{tool}\n{}\n",
        String::from_utf8(entry("user", "[x](sandbox:/mnt/data/a.png)")).unwrap()
    );
    assert!(scan_transcript(transcript.as_bytes(), wanted).unwrap());
}

#[test]
fn sandbox_links_grant_nothing_to_other_readers() {
    // A link is evidence only for a sandbox image; project paths and remote
    // URLs still need a real image embed.
    assert!(!local("[x](shots/a.png)", "shots/a.png"));
    assert!(!local("[x](/tmp/a.png)", "/tmp/a.png"));
    assert!(!local("[x](file:///tmp/a.png)", "/tmp/a.png"));
    assert!(!local(
        "[x](sandbox:/mnt/data/a.png)",
        "sandbox:/mnt/data/a.png"
    ));
    assert!(!local(
        "![x](sandbox:/mnt/data/a.png)",
        "sandbox:/mnt/data/a.png"
    ));
    assert!(!local("![x](sandbox:/mnt/data/a.png)", "/mnt/data/a.png"));
    assert!(!remote(
        "[x](https://example.test/a.png)",
        "https://example.test/a.png"
    ));
    assert!(remote(
        "![x](https://example.test/a.png)",
        "https://example.test/a.png"
    ));
    assert!(local("![x](shots/a.png)", "shots/a.png"));
}

#[test]
fn a_file_is_searched_to_its_first_line_across_windows() {
    let path = std::env::temp_dir().join(format!("omp-pulse-embeds-{}", std::process::id()));
    // One line longer than the first window sits between the two pictures.
    let filler = entry("assistant", &"x".repeat(FIRST_WINDOW as usize * 3 / 2));
    let lines = [
        entry("assistant", "![x](oldest.png)"),
        filler.clone(),
        entry("assistant", "![x](middle.png)"),
        filler,
        entry("assistant", "![x](newest.png)"),
    ];
    for end in ["", "\n"] {
        let mut bytes = lines.join(&b'\n');
        bytes.extend(end.as_bytes());
        std::fs::write(&path, &bytes).unwrap();
        for name in ["oldest.png", "middle.png", "newest.png"] {
            assert!(file_embeds_local_image(&path, name).unwrap(), "{name}");
        }
        assert!(!file_embeds_local_image(&path, "none.png").unwrap());
        assert_eq!(
            file_names_paths(&path, &["oldest.png", "none.png"]).unwrap(),
            [true, false]
        );
    }
    let _ = std::fs::remove_file(path);
}

#[test]
fn a_line_longer_than_every_window_is_passed_over() {
    let path = std::env::temp_dir().join(format!("omp-pulse-embeds-long-{}", std::process::id()));
    let mut bytes = entry("assistant", "![x](before.png)");
    bytes.push(b'\n');
    bytes.extend(entry("assistant", "![x](inside.png) "));
    bytes.resize(bytes.len() + MAX_WINDOW as usize * 2, b'x');
    for after in ["", "\n"] {
        bytes.extend(after.as_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert!(file_embeds_local_image(&path, "before.png").unwrap());
        assert!(!file_embeds_local_image(&path, "inside.png").unwrap());
    }
    let _ = std::fs::remove_file(path);
}
