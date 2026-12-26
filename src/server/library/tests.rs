//! Cross-project isolation, corrections, concurrent writers and fail-closed reads.

use super::*;
use std::fs;

fn agent(project: &str) -> Actor {
    Actor {
        author: Author::Agent,
        project: Some(project.into()),
        source: Some(Source {
            session: format!("{project}.jsonl"),
            ..Source::default()
        }),
    }
}
fn note(title: &str, text: &str) -> Edit {
    Edit {
        title: Some(title.into()),
        text: Some(text.into()),
        ..Edit::default()
    }
}
fn target(id: u64, revision: u64) -> Edit {
    Edit {
        id: Some(id),
        revision: Some(revision),
        ..Edit::default()
    }
}
fn rewrite(id: u64, revision: u64, text: &str) -> Edit {
    Edit {
        id: Some(id),
        revision: Some(revision),
        ..note("Checks/windows", text)
    }
}

#[test]
fn search_returns_only_live_titles_and_never_other_projects_or_shared_paths() {
    let mut book = Book::default();
    let one = agent("one");
    let two = agent("two");
    book.apply(
        &one,
        Action::Save,
        note("Checks/windows", "Run in a clean shell"),
        20,
    )
    .unwrap();
    let shared = Actor {
        author: Author::Director,
        project: None,
        source: one.source.clone(),
    };
    book.apply(&shared, Action::Save, note("Updates", "Clean build"), 21)
        .unwrap();
    let titles = book.search(&one, "SHELL clean", 22);
    assert_eq!(titles["pages"][0]["id"], 1);
    assert!(!titles.to_string().contains("clean shell"));
    assert!(book.open(&two, 1, 22).is_err());
    assert!(book.open(&two, 2, 22).unwrap().get("source").is_none());
    assert!(
        book.apply(&two, Action::Save, rewrite(1, 1, "Change"), 22)
            .is_err()
    );
    assert!(book.apply(&two, Action::Retire, target(2, 2), 22).is_err());
    assert_eq!(
        book.search(&two, "", 22)["pages"].as_array().unwrap().len(),
        1
    );
    assert!(book.open(&one, 1, 20 + 90 * DAY).is_err());
    assert!(book.open(&shared, 1, 20 + 89 * DAY).is_ok());
}

#[test]
fn obsolete_sources_withdraw_every_descendant_and_cannot_make_cycles() {
    let mut b = Book::default();
    let a = agent("one");
    b.apply(&a, Action::Save, note("Checks/windows", "Start here"), 1)
        .unwrap();
    for i in 1..=3 {
        let mut edit = note(&format!("Derived/{i}"), &format!("Next step {i}"));
        edit.based_on = Some(vec![i]);
        b.apply(&a, Action::Save, edit, 1).unwrap();
    }
    // Repeating the same suggestion must not invalidate every descendant.
    assert!(
        b.apply(&a, Action::Save, rewrite(1, 1, "Start here"), 2)
            .is_err()
    );
    assert_eq!(b.index(2).active.len(), 4);
    let mut invalid = rewrite(1, 1, "Updated");
    invalid.based_on = Some(vec![4]);
    assert!(b.apply(&a, Action::Save, invalid, 2).is_err());
    b.apply(&a, Action::Save, rewrite(1, 1, "Updated"), 2)
        .unwrap();
    assert_eq!(b.index(3).active, BTreeSet::from([5]));
    assert!(
        b.apply(&a, Action::Save, rewrite(1, 1, "A lost race"), 3)
            .is_err()
    );
    assert!(b.apply(&a, Action::Retire, target(1, 1), 3).is_err());
    assert_eq!(b.view(Some(4), 3).unwrap()["state"], "stale");
    assert!(b.open(&a, 4, 3).is_err());
}

#[test]
fn corrections_and_retractions_are_not_new_agent_suggestions() {
    let mut b = Book::default();
    let a = agent("p");
    let user = Actor::person();
    b.apply(&a, Action::Save, note("Checks/windows", "Original"), 1)
        .unwrap();
    b.apply(&user, Action::Save, rewrite(1, 1, "Correction"), 2)
        .unwrap();
    assert!(b.open(&a, 1, 2).unwrap()["source"].is_null());
    assert_eq!(
        b.view(Some(1), 2).unwrap()["versions"][1]["source"]["session"],
        "p.jsonl"
    );
    assert!(
        b.apply(&a, Action::Save, rewrite(1, 2, "Override"), 3)
            .is_err()
    );
    assert!(
        b.apply(&a, Action::Save, note("New title", " ORIGINAL \n"), 3)
            .is_err()
    );
    assert!(b.apply(&a, Action::Retire, target(1, 2), 4).is_err());
    assert!(b.apply(&user, Action::Promote, target(1, 2), 4).is_err());
    b.apply(&user, Action::Helpful, target(1, 2), 4).unwrap();
    b.apply(&user, Action::Promote, target(1, 2), 4).unwrap();
    b.apply(&user, Action::Harmful, target(1, 3), 5).unwrap();
    assert!(b.open(&a, 1, 5).is_err());
    let undo = Edit {
        to: Some(2),
        ..target(1, 4)
    };
    assert!(b.apply(&a, Action::Restore, undo.clone(), 6).is_err());
    b.apply(&user, Action::Restore, undo, 6).unwrap();
    assert_eq!(b.open(&a, 1, 6).unwrap()["text"], "Correction");
    assert_eq!(b.view(None, 6).unwrap()["harmful"], 1);
}

