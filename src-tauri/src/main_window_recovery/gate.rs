use std::time::{Duration, Instant};

/// A burst of WebView2 notifications represents one outage. If the recovered
/// UI immediately dies again, leave recovery under explicit user control.
#[derive(Default)]
pub(super) struct Gate {
    running: bool,
    reveal: bool,
    last_attempt: Option<Instant>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Decision {
    Start,
    Busy,
    Cooldown,
}

impl Gate {
    pub(super) fn begin(&mut self, now: Instant) -> Decision {
        if self.running {
            return Decision::Busy;
        }
        self.running = true;
        if self
            .last_attempt
            .is_some_and(|t| now.duration_since(t) < Duration::from_secs(60))
        {
            return Decision::Cooldown;
        }
        self.last_attempt = Some(now);
        Decision::Start
    }

    pub(super) fn defer_reveal(&mut self) -> bool {
        self.reveal = self.running;
        self.running
    }

    pub(super) fn finish(&mut self) -> bool {
        self.running = false;
        std::mem::take(&mut self.reveal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn coalesces_duplicate_exits_and_never_loops_on_a_crashing_startup() {
        let mut gate = Gate::default();
        let now = Instant::now();
        assert_eq!(gate.begin(now), Decision::Start);
        assert_eq!(gate.begin(now), Decision::Busy);
        assert!(!gate.finish());
        assert_eq!(
            gate.begin(now + Duration::from_secs(30)),
            Decision::Cooldown
        );
        assert_eq!(gate.begin(now + Duration::from_secs(31)), Decision::Busy);
        assert!(!gate.finish());
        assert_eq!(gate.begin(now + Duration::from_secs(61)), Decision::Start);
    }

    #[test]
    fn a_tray_click_during_recovery_is_not_lost_or_repeated() {
        let mut gate = Gate::default();
        assert!(!gate.defer_reveal());
        let now = Instant::now();
        gate.begin(now);
        assert!(gate.defer_reveal());
        assert!(gate.defer_reveal());
        assert!(gate.finish());
        assert!(!gate.defer_reveal());
        gate.begin(now + Duration::from_secs(61));
        assert!(!gate.finish());
    }
}
