//! Puts Pulse's helper at the start of a page that passes through.
//!
//! The helper has to run before the page's own scripts: it makes addresses like
//! `http://localhost:3001` reach this computer from the phone. So it goes to the
//! very start of `<head>`, as a script in the page and not one to fetch. The rest
//! of the page streams on untouched: a server that sends its page in pieces
//! (Next.js does) is not made to wait for the last one.

use axum::body::{Body, BodyDataStream, Bytes};
use futures_util::{StreamExt as _, TryStreamExt as _, stream};

/// A page that has not reached its head by then does not get the helper.
const LOOK_WITHIN: usize = 64 * 1024;

/// The first piece of a page, and the page with that piece still there.
pub async fn start(page: Body) -> (Bytes, Body) {
    let mut pieces = page.into_data_stream();
    let first = pieces.try_next().await;
    let start = first.as_ref().ok().cloned().flatten().unwrap_or_default();
    let whole = stream::iter(first.transpose()).chain(pieces);
    (start, Body::from_stream(whole))
}

/// `page` with `helper` in front of whatever its head starts with.
pub fn with_helper(page: Body, helper: Bytes) -> Body {
    let looking = Some((Vec::new(), helper));
    Body::from_stream(stream::try_unfold(
        (page.into_data_stream(), looking),
        |(mut page, looking)| async move {
            let (bytes, rest) = match looking {
                Some((seen, helper)) => (head(&mut page, seen, &helper).await?, None),
                None => (page.try_next().await?, None::<(Vec<u8>, Bytes)>),
            };
            Ok::<_, axum::Error>(bytes.map(|bytes| (bytes, (page, rest))))
        },
    ))
}

/// Everything up to the chunk that decides where the helper goes, with it there.
async fn head(
    page: &mut BodyDataStream,
    mut seen: Vec<u8>,
    helper: &[u8],
) -> Result<Option<Bytes>, axum::Error> {
    loop {
        if let Some(at) = place(&seen) {
            seen.splice(at..at, helper.iter().copied());
            return Ok(Some(seen.into()));
        }
        match page.try_next().await? {
            Some(chunk) if seen.len() < LOOK_WITHIN => seen.extend_from_slice(&chunk),
            Some(chunk) => {
                seen.extend_from_slice(&chunk);
                return Ok(Some(seen.into()));
            }
            None => return Ok((!seen.is_empty()).then(|| seen.into())),
        }
    }
}

/// Where the first script of a page goes: behind `<head>`, or else before the
/// first thing that is not the doctype, a comment or `<html>`. Before the doctype
/// it would put the page in quirks mode. `None` while the answer is still to come.
fn place(html: &[u8]) -> Option<usize> {
    let mut at = if html.starts_with(b"\xef\xbb\xbf") {
        3
    } else {
        0
    };
    loop {
        at += html[at..]
            .iter()
            .position(|byte| !byte.is_ascii_whitespace())?;
        let rest = &html[at..];
        if rest.starts_with(b"<!--") {
            at += find(rest, b"-->")? + 3;
        } else if is_tag(rest, b"<!doctype")? || is_tag(rest, b"<html")? {
            at += tag_end(rest)?;
        } else if is_tag(rest, b"<head")? {
            return Some(at + tag_end(rest)?);
        } else {
            return Some(at);
        }
    }
}

/// Whether `rest` starts with this tag; `None` if it is cut off before that shows.
fn is_tag(rest: &[u8], name: &[u8]) -> Option<bool> {
    let length = rest.len().min(name.len());
    if !rest[..length].eq_ignore_ascii_case(&name[..length]) {
        return Some(false);
    }
    // `<header>` is no `<head>`.
    let next = rest.get(name.len())?;
    Some(next.is_ascii_whitespace() || matches!(next, b'>' | b'/'))
}

