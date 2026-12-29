//! Jobs that Director does again and again: when each is due, what it is to
//! look at, and what came of it.
//!
//! One file, `<state dir>/director/jobs.json`, rewritten whole. Everything a run
//! needs to be finished is in it, so a job under way survives an update or a
//! restart of the daemon: whoever starts next reads how it stands.
//!
//! A look costs nothing by itself. [`look`] compares what the job watches with
//! what it saw last time, and a model is only asked when that differs. Whoever
//! schedules an agent every half hour without that pays for 48 answers a day
//! that say "nothing new".

pub mod look;
pub mod supervision;

use crate::omp::desktop::write_private_atomic;
use jiff::civil::{Date, Time};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp, ZonedDateTime};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// Minutes. A look is cheap; what it can wake is not.
const SHORTEST: u32 = 5;
const LONGEST: u32 = 7 * 24 * 60;
const MOST_JOBS: usize = 20;
const TITLE_CHARS: usize = 60;
const TASK_CHARS: usize = 4_000;
/// Runs remembered of each job, for the phone and for the next run.
const LOG: usize = 30;
/// Runs in a row that fail before the job is paused: the reason is one that a
/// person has to deal with (signed out, out of credit), and trying costs.
const TRIES: u32 = 3;
/// How long a removed job can be brought back.
const KEEP_REMOVED_MS: u64 = 24 * 60 * 60 * 1000;

static WRITES: Mutex<()> = Mutex::new(());

/// When a job is due, on the computer's own clock.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Schedule {
    /// Minutes from one look to the next.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub every: Option<u32>,
    /// Times of day instead, as "08:00".
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub at: Vec<String>,
    /// Only on these days, 1 for Monday. None is every day.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub days: Vec<i8>,
    /// With `every`: only between these times of day.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

fn time(text: &str) -> Result<Time, String> {
    let (hour, minute) = text.split_once(':').unwrap_or((text, "0"));
    hour.trim()
        .parse()
        .ok()
        .zip(minute.trim().parse().ok())
        .and_then(|(hour, minute)| Time::new(hour, minute, 0, 0).ok())
        .ok_or_else(|| format!("\"{text}\" is not a time of day. Write it as 08:00."))
}

fn clock(time: Time) -> String {
    format!("{:02}:{:02}", time.hour(), time.minute())
}

impl Schedule {
    /// The same schedule in one spelling, or what is wrong with it.
    ///
    /// # Errors
    ///
    /// A sentence for whoever asked for it.
    pub fn checked(mut self) -> Result<Self, String> {
        if self.every.is_some() == !self.at.is_empty() {
            return Err("Give either `every` (minutes) or `at` (times of day).".into());
        }
        if let Some(every) = self.every
            && !(SHORTEST..=LONGEST).contains(&every)
        {
            return Err(format!(
                "A job can repeat every {SHORTEST} minutes at most, and once a week at least."
            ));
        }
        let mut at = self
            .at
            .iter()
            .map(|at| time(at))
            .collect::<Result<Vec<_>, _>>()?;
        at.sort();
        at.dedup();
        self.at = at.into_iter().map(clock).collect();
        if self.days.iter().any(|day| !(1..=7).contains(day)) {
            return Err("`days` are numbers from 1 (Monday) to 7 (Sunday).".into());
        }
        self.days.sort_unstable();
        self.days.dedup();
        if self.days.len() == 7 {
            self.days.clear();
        }
        match (&self.from, &self.to) {
            (None, None) => {}
            (Some(from), Some(to)) if self.every.is_some() => {
                let (from, to) = (time(from)?, time(to)?);
                if from == to {
                    return Err("`from` and `to` are the same time.".into());
                }
                (self.from, self.to) = (Some(clock(from)), Some(clock(to)));
            }
            _ => return Err("`from` and `to` go together, and with `every`.".into()),
        }
        Ok(self)
    }

    fn day(&self, date: Date) -> bool {
        self.days.is_empty() || self.days.contains(&date.weekday().to_monday_one_offset())
    }

    /// The hours it is limited to. They may go past midnight.
    fn hours(&self) -> Option<(Time, Time)> {
        let read = |text: &Option<String>| text.as_deref().and_then(|text| time(text).ok());
        read(&self.from).zip(read(&self.to))
    }

