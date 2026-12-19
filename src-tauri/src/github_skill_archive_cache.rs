//! Process-local cache shared by preview and installation, including separate Github clients.
use super::check_cancel;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, VecDeque},
    sync::{atomic::AtomicBool, Arc, Weak},
    time::{Duration, Instant},
};

struct Entry<T> {
    key: String,
    value: Arc<T>,
    weight: usize,
    expires: Instant,
}

pub(super) struct Cache<T> {
    ttl: Duration,
    budget: usize,
    entries: Mutex<VecDeque<Entry<T>>>,
    loading: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl<T> Cache<T> {
    pub(super) fn new(ttl: Duration, budget: usize) -> Self {
        Self {
            ttl,
            budget,
            entries: Mutex::new(VecDeque::new()),
            loading: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn get(&self, key: &str) -> Option<Arc<T>> {
        let mut entries = self.entries.lock();
        let now = Instant::now();
        entries.retain(|e| e.expires > now);
        let pos = entries.iter().position(|e| e.key == key)?;
        let entry = entries.remove(pos)?;
        let value = Arc::clone(&entry.value);
        entries.push_back(entry);
        Some(value)
    }

    pub(super) fn invalidate(&self, value: &Arc<T>) {
        self.entries
            .lock()
            .retain(|e| !Arc::ptr_eq(&e.value, value));
    }

    pub(super) fn get_or_load(
        &self,
        key: String,
        cancel: &AtomicBool,
        load: impl FnOnce() -> Result<(T, usize), String>,
    ) -> Result<Arc<T>, String> {
        check_cancel(cancel)?;
        if let Some(value) = self.get(&key) {
            return Ok(value);
        }
        // Only serialize requests for the same key. Weak gates disappear after
        // the last waiter, including when the first request fails or is cancelled.
        let gate = {
            let mut loading = self.loading.lock();
            loading.retain(|_, gate| gate.strong_count() > 0);
            let slot = loading.entry(key.clone()).or_default();
            slot.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Mutex::new(()));
                *slot = Arc::downgrade(&gate);
                gate
            })
        };
        let _guard = loop {
            check_cancel(cancel)?;
            if let Some(guard) = gate.try_lock_for(Duration::from_millis(100)) {
                break guard;
            }
        };
        check_cancel(cancel)?;
        if let Some(value) = self.get(&key) {
            return Ok(value);
        }
        let (value, weight) = load()?;
        check_cancel(cancel)?;
        let value = Arc::new(value);
        if weight <= self.budget {
            let mut entries = self.entries.lock();
            let mut used: usize = entries.iter().map(|e| e.weight).sum();
            while entries.len() >= 32 || used > self.budget - weight {
                if let Some(oldest) = entries.pop_front() {
                    used -= oldest.weight;
                }
            }
            entries.push_back(Entry {
                key,
                value: Arc::clone(&value),
                weight,
                expires: Instant::now() + self.ttl,
            });
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn least_recently_used_entries_expire_and_failed_loads_can_retry() {
        let cache = Cache::new(Duration::from_secs(60), 3);
        let cancel = AtomicBool::new(false);
        let put = |key: &str, weight| {
            cache
                .get_or_load(key.into(), &cancel, || Ok(((), weight)))
                .unwrap()
        };
        let a = put("a", 1);
        put("b", 2);
        assert!(Arc::ptr_eq(&a, &cache.get("a").unwrap()));
        assert!(cache
            .get_or_load("c".into(), &cancel, || Err("failed".into()))
            .is_err());
        put("c", 2);
        assert!(cache.get("b").is_none());
        assert!(cache.get("a").is_some());
        assert!(cache.get("c").is_some());
        let expired = Cache::new(Duration::ZERO, 1);
        expired
            .get_or_load("a".into(), &cancel, || Ok(((), 1)))
            .unwrap();
        assert!(expired.get("a").is_none());
    }

    #[test]
    fn concurrent_misses_share_one_load_without_blocking_other_keys() {
        let cache = Cache::new(Duration::from_secs(60), 3);
        let cancel = AtomicBool::new(false);
        let start = std::sync::Barrier::new(2);
        let load = || {
            start.wait();
            cache
                .get_or_load("a".into(), &cancel, || {
                    cache.get_or_load("b".into(), &cancel, || Ok(((), 1)))?;
                    Ok(((), 1))
                })
                .unwrap()
        };
        std::thread::scope(|scope| {
            let first = scope.spawn(load);
            let second = load();
            assert!(Arc::ptr_eq(&first.join().unwrap(), &second));
        });
    }
}
