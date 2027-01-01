//! What a page imports before any of it runs, found out before a phone asks.
//!
//! A dev server sends every file of a project by itself, and a browser learns of
//! one only from the file that imports it: a round trip for each step of the
//! way, and an ordinary app has a dozen. On this computer that is nothing; on a
//! phone it is most of the wait. So the daemon follows the imports when it finds
//! a server, which also has the dev server compile them, and the page then names
//! them all at once in its `Link` header (`rel=modulepreload`).

use std::collections::HashSet;

use axum::http::HeaderValue;
use futures_util::{StreamExt as _, stream};

use super::page;

/// A larger app is followed only this far.
const MOST: usize = 500;
/// How many files the dev server is asked for at a time, as by a browser.
const AT_ONCE: usize = 8;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Modules {
    /// The scripts in the page itself.
    entry: Vec<String>,
    /// Everything that they import, in the order in which a browser finds it.
    imported: Vec<String>,
}

impl Modules {
    /// Follow the scripts of a page. `load` has the text of one; none if it is not there.
    pub async fn of<F>(html: &str, load: impl Fn(String) -> F) -> Self
    where
        F: Future<Output = Option<String>>,
    {
        let mut known = HashSet::new();
        let mut add = |list: &mut Vec<String>, path: String| {
            if known.len() < MOST && known.insert(path.clone()) {
                list.push(path);
            }
        };
        let mut entry = Vec::new();
        for path in page::modules(html) {
            add(&mut entry, path.to_owned());
        }
        let mut imported = Vec::new();
        let mut level = entry.clone();
        while !level.is_empty() {
            let scripts = stream::iter(std::mem::take(&mut level))
                .map(|path| {
                    let script = load(path.clone());
                    async { (path, script.await) }
                })
                .buffered(AT_ONCE);
            let mut scripts = std::pin::pin!(scripts);
            // Each is let go of before the next is read: with its source map it can
            // be megabytes.
            while let Some((path, script)) = scripts.next().await {
                let Some(script) = script else { continue };
                for name in imports(&script) {
                    if let Some(to) = resolve(&path, name) {
                        add(&mut level, to);
                    }
                }
                if !entry.contains(&path) {
                    imported.push(path);
                }
            }
        }
        Self { entry, imported }
    }

    pub fn has(&self, path: &str) -> bool {
        self.imported.iter().any(|module| module == path)
    }

    /// The `Link` header of a page that starts with `html`, if it is a page of the
    /// same scripts, in at most `longest` bytes.
    pub fn hint(&self, html: &str, longest: usize) -> Option<HeaderValue> {
        let here: HashSet<String> = page::modules(html).into_iter().map(lasting).collect();
        if !self.entry.iter().all(|path| here.contains(&lasting(path))) {
            return None;
        }
        let mut link = String::new();
        for path in &self.imported {
            let one = format!("<{path}>;rel=modulepreload");
            if link.len() + one.len() > longest {
                break;
            }
            if !link.is_empty() {
                link.push(',');
            }
            link.push_str(&one);
        }
        (!link.is_empty())
            .then(|| HeaderValue::try_from(link).ok())
            .flatten()
    }
}

/// An address without the `t=` that a dev server puts into it when the file has changed.
fn lasting(path: &str) -> String {
    let (file, query) = path.split_once('?').unwrap_or((path, ""));
    let kept: Vec<&str> = query
        .split('&')
        .filter(|pair| !pair.starts_with("t="))
        .collect();
    format!("{file}?{}", kept.join("&"))
}

/// What a script imports as soon as it is loaded: `import … from "/src/Hero.tsx"`
/// at the start of a line or behind another statement, as Vite's React plugin has it.
/// Never `import("…")`, which waits until it is needed.
fn imports(script: &str) -> impl Iterator<Item = &str> {
    let mut rest = Some(script);
    std::iter::from_fn(move || {
        while let Some(at) = rest {
            if at.starts_with("/*") {
                rest = at.split_once("*/").map(|(_, behind)| behind.trim_start());
                continue;
            }
            if let Some((name, behind)) = import(at) {
                rest = Some(behind);
                return Some(name);
            }
            rest = at.find(['\n', ';']).map(|end| match at.as_bytes()[end] {
                b';' => at[end + 1..].trim_start_matches(' '),
                _ => &at[end + 1..],
            });
        }
        None
    })
}

/// The import that `script` starts with, and what is behind it.
fn import(script: &str) -> Option<(&str, &str)> {
    let (clause, may_be_bare) = match script.strip_prefix("import") {
        Some(clause) => (clause, true),
        None => (script.strip_prefix("export")?, false),
    };
    let in_clause = |c: char| {
        c.is_alphanumeric() || c.is_whitespace() || matches!(c, '{' | '}' | '*' | ',' | '_' | '$')
    };
    let (names, quoted) = clause.split_at(clause.find(|c| !in_clause(c))?);
    let names = names.trim();
    if !(names.ends_with("from") || may_be_bare && names.is_empty()) {
        return None;
    }
    let quote = quoted.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    quoted[1..].split_once(quote)
}

/// Where an import in the script at `from` leads on the same server.
fn resolve(from: &str, name: &str) -> Option<String> {
    let rooted = name.starts_with('/') && !name.starts_with("//");
    // It goes into a header as it is.
    let fits = name.bytes().all(|b| b.is_ascii_graphic() && b != b'>');
    (fits && (rooted || name.starts_with('.'))).then(|| join(from, name))
}