    pub(crate) fn open(&self, at: &ZonedDateTime) -> bool {
        self.day(at.date())
            && self.hours().is_none_or(|(from, to)| {
                let now = at.time();
                if from < to {
                    from <= now && now < to
                } else {
                    now >= from || now < to
                }
            })
    }

    /// The first time it is due after `now`.
    pub fn next(&self, now: &ZonedDateTime) -> Option<ZonedDateTime> {
        let earliest = match self.every {
            Some(every) => now
                .checked_add(SignedDuration::from_mins(i64::from(every)))
                .ok()?,
            None => now.clone(),
        };
        if self.every.is_some() && self.open(&earliest) {
            return Some(earliest);
        }
        let mut times: Vec<Time> = self.at.iter().filter_map(|at| time(at).ok()).collect();
        if self.every.is_some() {
            // It opens when its hours or its day begin, whichever is later.
            times.push(Time::midnight());
            times.extend(self.hours().map(|(from, _)| from));
        }
        let mut date = earliest.date();
        for _ in 0..=8 {
            let of_day = times.iter().filter_map(|time| {
                // A time that a clock change skips is the one just after it.
                let at = date.to_zoned_datetime(now.time_zone().clone()).ok()?;
                at.with().time(*time).build().ok()
            });
            let due = |at: &ZonedDateTime| {
                *at > earliest && self.day(at.date()) && (self.every.is_none() || self.open(at))
            };
            if let Some(next) = of_day.filter(due).min() {
                return Some(next);
            }
            date = date.tomorrow().ok()?;
        }
        None
    }

    /// Minutes between two looks, roughly: how far back the first one goes.
    pub fn spacing(&self) -> u32 {
        self.every.unwrap_or(24 * 60)
    }

    /// In words, for the phone and for Director.
    pub fn label(&self) -> String {
        let mut said = match self.every {
            Some(60) => "Every hour".to_owned(),
            Some(every) if every == 24 * 60 => "Every day".to_owned(),
            Some(every) if every % 60 == 0 => format!("Every {} hours", every / 60),
            Some(every) => format!("Every {every} min"),
            None => String::new(),
        };
        let days = match self.days.as_slice() {
            [] if self.every.is_none() => "Every day".to_owned(),
            [] => String::new(),
            [1, 2, 3, 4, 5] => "Weekdays".to_owned(),
            [6, 7] => "Weekends".to_owned(),
            days => {
                let names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
                let names = days.iter().filter_map(|day| names.get(*day as usize - 1));
                names.copied().collect::<Vec<_>>().join(", ")
            }
        };
        if self.every.is_none() {
            return format!("{days} {}", self.at.join(", "));
        }
        if let (Some(from), Some(to)) = (&self.from, &self.to) {
            said.push_str(&format!(", {from}–{to}"));
        }
        if !days.is_empty() {
            said.push_str(&format!(", {}", days.to_lowercase()));
        }
        said
    }
}

/// What has to be new before a model is asked.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", content = "of")]
pub enum Watch {
    /// The chats at work, waiting or just finished; or these, if any are named.
    Chats(Vec<String>),
    /// Files and folders on this computer.
    Files(Vec<String>),
    /// Web pages.
    Pages(Vec<String>),
    /// Only the person's recent messages, without replies or tools.
    Review,
    /// A tool-free, project-scoped consolidation of completed work.
    Dream,
    /// Nothing: it is done every time.
    #[default]
    Time,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Active,
    Paused,
    /// Kept for a day, for whoever taps Undo.
    Removed,
}

/// Counts of possible misses from a sample, not a measure of accuracy.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Review {
    pub at: u64,
    pub messages: usize,
    pub partial: bool,
    pub repeats: usize,
    pub wrong: usize,
    pub suggestions: usize,
    /// Keep unresolved flags even if the next week is quiet, but notify only
    /// for a newly challenged version, not once a week until they decide.
    pub checks: Vec<Check>,
    #[serde(default)]
    pub new_checks: usize,
}

/// Flag only the version that the reviewer saw. An edit clears the flag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Check {
    pub id: String,
    pub seq: u64,
    pub quote: String,
}

