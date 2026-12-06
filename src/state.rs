use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct StateStore {
    path: String,
    data: Mutex<HashMap<String, u64>>,
}

impl StateStore {
    pub fn load(path: &str) -> Self {
        let data = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, u64>>(&raw).ok())
            .unwrap_or_default();

        Self {
            path: path.to_string(),
            data: Mutex::new(data),
        }
    }

    pub fn get_next_bump_ms(&self, channel_id: &str) -> Option<u64> {
        self.data
            .lock()
            .ok()?
            .get(channel_id)
            .copied()
            .filter(|&ms| ms > 0)
    }

    pub fn set_next_bump_ms(&self, channel_id: &str, epoch_ms: u64) {
        let payload = {
            let Ok(mut guard) = self.data.lock() else {
                return;
            };
            guard.insert(channel_id.to_string(), epoch_ms);
            serde_json::to_vec(&*guard).ok()
        };

        if let Some(bytes) = payload {
            if let Some(parent) = Path::new(&self.path).parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&self.path, bytes);
        }
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
