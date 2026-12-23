use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use super::Outcome;

const KEEP: usize = 64;

#[derive(Default)]
struct Book {
    cells: HashMap<String, Arc<OnceLock<Outcome>>>,
    order: VecDeque<String>,
}

#[derive(Default)]
pub struct Calls {
    book: Mutex<Book>,
}

impl Calls {
    pub fn once(&self, call_id: &str, work: impl FnOnce() -> Outcome) -> Outcome {
        let cell = {
            let mut book = self.book.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cell) = book.cells.get(call_id) {
                cell.clone()
            } else {
                let cell = Arc::new(OnceLock::new());
                book.cells.insert(call_id.to_string(), cell.clone());
                book.order.push_back(call_id.to_string());
                while book.order.len() > KEEP {
                    if let Some(old) = book.order.pop_front() {
                        book.cells.remove(&old);
                    }
                }
                cell
            }
        };
        cell.get_or_init(work).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn the_same_call_runs_once() {
        let calls = Calls::default();
        let runs = AtomicUsize::new(0);
        let work = || {
            runs.fetch_add(1, Ordering::SeqCst);
            Outcome::ok(json!(1))
        };
        let first = calls.once("a", work);
        let second = calls.once("a", || Outcome::fail("again"));
        assert_eq!(first, second);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn different_calls_are_independent() {
        let calls = Calls::default();
        assert!(calls.once("a", || Outcome::ok(json!(1))).success);
        assert!(!calls.once("b", || Outcome::fail("no")).success);
    }

    #[test]
    fn concurrent_callers_share_one_run() {
        let calls = Arc::new(Calls::default());
        let runs = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let calls = calls.clone();
                let runs = runs.clone();
                std::thread::spawn(move || {
                    calls.once("x", || {
                        runs.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(30));
                        Outcome::ok(json!("done"))
                    })
                })
            })
            .collect();
        for handle in handles {
            assert_eq!(handle.join().unwrap().data.unwrap(), json!("done"));
        }
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn old_calls_are_forgotten() {
        let calls = Calls::default();
        for i in 0..=KEEP {
            calls.once(&i.to_string(), || Outcome::ok(json!(i)));
        }
        let again = calls.once("0", || Outcome::fail("rerun"));
        assert!(!again.success);
    }
}