/// A run under way.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Running {
    pub session: String,
    pub started: u64,
    /// When its omp had the brief, some seconds after that.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<u64>,
    /// What the look before it saw, which counts once the run has dealt with it.
    pub seen: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<Report>,
}

/// Something for the person, from a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Report {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub chats: Vec<ChatReport>,
    /// The job has reached its end.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub finished: bool,
}

/// A chat that needs them: why, and what they would say to it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatReport {
    pub path: String,
    pub title: String,
    pub why: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub message: String,
    /// The rules of theirs that it follows.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<String>,
    /// That message in `director_drafts.rs`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// It told the person something.
    Told,
    /// It looked, and there was nothing to tell.
    Quiet,
    Failed,
    /// The person stopped it.
    Stopped,
}

/// One time that a model was asked, and what came of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub at: u64,
    pub outcome: Outcome,
    /// What it said: to the person, or about there being nothing to say.
    pub text: String,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub cost: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub title: String,
    /// What a run is to do. It knows nothing else of the conversation.
    pub task: String,
    /// The words that asked for it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote: String,
    pub schedule: Schedule,
    #[serde(default)]
    pub watch: Watch,
    /// Old jobs, including `acts: true`, have no unattended authority.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shift: Option<supervision::Shift>,
    pub state: State,
    /// Why it is paused, when that was not the person's doing.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub why: String,
    pub made: u64,
    /// When it is due.
    pub next: u64,
    /// Somebody wants it done now, whatever it has seen before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asked: bool,
    /// When it last looked and was through with what it saw.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub looked: Option<u64>,
    /// A mark for each thing it saw then.
    #[serde(default)]
    pub seen: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running: Option<Running>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_review: Option<Review>,
    /// Looks, and the ones among them for which a model was asked.
    #[serde(default)]
    pub looks: u64,
    #[serde(default)]
    pub runs: u64,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub cost: f64,
    #[serde(default)]
    pub fails: u32,
    /// The newest runs, oldest first.
    #[serde(default)]
    pub log: VecDeque<Run>,
}

/// A report on its way to the conversation with Director.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outgoing {
    pub job: String,
    pub title: String,
    pub at: u64,
    pub report: Report,
    /// The phone has rung for it.
    #[serde(default)]
    pub told: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Book {
    /// The number of the last job made, so that no two ever share an id.
    pub last: u64,
    pub jobs: Vec<Job>,
    pub outgoing: Vec<Outgoing>,
}

/// What a caller wants a job to be. Absent fields stay as they are.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Wish {
    pub title: Option<String>,
    pub task: Option<String>,
    pub schedule: Option<Schedule>,
    pub watch: Option<Watch>,
}

pub fn file(state_dir: &Path) -> PathBuf {
    state_dir.join("director").join("jobs.json")
}

/// The jobs, as they stand.
///
/// # Errors
///
/// The file is there and cannot be read. It is left alone: an empty list saved
/// over it would end every job without a word.
pub fn read(state_dir: &Path) -> Result<Book, String> {
    let bytes = match fs::read(file(state_dir)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Book::default()),
        Err(error) => return Err(format!("Director's jobs could not be read: {error}")),
    };
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("Director's jobs could not be read: {error}"))
}

/// Change the jobs, and save them if `change` goes through.
///
/// # Errors
///
/// What `change` said, or why nothing was saved.
pub fn update<T>(
    state_dir: &Path,
    change: impl FnOnce(&mut Book) -> Result<T, String>,
) -> Result<T, String> {
    let _one_at_a_time = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    let mut book = read(state_dir)?;
    let result = change(&mut book)?;
    let file = file(state_dir);
    let save = || -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir)?;
        }
        write_private_atomic(&file, &serde_json::to_vec_pretty(&book)?)
    };
    save().map_err(|error| format!("That could not be saved: {error}"))?;
    Ok(result)
}

/// `ms` since the epoch, on this computer's clock.
pub fn local(ms: u64) -> ZonedDateTime {
    let at = i64::try_from(ms).ok();
    let at = at.and_then(|ms| Timestamp::from_millisecond(ms).ok());
    at.unwrap_or(Timestamp::UNIX_EPOCH)
        .to_zoned_datetime(TimeZone::system())
}

fn millis(at: &ZonedDateTime) -> u64 {
    u64::try_from(at.timestamp().as_millisecond()).unwrap_or(0)
}

