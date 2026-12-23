use super::*;
use std::process::Command;

const PART: &str = "PULSE_TEST_SWAP_PART";

/// Run `test` once more in a process of its own, which is free to become another
/// program, and return what it printed.
fn on_its_own(test: &str, part: &str) -> String {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads=1"])
        .env(PART, part)
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr)
}

fn part() -> Option<String> {
    std::env::var(PART).ok()
}

/// Leave as `depart` does, with a pipe in place of an agent.
fn depart_with(pipe: RawFd, extra: Value) -> std::io::Error {
    let mut baggage = json!({ "listener": pipe });
    baggage
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let baggage = write(&std::env::temp_dir(), &baggage).unwrap();
    let program = std::fs::File::open(std::env::current_exe().unwrap()).unwrap();
    for file in [pipe, baggage.as_raw_fd(), program.as_raw_fd()] {
        inherit(file, true).unwrap();
    }
    let passed = format!("{},{}", baggage.as_raw_fd(), program.as_raw_fd());
    exec(&std::env::current_exe().unwrap(), &[(BAGGAGE, passed)])
}

#[cfg(target_os = "linux")]
fn is_inherited(file: RawFd) -> bool {
    // SAFETY: fcntl(2) with F_GETFD takes plain integers and touches no memory.
    unsafe { libc::fcntl(file, libc::F_GETFD) & libc::FD_CLOEXEC == 0 }
}

// Only Linux can start a program from an open file.
#[cfg(target_os = "linux")]
#[test]
fn a_build_that_does_not_start_puts_the_last_one_back_with_everything_it_had() {
    let Some(part) = part() else {
        let said = on_its_own(
            "swap::tests::a_build_that_does_not_start_puts_the_last_one_back_with_everything_it_had",
            "start",
        );
        assert!(said.contains("the next build has the pipe"), "{said}");
        assert!(
            said.contains("back in the same process, with the pipe"),
            "{said}"
        );
        assert!(said.contains("told why: it is broken"), "{said}");
        return;
    };
    assert_eq!(part, "start");
    let own = std::process::id();
    let mut baggage = match receive() {
        // The one that leaves.
        None => {
            let mut pipe = [0; 2];
            // SAFETY: pipe2(2) writes two integers to the array it is given.
            assert_eq!(
                unsafe { libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC) },
                0
            );
            // SAFETY: just made, and owned by nothing else.
            let mut write_end = std::fs::File::from(unsafe { OwnedFd::from_raw_fd(pipe[1]) });
            write_end.write_all(own.to_string().as_bytes()).unwrap();
            panic!("{}", depart_with(pipe[0], json!({ "activity": "kept" })));
        }
        Some(baggage) => baggage,
    };
    let pipe = baggage.listener.take().unwrap();
    assert!(!is_inherited(pipe), "nothing this program starts gets it");
    assert!(std::env::var_os(BAGGAGE).is_none());
    assert_eq!(baggage.activity, "kept");
    if LAST_FAILURE.get().is_none() {
        println!("the next build has the pipe");
        go_back("it is broken");
        panic!("there was a way back");
    }
    // SAFETY: left open for this program by the last one.
    let mut pipe = std::fs::File::from(unsafe { OwnedFd::from_raw_fd(pipe) });
    let mut written_by = String::new();
    pipe.read_to_string(&mut written_by).unwrap();
    assert_eq!(written_by, own.to_string());
    println!("back in the same process, with the pipe");
    println!("told why: {}", LAST_FAILURE.get().unwrap());
    // It is the last there is, so it must not go round in circles.
    go_back("again");
    arrived();
}

#[test]
fn once_arrived_there_is_no_way_back() {
    let Some(part) = part() else {
        let said = on_its_own("swap::tests::once_arrived_there_is_no_way_back", "start");
        assert!(said.contains("still the next build"), "{said}");
        return;
    };
    assert_eq!(part, "start");
    if receive().is_none() {
        // SAFETY: dup(2) takes a plain integer and touches no memory.
        let file = unsafe { libc::dup(1) };
        panic!("{}", depart_with(file, json!({})));
    }
    arrived();
    go_back("too late");
    println!("still the next build");
}

#[test]
fn baggage_with_unknown_or_missing_sections_is_taken_and_a_broken_agent_is_not() {
    assert!(parse(br#"{"fromTheFuture": 1}"#).is_ok());
    assert!(parse(br#"{"agents": {"agents": [{"pid": 1}]}}"#).is_err());
}

#[test]
fn a_program_whose_file_was_replaced_is_found_where_it_was() {
    let path = |path: &str| without_deleted(PathBuf::from(path));
    assert_eq!(path("/a/omp-pulse (deleted)"), Path::new("/a/omp-pulse"));
    assert_eq!(path("/a/omp-pulse"), Path::new("/a/omp-pulse"));
}