#[test]
fn rejected_writes_do_not_consume_a_revision() {
    let mut b = Book::default();
    let a = agent("p");
    for invalid in [
        note("", "empty title"),
        note("Title", "Bearer not-a-credential"),
        note("Title", &"a".repeat(MAX_BODY + 1)),
        note("Title", ""),
    ] {
        assert!(b.apply(&a, Action::Save, invalid, 1).is_err());
    }
    assert_eq!(
        b.apply(&a, Action::Save, note("Okay", "Short"), 2).unwrap()["id"],
        1
    );
}

#[test]
fn settings_and_ledger_survive_concurrent_owners_and_corruption_is_not_reset() {
    let dir = std::env::temp_dir().join(format!(
        "pulse-knowledge-{}-{}",
        std::process::id(),
        crate::telemetry::now_ms()
    ));
    assert_eq!(mode(&dir).unwrap().mode, Mode::Off);
    set_mode(
        &dir,
        ModeChange {
            mode: Mode::Use,
            revision: 0,
        },
    )
    .unwrap();
    assert!(set_mode(&dir, ModeChange::default()).is_err());
    let original = mode(&dir).unwrap();
    record_read(&dir, &original, "search", 100).unwrap();
    set_mode(
        &dir,
        ModeChange {
            mode: Mode::Off,
            revision: 1,
        },
    )
    .unwrap();
    set_mode(
        &dir,
        ModeChange {
            mode: Mode::Use,
            revision: 2,
        },
    )
    .unwrap();
    assert!(record_read(&dir, &original, "history", 200).is_err());
    assert_eq!(json!(usage(&dir).unwrap())["returnedBytes"], 100);
    std::thread::scope(|scope| {
        for i in 0..8 {
            let dir = &dir;
            scope.spawn(move || {
                write(dir, |book| {
                    book.apply(
                        &agent("p"),
                        Action::Save,
                        note(&format!("{i}"), &format!("{i}")),
                        1,
                    )
                })
                .unwrap();
            });
        }
    });
    assert_eq!(load(&dir).unwrap().versions.len(), 8);
    let file = dir.join("director").join("knowledge.json");
    fs::write(&file, b"{broken").unwrap();
    assert!(write(&dir, |_| Ok(())).is_err());
    assert_eq!(fs::read(file).unwrap(), b"{broken");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn forget_removes_all_revisions_without_recycling_or_reviving_old_content() {
    let mut b = Book::default();
    let a = agent("work");
    let note1 = note("Checks/windows", "Try the first approach");
    b.apply(&a, Action::Save, note1.clone(), 1).unwrap();
    b.apply(
        &a,
        Action::Save,
        rewrite(1, 1, "Try the second approach"),
        2,
    )
    .unwrap();
    let child = Edit {
        based_on: Some(vec![2]),
        ..note("Dependent", "Something derived")
    };
    b.apply(&a, Action::Save, child, 3).unwrap();
    assert!(b.apply(&a, Action::Forget, target(1, 2), 4).is_err());
    b.apply(&Actor::person(), Action::Forget, target(1, 2), 4)
        .unwrap();
    let stored = serde_json::to_string(&b).unwrap();
    assert!(!stored.contains("Checks/windows") && !stored.contains("approach"));
    assert!(b.view(Some(1), 5).is_err());
    assert!(b.open(&a, 3, 5).is_err());
    assert!(b.apply(&a, Action::Save, note1, 6).is_err());
    assert!(
        b.apply(
            &a,
            Action::Save,
            note("Elsewhere", "try THE second approach"),
            7
        )
        .is_err()
    );
    assert!(
        b.apply(
            &a,
            Action::Save,
            note("Example", "The user works at Example"),
            7
        )
        .is_err()
    );
    assert_eq!(
        b.apply(&a, Action::Save, note("New", "Independent lesson"), 8)
            .unwrap()["revision"],
        4
    );
}

#[test]
fn project_identity_uses_the_filesystem_not_just_lowercase_names() {
    let root = crate::paths::canonicalize_plain(&crate::paths::testenv::scratch("knowledge-case"))
        .unwrap();
    let real = root.join("PulseTest");
    fs::create_dir_all(&real).unwrap();
    let alias = root.join("pulsetest");
    let physical = crate::paths::same_dir(&real, &alias);
    let a = real.to_string_lossy();
    let b = alias.to_string_lossy();
    let same = cfg!(windows) && physical;
    assert_eq!(
        project_key(a.to_string()) == project_key(b.to_string()),
        same
    );
    assert_eq!(same_project(&a, &b), same);
    assert!(!same_project(&a, &root.join("Other").to_string_lossy()));
    fs::remove_dir_all(root).unwrap();
}