impl Book {
    /// # Errors
    ///
    /// There is no such job.
    pub fn job(&mut self, id: &str) -> Result<&mut Job, String> {
        self.jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or_else(|| format!("There is no job {id}."))
    }

    /// The jobs that are not removed.
    pub fn kept(&self) -> impl Iterator<Item = &Job> {
        self.jobs.iter().filter(|job| job.state != State::Removed)
    }

    /// A new job. One that repeats after so many minutes looks at once, which
    /// also shows whoever asked for it that it works.
    ///
    /// # Errors
    ///
    /// A sentence saying what is wrong with it.
    pub fn create(&mut self, wish: Wish, quote: String, now: u64) -> Result<Job, String> {
        self.jobs
            .retain(|job| job.state != State::Removed || now < job.next + KEEP_REMOVED_MS);
        if self.kept().count() >= MOST_JOBS {
            return Err(format!(
                "There are {MOST_JOBS} jobs already. Remove one first."
            ));
        }
        let mut job = Job {
            id: format!("j{}", self.last + 1),
            title: String::new(),
            task: String::new(),
            quote,
            schedule: Schedule::default(),
            watch: Watch::default(),
            shift: None,
            state: State::Active,
            why: String::new(),
            made: now,
            next: now,
            asked: false,
            looked: None,
            seen: BTreeMap::new(),
            running: None,
            last_review: None,
            looks: 0,
            runs: 0,
            tokens: 0,
            cost: 0.0,
            fails: 0,
            log: VecDeque::new(),
        };
        if wish.schedule.is_none() {
            return Err("Say when: `every` so many minutes, or `at` a time of day.".into());
        }
        job.apply(wish, now)?;
        if job.schedule.every.is_some() && job.schedule.open(&local(now)) {
            job.next = now;
        }
        self.last += 1;
        self.jobs.push(job.clone());
        Ok(job)
    }

    /// The job that is due first, and when. `None`: not until one is made.
    pub fn next(&self) -> Option<(u64, &Job)> {
        self.jobs
            .iter()
            .filter(|job| job.running.is_none())
            .filter_map(|job| match (job.asked, job.state) {
                (true, State::Active | State::Paused) => Some((0, job)),
                (false, State::Active) => Some((job.next, job)),
                _ => None,
            })
            .min_by_key(|(at, _)| *at)
    }
}

impl Job {
    /// # Errors
    ///
    /// A sentence saying what is wrong with it.
    pub fn apply(&mut self, wish: Wish, now: u64) -> Result<(), String> {
        if let Some(title) = wish.title {
            self.title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        }
        if let Some(task) = wish.task {
            self.task = task.trim().to_owned();
        }
        if self.title.is_empty() || self.title.chars().count() > TITLE_CHARS {
            return Err(format!(
                "Give the job a title, {TITLE_CHARS} characters at most."
            ));
        }
        if self.task.is_empty() || self.task.chars().count() > TASK_CHARS {
            return Err(format!(
                "Say in `task` what to do each time, in {TASK_CHARS} characters at most."
            ));
        }
        if let Some(watch) = wish.watch
            && watch != self.watch
        {
            self.watch = watch.checked()?;
            self.seen.clear();
            self.looked = None;
        }
        if let Some(schedule) = wish.schedule {
            self.schedule = schedule.checked()?;
            self.reschedule(now);
        }
        Ok(())
    }

    /// Set when it is due after `now`.
    pub fn reschedule(&mut self, now: u64) {
        match self.schedule.next(&local(now)) {
            Some(next) => self.next = millis(&next),
            None => self.pause("It is never due."),
        }
    }

    pub fn pause(&mut self, why: &str) {
        self.state = State::Paused;
        self.why = why.to_owned();
    }

    pub fn resume(&mut self, now: u64) {
        self.state = State::Active;
        self.why.clear();
        self.fails = 0;
        self.reschedule(now);
    }

    /// It looked, and nothing that it watches had changed.
    pub fn nothing_new(&mut self, seen: BTreeMap<String, String>, now: u64) {
        self.looks += 1;
        self.asked = false;
        self.seen = seen;
        self.looked = Some(now);
        self.reschedule(now);
    }

