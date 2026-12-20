#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Backoff {
    pub initial_ms: u64,
    pub max_ms: u64,
    pub factor: f64,
    pub jitter: f64,
}

impl Default for Backoff {
    fn default() -> Self {
        Self {
            initial_ms: 500,
            max_ms: 15_000,
            factor: 2.0,
            jitter: 0.2,
        }
    }
}

impl Backoff {
    pub fn delay_ms(&self, attempt: u32, random: f64) -> u64 {
        let exponent = attempt.saturating_sub(1) as i32;
        let base = (self.initial_ms as f64 * self.factor.powi(exponent)).min(self.max_ms as f64);
        let spread = base * self.jitter;
        let value = base - spread + random.clamp(0.0, 1.0) * spread * 2.0;
        value.round().max(0.0) as u64
    }

    pub fn next_delay_ms(&self, attempt: u32) -> u64 {
        self.delay_ms(attempt, fastrand::f64())
    }
}

pub const LOCKOUT_WAIT_MS: u64 = 60_000;
pub const RATE_LIMIT_WAIT_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    Stop,
    RetryAfter(u64),
    Retry,
}

pub fn classify_close(code: u16) -> CloseAction {
    match code {
        4001 | 4003 => CloseAction::Stop,
        4002 => CloseAction::RetryAfter(LOCKOUT_WAIT_MS),
        4008 => CloseAction::RetryAfter(RATE_LIMIT_WAIT_MS),
        _ => CloseAction::Retry,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delays_grow_exponentially_and_cap() {
        let backoff = Backoff {
            jitter: 0.0,
            ..Backoff::default()
        };
        let delays: Vec<u64> = (1..=8).map(|a| backoff.delay_ms(a, 0.5)).collect();
        assert_eq!(
            delays,
            vec![500, 1000, 2000, 4000, 8000, 15000, 15000, 15000]
        );
    }

    #[test]
    fn jitter_stays_within_the_configured_spread() {
        let backoff = Backoff::default();
        assert_eq!(backoff.delay_ms(1, 0.0), 400);
        assert_eq!(backoff.delay_ms(1, 0.5), 500);
        assert_eq!(backoff.delay_ms(1, 1.0), 600);
        assert_eq!(backoff.delay_ms(10, 0.0), 12000);
        assert_eq!(backoff.delay_ms(10, 1.0), 18000);
        for attempt in 1..20 {
            let value = backoff.next_delay_ms(attempt);
            assert!(value <= 18000);
        }
    }

    #[test]
    fn attempt_zero_is_treated_like_the_first_attempt() {
        let backoff = Backoff {
            jitter: 0.0,
            ..Backoff::default()
        };
        assert_eq!(backoff.delay_ms(0, 0.5), 500);
    }

    #[test]
    fn credential_failures_are_permanent() {
        assert_eq!(classify_close(4001), CloseAction::Stop);
        assert_eq!(classify_close(4003), CloseAction::Stop);
    }

    #[test]
    fn lockout_and_flood_closes_wait_before_retrying() {
        assert_eq!(classify_close(4002), CloseAction::RetryAfter(60_000));
        assert_eq!(classify_close(4008), CloseAction::RetryAfter(10_000));
    }

    #[test]
    fn everything_else_retries() {
        for code in [1000, 1001, 1006, 1011, 1012, 4000] {
            assert_eq!(classify_close(code), CloseAction::Retry);
        }
    }
}
