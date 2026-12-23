//! One turn read back from its reply: all of it, nothing else, and little of
//! what its calls printed.

use super::*;
use serde_json::json;

fn write(tag: &str, entries: &[Value]) -> PathBuf {
    let lines: Vec<String> = entries.iter().map(Value::to_string).collect();
    scratch(tag, &(lines.join("\n") + "\n"))
}

fn user(id: &str, parent: Value) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"message":{"role":"user","content":"Fix it"}})
}

fn call(id: &str, parent: &str, command: &str) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"message":{"role":"assistant","content":[
        {"type":"text","text":"Checking."},
        {"type":"toolCall","id":format!("call-{id}"),"name":"bash","arguments":{"command":command,"content":"y".repeat(9_000)}},
    ]}})
}

fn result(id: &str, parent: &str, call: &str, output: &str) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"message":{"role":"toolResult","toolCallId":format!("call-{call}"),"toolName":"bash",
        "content":[{"type":"text","text":output}],"details":{"exitCode":0,"wallTimeMs":12},"isError":false}})
}

fn ids(turn: &TurnWork) -> Vec<&str> {
    turn.entries
        .iter()
        .filter_map(|entry| entry["id"].as_str())
        .collect()
}

#[test]
fn a_turn_is_read_back_to_its_question_along_its_own_branch() {
    let path = write(
        "turn-work-branch",
        &[
            user("u1", Value::Null),
            call("a1", "u1", "cargo test"),
            user("u2", json!("a1")),
            call("a2", "u2", "npm test"),
            result(
                "r2",
                "a2",
                "a2",
                &format!("{}last words", "x".repeat(1_500)),
            ),
            // Left behind by a move in the tree: it hangs off the same call.
            call("b3", "r2", "rm -rf dist"),
            json!({"type":"message","id":"end","parentId":"r2","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}),
            user("u3", json!("end")),
            call("a4", "u3", "make"),
            json!({"type":"custom","customType":"job_result","id":"j9","parentId":"a4","data":{"toolCallId":"call-elsewhere","result":{"content":[]}}}),
            json!({"type":"custom","customType":"job_result","id":"j2","parentId":"j9","data":{"toolCallId":"call-a2","toolName":"bash",
            "result":{"content":[{"type":"text","text":"3 failed"}],"details":{"exitCode":1}}}}),
        ],
    );
    let turn = read_turn_work(&path, "end").unwrap();
    assert!(turn.whole);
    assert_eq!(ids(&turn), ["u2", "a2", "r2", "j2"]);
    let arguments = &turn.entries[1]["message"]["content"][0]["arguments"];
    assert_eq!(arguments["command"], "npm test");
    assert!(arguments["content"].as_str().unwrap().len() < 1_000);
    let read = &turn.entries[2]["message"];
    assert_eq!(
        (&read["details"]["exitCode"], &read["outputTruncated"]),
        (&json!(0), &json!(true))
    );
    let output = read["content"][0]["text"].as_str().unwrap();
    assert!(output.ends_with("last words") && output.len() < 1_000);
    assert_eq!(turn.entries[3]["data"]["result"]["details"]["exitCode"], 1);
    assert!(read_turn_work(&path, "nowhere").is_none());
    let _ = std::fs::remove_file(path);
}

#[test]
fn a_file_without_parents_is_read_line_by_line() {
    let entries: Vec<Value> = [
        user("u1", Value::Null),
        user("u2", Value::Null),
        call("a2", "", "npm test"),
        result("r2", "", "a2", "ok"),
    ]
    .into_iter()
    .map(|mut entry| {
        entry.as_object_mut().unwrap().remove("parentId");
        entry
    })
    .collect();
    let path = write("turn-work-flat", &entries);
    let turn = read_turn_work(&path, "r2").unwrap();
    assert_eq!((ids(&turn), turn.whole), (vec!["u2", "a2", "r2"], true));
    let _ = std::fs::remove_file(path);
}

#[test]
fn a_turn_too_long_to_read_says_that_it_is_cut() {
    let mut entries = vec![user("u", Value::Null)];
    let mut parent = "u".to_owned();
    for n in 0..6_500 {
        let id = format!("a{n}");
        entries.push(json!({"type":"message","id":id,"parentId":parent,"message":{"role":"assistant","content":[
            {"type":"toolCall","id":format!("call-{id}"),"name":"bash","arguments":{"command":"ls"}}]}}));
        parent = id;
    }
    let path = write("turn-work-long", &entries);
    let turn = read_turn_work(&path, &parent).unwrap();
    assert!(!turn.whole && turn.entries.len() < 6_500);
    assert!(read_turn_work(&path, "a100").is_none());
    let _ = std::fs::remove_file(path);
}

#[test]
fn the_output_of_a_command_in_the_background_is_its_late_one() {
    let path = write(
        "turn-work-late-output",
        &[
            user("u", Value::Null),
            call("a", "u", "cargo test"),
            result("r", "a", "a", "[backgrounded as cargo-1]"),
            json!({"type":"custom","customType":"job_result","id":"j","parentId":"r","data":{"toolCallId":"call-a","toolName":"bash",
            "result":{"content":[{"type":"text","text":"all 40 passed"}],"details":{"exitCode":0}}}}),
        ],
    );
    let (output, capped, _) = read_tool_result_output(&path, "call-a").unwrap();
    assert_eq!((output.as_str(), capped), ("all 40 passed", false));
    let _ = std::fs::remove_file(path);
}