    /// A run begins, for what was new in the look before it.
    pub fn begin(&mut self, session: String, seen: BTreeMap<String, String>, now: u64) {
        self.looks += 1;
        self.asked = false;
        self.running = Some(Running {
            session,
            started: now,
            sent: None,
            seen,
            report: None,
        });
        if self.state == State::Active {
            self.reschedule(now);
        }
    }

    /// A comparison counts as usage, but must not mark anything seen, move
    /// the next scheduled look or reset a streak of failed real runs.
    pub(crate) fn record(&mut self, run: Run) {
        self.runs += 1;
        self.tokens += run.tokens;
        self.cost += run.cost;
        while self.log.len() >= LOG {
            self.log.pop_front();
        }
        self.log.push_back(run);
    }

    /// The run is over. What it reported has to be sent on by the caller.
    pub fn over(&mut self, run: Run) -> Option<Report> {
        let running = self.running.take()?;
        let failed = run.outcome == Outcome::Failed;
        if failed {
            // It has not seen what it was to look at, so the next one does.
            self.fails += 1;
            if self.fails >= TRIES {
                self.pause(&run.text);
            }
        } else if run.outcome != Outcome::Stopped {
            self.fails = 0;
            // A review uses one-time references to the messages it saw. Never
            // carry the paths forward to the next brief.
            if !matches!(self.watch, Watch::Review | Watch::Dream) {
                self.seen = running.seen;
            }
            self.looked = Some(running.started);
        }
        let tell = run.outcome == Outcome::Told;
        self.record(run);
        let report = running.report.filter(|_| tell);
        if report.as_ref().is_some_and(|report| report.finished) {
            self.pause("Finished");
        }
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> ZonedDateTime {
        format!("{text}[Australia/Melbourne]").parse().unwrap()
    }

    fn every(minutes: u32) -> Schedule {
        Schedule {
            every: Some(minutes),
            ..Schedule::default()
        }
    }

    fn next(schedule: Schedule, now: &str) -> String {
        let schedule = schedule.checked().unwrap();
        let next = schedule.next(&at(now)).unwrap();
        next.strftime("%a %d %H:%M").to_string()
    }

    #[test]
    fn a_job_is_due_after_so_many_minutes_and_only_in_its_hours() {
        // 25 December 2026 is a Friday.
        assert_eq!(next(every(30), "2026-12-25T14:10"), "Fri 25 14:40");
        let office = Schedule {
            from: Some("9".into()),
            to: Some("18:00".into()),
            days: vec![5, 1, 2, 3, 4, 1],
            ..every(30)
        };
        assert_eq!(next(office.clone(), "2026-12-25T17:10"), "Fri 25 17:40");
        assert_eq!(next(office.clone(), "2026-12-25T17:40"), "Mon 28 09:00");
        assert_eq!(
            office.checked().unwrap().label(),
            "Every 30 min, 09:00–18:00, weekdays"
        );
        let night = Schedule {
            from: Some("22:00".into()),
            to: Some("06:00".into()),
            ..every(60)
        };
        assert_eq!(next(night.clone(), "2026-12-25T23:30"), "Sat 26 00:30");
        assert_eq!(next(night, "2026-12-26T05:30"), "Sat 26 22:00");
        let sunday = Schedule {
            days: vec![7],
            ..every(120)
        };
        assert_eq!(next(sunday, "2026-12-25T10:00"), "Sun 27 00:00");
    }

    #[test]
    fn a_time_of_day_is_the_clock_on_the_wall() {
        let morning = Schedule {
            at: vec!["17:00".into(), "8:00".into()],
            days: vec![1, 2, 3, 4, 5],
            ..Schedule::default()
        };
        assert_eq!(next(morning.clone(), "2026-12-25T07:59"), "Fri 25 08:00");
        assert_eq!(next(morning.clone(), "2026-12-25T08:00"), "Fri 25 17:00");
        assert_eq!(next(morning.clone(), "2026-12-25T17:00"), "Mon 28 08:00");
        assert_eq!(morning.checked().unwrap().label(), "Weekdays 08:00, 17:00");
        // The clock goes from 02:00 to 03:00 on 4 October: half past two is not skipped.
        let skipped = Schedule {
            at: vec!["02:30".into()],
            ..Schedule::default()
        };
        assert_eq!(next(skipped.clone(), "2026-10-03T12:00"), "Sun 04 03:30");
        assert_eq!(next(skipped, "2026-10-04T12:00"), "Mon 05 02:30");
    }

    #[test]
    fn a_schedule_that_makes_no_sense_is_refused() {
        let wrong = |schedule: Schedule| schedule.checked().unwrap_err();
        assert!(wrong(Schedule::default()).contains("either"));
        assert!(wrong(every(1)).contains("every 5 minutes"));
        let times = |at: &str| Schedule {
            at: vec![at.into()],
            ..Schedule::default()
        };
        assert!(wrong(times("25:00")).contains("not a time"));
        assert!(wrong(times("morning")).contains("not a time"));
        let half = Schedule {
            from: Some("09:00".into()),
            ..every(30)
        };
        assert!(wrong(half).contains("go together"));
        let eighth = Schedule {
            days: vec![8],
            ..every(30)
        };
        assert!(wrong(eighth).contains("Monday"));
    }

    fn wish(schedule: Schedule) -> Wish {
        Wish {
            title: Some("Check  running chats".into()),
            task: Some("Say which need steering.".into()),
            schedule: Some(schedule),
            watch: Some(Watch::Chats(Vec::new())),
        }
    }

    fn run(outcome: Outcome) -> Run {
        Run {
            at: 5,
            outcome,
            text: "Signed out".into(),
            tokens: 100,
            cost: 0.01,
        }
    }

    fn start(job: &mut Job, report: Option<Report>) {
        job.running = Some(Running {
            session: "/run.jsonl".into(),
            started: 7,
            sent: None,
            seen: BTreeMap::from([("a".into(), "2".into())]),
            report,
        });
    }

    #[test]
    fn what_a_failed_run_was_to_look_at_is_looked_at_again() {
        let mut book = Book::default();
        let now = 1_798_000_000_000;
        let made = book.create(wish(every(30)), String::new(), now).unwrap();
        assert_eq!(
            (made.id.as_str(), made.next),
            ("j1", now),
            "it looks at once"
        );
        assert_eq!(made.title, "Check running chats");
        let job = book.job("j1").unwrap();
        for tries in 1..=TRIES {
            start(job, None);
            assert_eq!(job.over(run(Outcome::Failed)), None);
            assert!(job.seen.is_empty(), "nothing counts as seen");
            assert_eq!(job.state == State::Paused, tries == TRIES);
        }
        assert_eq!(job.why, "Signed out");
        job.resume(now);
        assert_eq!(
            (job.state, job.fails, job.why.as_str()),
            (State::Active, 0, "")
        );
        start(job, None);
        job.over(run(Outcome::Quiet));
        assert_eq!(job.seen["a"], "2");
        assert_eq!((job.looked, job.runs, job.tokens), (Some(7), 4, 400));
    }

    #[test]
    fn a_job_that_says_it_is_done_stops() {
        let mut book = Book::default();
        let now = 1_798_000_000_000;
        book.create(wish(every(10)), String::new(), now).unwrap();
        let job = book.job("j1").unwrap();
        let report = Report {
            text: "The build is through.".into(),
            finished: true,
            ..Report::default()
        };
        start(job, Some(report.clone()));
        assert_eq!(job.over(run(Outcome::Told)), Some(report));
        assert_eq!((job.state, job.why.as_str()), (State::Paused, "Finished"));
        assert!(book.next().is_none(), "nothing is due");
        book.job("j1").unwrap().asked = true;
        assert!(book.next().is_some(), "unless somebody asks");
    }

    #[test]
    fn a_file_that_cannot_be_read_is_not_written_over() {
        let dir = std::env::temp_dir().join(format!("pulse-jobs-{}", std::process::id()));
        fs::create_dir_all(dir.join("director")).unwrap();
        let made = update(&dir, |book| book.create(wish(every(30)), "q".into(), 1)).unwrap();
        assert_eq!(read(&dir).unwrap().jobs, [made]);
        fs::write(file(&dir), "{ torn").unwrap();
        assert!(update(&dir, |book| book.create(wish(every(30)), "q".into(), 1)).is_err());
        assert_eq!(fs::read_to_string(file(&dir)).unwrap(), "{ torn");
        fs::remove_dir_all(dir).unwrap();
    }
}
