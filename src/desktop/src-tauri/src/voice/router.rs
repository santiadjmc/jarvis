use std::time::Duration;

use crate::hotkey::{HotkeyEvent, Phase, HOLD_THRESHOLD};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PressAction {
    Toggle,
    BeginTalk,
    EndTalk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Armed {
    No,
    After(Duration),
}

#[derive(Debug)]
pub struct SummonRouter {
    ptt: bool,
    pressed: bool,
    talking: bool,
    generation: u64,
}

impl SummonRouter {
    pub fn new(ptt: bool) -> Self {
        Self {
            ptt,
            pressed: false,
            talking: false,
            generation: 0,
        }
    }

    pub fn set_ptt(&mut self, ptt: bool) {
        self.ptt = ptt;
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn on_event(&mut self, event: &HotkeyEvent) -> (Option<PressAction>, Armed) {
        match event.phase {
            Phase::Down => {
                if self.pressed {
                    return (None, Armed::No);
                }
                self.pressed = true;
                self.generation += 1;
                if self.ptt {
                    (None, Armed::After(HOLD_THRESHOLD))
                } else {
                    (Some(PressAction::Toggle), Armed::No)
                }
            }
            Phase::Up => {
                if !self.pressed {
                    return (None, Armed::No);
                }
                self.pressed = false;
                self.generation += 1;
                if self.talking {
                    self.talking = false;
                    (Some(PressAction::EndTalk), Armed::No)
                } else if self.ptt {
                    (Some(PressAction::Toggle), Armed::No)
                } else {
                    (None, Armed::No)
                }
            }
        }
    }

    pub fn on_timer(&mut self, generation: u64) -> Option<PressAction> {
        if !self.ptt || !self.pressed || self.talking || generation != self.generation {
            return None;
        }
        self.talking = true;
        Some(PressAction::BeginTalk)
    }
}

#[derive(Debug, Default)]
pub struct TalkRouter {
    pressed: bool,
}

impl TalkRouter {
    pub fn on_event(&mut self, event: &HotkeyEvent) -> Option<PressAction> {
        match event.phase {
            Phase::Down if !self.pressed => {
                self.pressed = true;
                Some(PressAction::BeginTalk)
            }
            Phase::Up if self.pressed => {
                self.pressed = false;
                Some(PressAction::EndTalk)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hotkey::PressKind;

    fn down() -> HotkeyEvent {
        HotkeyEvent {
            phase: Phase::Down,
            held_ms: 0,
            kind: None,
        }
    }

    fn up(ms: u64) -> HotkeyEvent {
        HotkeyEvent {
            phase: Phase::Up,
            held_ms: ms,
            kind: Some(if ms >= 350 {
                PressKind::Hold
            } else {
                PressKind::Tap
            }),
        }
    }

    #[test]
    fn without_push_to_talk_the_press_toggles_straight_away() {
        let mut router = SummonRouter::new(false);
        assert_eq!(
            router.on_event(&down()),
            (Some(PressAction::Toggle), Armed::No)
        );
        assert_eq!(router.on_event(&up(900)), (None, Armed::No));
        assert_eq!(router.on_timer(router.generation()), None);
    }

    #[test]
    fn a_tap_toggles_on_release() {
        let mut router = SummonRouter::new(true);
        let (action, armed) = router.on_event(&down());
        assert_eq!(action, None);
        assert_eq!(armed, Armed::After(HOLD_THRESHOLD));
        assert_eq!(
            router.on_event(&up(120)),
            (Some(PressAction::Toggle), Armed::No)
        );
    }

    #[test]
    fn a_hold_starts_talking_at_the_threshold_and_sends_on_release() {
        let mut router = SummonRouter::new(true);
        router.on_event(&down());
        let generation = router.generation();
        assert_eq!(router.on_timer(generation), Some(PressAction::BeginTalk));
        assert_eq!(router.on_timer(generation), None);
        assert_eq!(
            router.on_event(&up(1800)),
            (Some(PressAction::EndTalk), Armed::No)
        );
    }

    #[test]
    fn a_late_timer_from_a_released_press_does_nothing() {
        let mut router = SummonRouter::new(true);
        router.on_event(&down());
        let stale = router.generation();
        router.on_event(&up(100));
        assert_eq!(router.on_timer(stale), None);
        router.on_event(&down());
        assert_eq!(router.on_timer(stale), None);
        assert_eq!(
            router.on_timer(router.generation()),
            Some(PressAction::BeginTalk)
        );
    }

    #[test]
    fn repeated_down_events_are_ignored() {
        let mut router = SummonRouter::new(true);
        router.on_event(&down());
        assert_eq!(router.on_event(&down()), (None, Armed::No));
        assert_eq!(router.on_event(&up(10)).0, Some(PressAction::Toggle));
        assert_eq!(router.on_event(&up(10)), (None, Armed::No));
    }

    #[test]
    fn switching_modes_applies_to_the_next_press() {
        let mut router = SummonRouter::new(false);
        router.set_ptt(true);
        assert_eq!(router.on_event(&down()).0, None);
        router.on_event(&up(50));
        router.set_ptt(false);
        assert_eq!(router.on_event(&down()).0, Some(PressAction::Toggle));
    }

    #[test]
    fn the_dedicated_shortcut_talks_while_held() {
        let mut router = TalkRouter::default();
        assert_eq!(router.on_event(&down()), Some(PressAction::BeginTalk));
        assert_eq!(router.on_event(&down()), None);
        assert_eq!(router.on_event(&up(30)), Some(PressAction::EndTalk));
        assert_eq!(router.on_event(&up(30)), None);
    }
}
