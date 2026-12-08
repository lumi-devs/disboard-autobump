use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

struct Inner {
    path: String,
    data: HashMap<String, u64>,
}

/// Small JSON-backed store of the next bump time per channel.
///
/// Writes are serialized under the same lock as the in-memory map, so two
/// channel loops cannot lose each other's updates by racing on a temp file.
pub struct StateStore {
    inner: Mutex<Inner>,
}

impl StateStore {
    pub fn load(path: &str) -> Self {
        let data = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, u64>>(&raw).ok())
            .unwrap_or_default();

        Self {
            inner: Mutex::new(Inner {
                path: path.to_string(),
                data,
            }),
        }
    }

    pub fn get_next_bump_ms(&self, channel_id: &str) -> Option<u64> {
        self.inner
            .lock()
            .ok()?
            .data
            .get(channel_id)
            .copied()
            .filter(|&ms| ms > 0)
    }

    pub fn set_next_bump_ms(&self, channel_id: &str, epoch_ms: u64) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        inner.data.insert(channel_id.to_string(), epoch_ms);

        let Ok(payload) = serde_json::to_vec(&inner.data) else {
            return;
        };
        if let Some(parent) = Path::new(&inner.path).parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(&inner.path, payload);
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_state_file(name: &str) -> String {
        let path = std::env::temp_dir().join(format!(
            "disboard-autobump-{name}-{}-{}.json",
            std::process::id(),
            now_epoch_ms()
        ));
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn persists_and_reloads_next_bump() {
        let path = temp_state_file("persist");
        let store = StateStore::load(&path);
        store.set_next_bump_ms("123", 456);

        let reloaded = StateStore::load(&path);
        assert_eq!(reloaded.get_next_bump_ms("123"), Some(456));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn ignores_missing_and_zero_values() {
        let path = temp_state_file("zero");
        let store = StateStore::load(&path);
        assert_eq!(store.get_next_bump_ms("missing"), None);
        store.set_next_bump_ms("zero", 0);
        assert_eq!(store.get_next_bump_ms("zero"), None);
        let _ = fs::remove_file(path);
    }
}
