//! What a computer has left for one more agent.
//!
//! Director started chats on a laptop whose memory was full and learnt of it from the
//! chats that died. An agent takes a few hundred megabytes and one of a fixed number of
//! places, so both can be said beforehand.

use crate::omp::child::ChildManager;
use serde::{Deserialize, Serialize};
use std::fmt::Write as _;

const GB: u64 = 1 << 30;
/// What an agent takes with its tools, as a rule.
const AGENT: u64 = 400 << 20;
/// What stays free for everything else that runs there.
const SPARE: u64 = GB;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Room {
    /// Agents at work, and how many there may be at once.
    pub busy: usize,
    pub limit: usize,
    /// Memory in bytes: all of it, and what a program can still get.
    pub memory: u64,
    pub free: u64,
    /// Programs that want a processor, over the last minute. Windows has no such number.
    pub load: Option<f64>,
    pub processors: usize,
}

impl Room {
    pub fn now(children: &ChildManager) -> Self {
        let mut system = sysinfo::System::new();
        system.refresh_memory();
        let (busy, limit) = children.at_work();
        Self {
            busy,
            limit,
            memory: system.total_memory(),
            free: system.available_memory(),
            load: (!cfg!(windows)).then(|| sysinfo::System::load_average().one),
            processors: std::thread::available_parallelism().map_or(1, usize::from),
        }
    }

    fn places(&self) -> usize {
        self.limit.saturating_sub(self.busy)
    }

    /// How many more agents can start.
    pub fn more(&self) -> usize {
        let fit = self.free.saturating_sub(SPARE) / AGENT;
        self.places()
            .min(usize::try_from(fit).unwrap_or(usize::MAX))
    }

    /// Why none can.
    pub fn full(&self) -> Option<String> {
        if self.places() == 0 {
            return Some(match self.limit {
                1 => "the one agent that may run is at work".to_owned(),
                limit => format!("all {limit} agents that may run at once are at work"),
            });
        }
        (self.more() == 0).then(|| format!("only {} of its memory is free", gb(self.free)))
    }

    pub fn told(&self) -> String {
        let mut told = format!(
            "{} of at most {} agents at work, and {}. {} of {} memory free",
            self.busy,
            self.limit,
            match self.full() {
                None => format!("{} more can start", self.more()),
                Some(why) => format!("NO MORE CAN START, because {why}"),
            },
            gb(self.free),
            gb(self.memory),
        );
        if let Some(load) = self.load {
            let _ = write!(told, ", load {load:.0} on {} processors", self.processors);
        }
        told
    }
}

fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / GB as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_scarcer_of_places_and_memory_decides() {
        let mut room = Room {
            busy: 5,
            limit: 13,
            memory: 32 * GB,
            free: 12 * GB,
            load: Some(23.6),
            processors: 16,
        };
        assert_eq!((room.more(), room.full()), (8, None));
        assert_eq!(
            room.told(),
            "5 of at most 13 agents at work, and 8 more can start. \
             12.0 GB of 32.0 GB memory free, load 24 on 16 processors"
        );
        room.free = 2 * GB;
        assert_eq!(room.more(), 2);
        room.free = GB + AGENT / 2;
        assert!(
            room.told()
                .contains("NO MORE CAN START, because only 1.2 GB")
        );
        (room.busy, room.free) = (14, 12 * GB);
        assert_eq!(
            room.full().as_deref(),
            Some("all 13 agents that may run at once are at work")
        );
    }
}