/// The length of the tag that `rest` starts with. An attribute may hold a `>`.
fn tag_end(rest: &[u8]) -> Option<usize> {
    let mut quote = None;
    for (at, byte) in rest.iter().enumerate() {
        match (quote, byte) {
            (None, b'>') => return Some(at + 1),
            (None, b'"' | b'\'') => quote = Some(byte),
            (Some(open), _) if open == byte => quote = None,
            _ => {}
        }
    }
    None
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// What a page is called: the text of its `<title>`.
pub fn title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let open = lower.find("<title")?;
    let start = open + lower[open..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;
    let text = html[start..end]
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&amp;", "&");
    let text: Vec<&str> = text.split_whitespace().collect();
    let text: String = text.join(" ").chars().take(120).collect();
    (!text.is_empty()).then_some(text)
}

/// The module scripts that a page starts with, of its own server.
pub fn modules(html: &str) -> Vec<&str> {
    // Somebody took out of the page what is in a comment.
    let (first, rest) = html.split_once("<!--").unwrap_or((html, ""));
    let behind = rest
        .split("<!--")
        .filter_map(|part| Some(part.split_once("-->")?.1));
    std::iter::once(first)
        .chain(behind)
        .flat_map(|part| part.split("<script").skip(1))
        .filter_map(|script| {
            let tag = &script[..script.find('>')?];
            let src = attribute(tag, "src").filter(|_| attribute(tag, "type") == Some("module"))?;
            (src.starts_with('/') && !src.starts_with("//")).then_some(src)
        })
        .collect()
}

/// The value of an attribute in a tag, with or without quotes.
fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.match_indices(name).find_map(|(at, _)| {
        // `data-src` is another one.
        let starts = tag[..at].ends_with(|c: char| c.is_ascii_whitespace());
        let value = tag[at + name.len()..]
            .strip_prefix('=')
            .filter(|_| starts)?;
        match value.chars().next()? {
            quote @ ('"' | '\'') => value[1..].split(quote).next(),
            _ => value.split(|c: char| c.is_ascii_whitespace()).next(),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn placed(html: &str) -> String {
        let mut bytes = html.as_bytes().to_vec();
        let at = place(&bytes).expect("a place");
        bytes.splice(at..at, *b"[helper]");
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn the_helper_runs_first_and_never_before_the_doctype() {
        assert_eq!(
            placed("<!doctype html><html lang=en><head><script src=/a.js></script>"),
            "<!doctype html><html lang=en><head>[helper]<script src=/a.js></script>"
        );
        assert_eq!(
            placed(
                "\u{feff}<!-- x > y -->\n<!DOCTYPE HTML>\n<HTML data-a='>'><HEAD class=\"a>b\">\n<title>"
            ),
            "\u{feff}<!-- x > y -->\n<!DOCTYPE HTML>\n<HTML data-a='>'><HEAD class=\"a>b\">[helper]\n<title>"
        );
        assert_eq!(placed("<p>hello</p>"), "[helper]<p>hello</p>");
        assert_eq!(
            placed("<!doctype html><header>no head</header>"),
            "<!doctype html>[helper]<header>no head</header>"
        );
        assert_eq!(placed("<html><body>x"), "<html>[helper]<body>x");
    }

    #[test]
    fn a_page_in_pieces_waits_only_until_its_head() {
        for cut in [
            "",
            "  \n",
            "<",
            "<!-- half",
            "<!doc",
            "<!doctype html",
            "<!doctype html><hea",
            "<!doctype html><head",
            "<!doctype html><head data-x=\"a>",
        ] {
            assert_eq!(place(cut.as_bytes()), None, "{cut}");
        }
    }

    async fn served(chunks: Vec<Vec<u8>>) -> Vec<Bytes> {
        let chunks = chunks.into_iter().map(Ok::<_, std::io::Error>);
        let page = Body::from_stream(stream::iter(chunks));
        with_helper(page, Bytes::from_static(b"[helper]"))
            .into_data_stream()
            .try_collect()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn the_rest_of_the_page_streams_on() {
        let pieces = ["<!doctype html><he", "ad><title>a</title>", "<p>1", "<p>2"];
        let chunks = served(pieces.map(|piece| piece.as_bytes().to_vec()).into()).await;
        assert_eq!(chunks[0], "<!doctype html><head>[helper]<title>a</title>");
        assert_eq!(chunks[1..], ["<p>1", "<p>2"]);
    }

    #[tokio::test]
    async fn what_is_no_page_comes_through_as_it_is() {
        assert!(served(vec![]).await.is_empty());
        assert_eq!(served(vec![b"  ".to_vec()]).await, ["  "]);
        let endless = vec![b' '; LOOK_WITHIN];
        let chunks = served(vec![endless.clone(), b" ".to_vec(), b"<p>".to_vec()]).await;
        assert_eq!(chunks.concat(), [endless, b" <p>".to_vec()].concat());
    }

    #[test]
    fn a_title_reads_as_people_see_it() {
        assert_eq!(
            title("<head><title>\n  Roast &amp; Co |\n Shop</title>").as_deref(),
            Some("Roast & Co | Shop")
        );
        assert_eq!(
            title("<TITLE data-x=1>Admin</TITLE>").as_deref(),
            Some("Admin")
        );
        assert_eq!(title("<title> </title>"), None);
        assert_eq!(title("<title>cut"), None);
    }

    #[test]
    fn only_modules_of_the_page_itself_are_followed() {
        let html = r#"<script>1</script><script type="module" src="/@vite/client"></script>
            <script type="module" src='//cdn.example/x.js'></script><script src="/old.js"></script>
            <script type="module">import "/@react-refresh"</script>
            <!-- <script type="module" src="/src/before.tsx"></script> -->
            <script type="module" data-src="/src/later.tsx"></script>
            <script src='/src/main.tsx?t=1' crossorigin type=module></script>"#;
        assert_eq!(modules(html), ["/@vite/client", "/src/main.tsx?t=1"]);
    }

    #[tokio::test]
    async fn a_page_is_whole_after_a_look_at_its_start() {
        let pieces = ["<head>", "<p>1"].map(Ok::<_, std::io::Error>);
        let (start, page) = start(Body::from_stream(stream::iter(pieces))).await;
        assert_eq!(start, "<head>");
        let whole: Vec<Bytes> = page.into_data_stream().try_collect().await.unwrap();
        assert_eq!(whole, ["<head>", "<p>1"]);
        let (nothing, page) = super::start(Body::empty()).await;
        assert!(nothing.is_empty());
        assert!(page.into_data_stream().try_next().await.unwrap().is_none());
    }
}