/// What `to` means in the file or page at `from`, both without a host.
pub fn join(from: &str, to: &str) -> String {
    if to.starts_with('/') {
        return to.to_owned();
    }
    let from = from.split('#').next().unwrap_or_default();
    if to.starts_with('#') || to.is_empty() {
        return format!("{from}{to}");
    }
    let file = from.split('?').next().unwrap_or_default();
    let (path, query) = to.split_at(to.find(['?', '#']).unwrap_or(to.len()));
    if path.is_empty() {
        return format!("{file}{query}");
    }
    let (folder, _) = file.rsplit_once('/').unwrap_or_default();
    let mut parts: Vec<&str> = folder.split('/').skip(1).collect();
    let mut steps = path.split('/').peekable();
    while let Some(step) = steps.next() {
        match step {
            "." | ".." => {
                if step == ".." {
                    parts.pop();
                }
                // `..` is a folder, as `../` is.
                if steps.peek().is_none() {
                    parts.push("");
                }
            }
            step => parts.push(step),
        }
    }
    format!("/{}{query}", parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_are_read_as_dev_servers_write_them() {
        let script = r#"import { createHotContext as __vite__createHotContext } from "/@vite/client";import.meta.hot = __vite__createHotContext("/src/App.tsx");const _jsxDEV = __vite__cjsImport0_react["jsxDEV"];import { Hero } from "/src/Hero.tsx";
import __vite__cjsImport0_react from "/node_modules/.vite/deps/react.js?v=1"; const useState = __vite__cjsImport0_react["useState"];
/* Before the redesign:
import { Old } from "/src/Old.tsx";
*/ import {
  a,
  b as c,
} from '/src/many.ts';
import "/src/index.css";
export * from "./beside.ts";
import * as all from "../lib/all.ts?x=1/2"
const later = import("/src/later.tsx");
export const word = "from";
export default "x";
importance = "high";
  import indented from "/src/in-a-text.ts";
//# sourceMappingURL=data:application/json;base64,eyJ9"#;
        let found: Vec<&str> = imports(script).collect();
        assert_eq!(
            found,
            [
                "/@vite/client",
                "/src/Hero.tsx",
                "/node_modules/.vite/deps/react.js?v=1",
                "/src/many.ts",
                "/src/index.css",
                "./beside.ts",
                "../lib/all.ts?x=1/2",
            ]
        );
        let packed = r#"import{a as b}from"./chunk.js";import{c}from"./d.js";export{b as x};"#;
        assert_eq!(
            imports(packed).collect::<Vec<_>>(),
            ["./chunk.js", "./d.js"]
        );
    }

    #[test]
    fn an_address_leads_from_the_file_that_it_is_in() {
        let from = "/src/pages/Home.tsx?t=12";
        for (to, leads) in [
            ("/src/a.ts", "/src/a.ts"),
            ("./b.ts?v=1", "/src/pages/b.ts?v=1"),
            ("../c.ts", "/src/c.ts"),
            ("../../../../d.ts", "/d.ts"),
            ("e.ts", "/src/pages/e.ts"),
            ("..", "/src/"),
            ("?x=a/b", "/src/pages/Home.tsx?x=a/b"),
            ("#top", "/src/pages/Home.tsx?t=12#top"),
        ] {
            assert_eq!(join(from, to), leads, "{to}");
        }
        for elsewhere in [
            "react",
            "//cdn.example/x.js",
            "https://a.example/b.js",
            "/a>b",
        ] {
            assert_eq!(resolve(from, elsewhere), None, "{elsewhere}");
        }
    }

    const PAGE: &str = r#"<head><script type="module" src="/@vite/client"></script></head>
        <script src="/old.js"></script><script type="module" src="/src/main.tsx?view=a"></script>"#;

    #[tokio::test]
    async fn a_page_names_what_it_will_need_and_another_page_does_not() {
        let found = Modules::of(PAGE, |path| async move {
            let script = match path.as_str() {
                "/src/main.tsx?view=a" => "import \"/src/App.tsx\";\nimport \"/src/gone.ts\";",
                "/src/App.tsx" => "import \"./Hero.tsx\";\nimport \"/src/main.tsx?view=a\";",
                "/@vite/client" | "/src/Hero.tsx" => "",
                _ => return None,
            };
            Some(script.to_owned())
        })
        .await;
        assert_eq!(found.imported, ["/src/App.tsx", "/src/Hero.tsx"]);
        assert!(found.has("/src/Hero.tsx") && !found.has("/src/gone.ts"));
        let all = "</src/App.tsx>;rel=modulepreload,</src/Hero.tsx>;rel=modulepreload";
        // The same page after one of its files was edited.
        let edited = PAGE.replace("view=a", "view=a&t=99");
        for page in [PAGE, edited.as_str()] {
            assert_eq!(found.hint(page, 1000).unwrap(), all);
        }
        assert_eq!(
            found.hint(PAGE, 40).unwrap(),
            "</src/App.tsx>;rel=modulepreload"
        );
        for other in ["<p>An admin page</p>", &PAGE.replace("view=a", "view=b")] {
            assert_eq!(found.hint(other, 1000), None, "{other}");
        }
        assert_eq!(Modules::default().hint(PAGE, 1000), None);
    }

    /// One file with an import of everything, as a barrel of icons is.
    #[tokio::test]
    async fn a_very_large_app_is_followed_a_part_of_the_way() {
        let asked = std::cell::Cell::new(0);
        let found = Modules::of(PAGE, |path| {
            asked.set(asked.get() + 1);
            let many = (0..2000).map(|n| format!("import \"/icons/{n}.js\";\n"));
            let script: String = if path.starts_with("/src") {
                many.collect()
            } else {
                String::new()
            };
            async { Some(script) }
        })
        .await;
        assert_eq!(asked.get(), MOST);
        assert_eq!(found.imported.len(), MOST - 2);
    }
}
