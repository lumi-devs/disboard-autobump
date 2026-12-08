use serde::Deserialize;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use url::Url;

pub const DEFAULT_DISBOARD_BOT_ID: &str = "302050872383242240";

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub token: String,
    pub channel_ids: Vec<String>,
    pub cooldown_min: f64,
    pub cooldown_max: f64,
    pub cooldown_fixed: f64,
    pub disboard_bot_id: String,
    pub webhook_url: Option<String>,
    pub log_level: String,
    pub status: String,
    pub custom_status: Option<String>,
    pub state_file: String,
    pub health_file: String,
}

#[derive(Debug, Default, Deserialize)]
struct FileConfig {
    token: Option<String>,
    channel_ids: Option<serde_json::Value>,
    cooldown: Option<f64>,
    cooldown_min: Option<f64>,
    cooldown_max: Option<f64>,
    disboard_bot_id: Option<String>,
    webhook_url: Option<String>,
    log_level: Option<String>,
    status: Option<String>,
    custom_status: Option<String>,
}

impl Config {
    pub fn load(
        config_path: Option<&str>,
        getenv: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        let path = config_path
            .map(String::from)
            .or_else(|| non_empty(getenv("CONFIG_PATH")))
            .unwrap_or_else(|| "config/config.json".to_string());

        let file = if Path::new(&path).exists() {
            let raw = fs::read_to_string(&path).map_err(|e| format!("read {path}: {e}"))?;
            serde_json::from_str::<FileConfig>(&raw).map_err(|e| format!("parse {path}: {e}"))?
        } else {
            FileConfig::default()
        };

        let token = non_empty(getenv("DISCORD_TOKEN"))
            .or_else(|| non_empty(file.token.clone()))
            .ok_or_else(|| "DISCORD_TOKEN is required".to_string())?;
        if token == "PUT YOUR TOKEN HERE" {
            return Err("Replace the placeholder token with your actual Discord token".into());
        }

        let (cooldown_min, cooldown_max, cooldown_fixed) = resolve_cooldowns(&getenv, &file)?;
        let channel_ids = resolve_channel_ids(getenv("CHANNEL_IDS"), file.channel_ids)?;

        let disboard_bot_id = non_empty(getenv("DISBOARD_BOT_ID"))
            .or_else(|| non_empty(file.disboard_bot_id))
            .unwrap_or_else(|| DEFAULT_DISBOARD_BOT_ID.into());
        if !is_snowflake(&disboard_bot_id) {
            return Err(format!(
                "Invalid DISBOARD_BOT_ID snowflake: {disboard_bot_id}"
            ));
        }

        let log_level = normalize_log_level(
            &non_empty(getenv("LOG_LEVEL"))
                .or_else(|| non_empty(file.log_level))
                .unwrap_or_else(|| "info".into()),
        )?;

        let webhook_url = non_empty(getenv("WEBHOOK_URL")).or_else(|| non_empty(file.webhook_url));
        if let Some(ref u) = webhook_url {
            let parsed =
                Url::parse(u).map_err(|_| "WEBHOOK_URL must be a valid URL".to_string())?;
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return Err("WEBHOOK_URL must use http or https".into());
            }
        }

        let status = normalize_status(
            &non_empty(getenv("STATUS"))
                .or_else(|| non_empty(file.status))
                .unwrap_or_else(|| "invisible".into()),
        )?;

        let custom_status =
            non_empty(getenv("CUSTOM_STATUS")).or_else(|| non_empty(file.custom_status));
        if let Some(ref cs) = custom_status
            && cs.chars().count() > 128
        {
            return Err("CUSTOM_STATUS must be at most 128 characters".into());
        }

        Ok(Self {
            token,
            channel_ids,
            cooldown_min,
            cooldown_max,
            cooldown_fixed,
            disboard_bot_id,
            webhook_url,
            log_level,
            status,
            custom_status,
            state_file: non_empty(getenv("STATE_FILE"))
                .unwrap_or_else(|| "/tmp/autobump-state.json".into()),
            health_file: non_empty(getenv("HEALTH_FILE"))
                .unwrap_or_else(|| "/tmp/autobump-healthy".into()),
        })
    }
}

fn non_empty(val: Option<String>) -> Option<String> {
    val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn split_csv(s: &str) -> Vec<String> {
    s.split(',')
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

fn resolve_channel_ids(
    env_val: Option<String>,
    file_val: Option<serde_json::Value>,
) -> Result<Vec<String>, String> {
    let ids = if let Some(s) = non_empty(env_val) {
        split_csv(&s)
    } else if let Some(v) = file_val {
        match v {
            serde_json::Value::Array(arr) => arr
                .into_iter()
                .filter_map(|item| match item {
                    serde_json::Value::String(s) => Some(s.trim().to_string()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .filter(|s| !s.is_empty())
                .collect(),
            serde_json::Value::String(s) => split_csv(&s),
            serde_json::Value::Number(n) => vec![n.to_string()],
            _ => vec![],
        }
    } else {
        vec![]
    };

    if ids.is_empty() {
        return Err("CHANNEL_IDS is required".into());
    }

    let mut seen = HashSet::with_capacity(ids.len());
    let ids: Vec<String> = ids
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .collect();

    for id in &ids {
        if !is_snowflake(id) {
            return Err(format!("Invalid Discord channel snowflake: {id}"));
        }
    }
    Ok(ids)
}

fn is_snowflake(value: &str) -> bool {
    (17..=20).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn resolve_cooldowns(
    getenv: &impl Fn(&str) -> Option<String>,
    file: &FileConfig,
) -> Result<(f64, f64, f64), String> {
    let fixed = env_or_file_f64(getenv("COOLDOWN"), file.cooldown, "COOLDOWN")?;
    let mut min_h = env_or_file_f64(getenv("COOLDOWN_MIN"), file.cooldown_min, "COOLDOWN_MIN")?;
    let mut max_h = env_or_file_f64(getenv("COOLDOWN_MAX"), file.cooldown_max, "COOLDOWN_MAX")?;

    if fixed == 0.0 && min_h == 0.0 && max_h == 0.0 {
        return Ok((2.0, 5.0, 0.0));
    }
    if min_h > 0.0 && max_h == 0.0 {
        max_h = min_h;
    } else if max_h > 0.0 && min_h == 0.0 {
        min_h = max_h;
    }
    if min_h > 0.0 && max_h > 0.0 && min_h > max_h {
        return Err("cooldown_min must be <= cooldown_max".into());
    }
    Ok((min_h, max_h, fixed))
}

fn env_or_file_f64(
    env_val: Option<String>,
    file_val: Option<f64>,
    name: &str,
) -> Result<f64, String> {
    if let Some(s) = non_empty(env_val) {
        let v: f64 = s
            .parse()
            .map_err(|_| format!("{name} must be a positive number, got {s:?}"))?;
        if !v.is_finite() || v <= 0.0 {
            return Err(format!("{name} must be a positive number, got {s:?}"));
        }
        return Ok(v);
    }
    if let Some(v) = file_val {
        if !v.is_finite() || v <= 0.0 {
            return Err(format!("{name} must be a positive number"));
        }
        return Ok(v);
    }
    Ok(0.0)
}

fn normalize_status(raw: &str) -> Result<String, String> {
    match raw.trim().to_lowercase().as_str() {
        "online" | "idle" | "dnd" | "invisible" => Ok(raw.trim().to_lowercase()),
        "offline" => Ok("invisible".into()),
        other => Err(format!("Invalid STATUS: {other:?}")),
    }
}

fn normalize_log_level(raw: &str) -> Result<String, String> {
    match raw.trim().to_lowercase().as_str() {
        "error" => Ok("error".into()),
        "warn" | "warning" => Ok("warn".into()),
        "info" => Ok("info".into()),
        "debug" | "trace" => Ok("debug".into()),
        other => Err(format!("Invalid LOG_LEVEL: {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_map(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    #[test]
    fn loads_defaults_from_env() {
        let cfg = Config::load(
            Some("/nonexistent/config.json"),
            env_map(&[
                ("DISCORD_TOKEN", "valid.tok"),
                ("CHANNEL_IDS", "1267037237242232832"),
            ]),
        )
        .unwrap();
        assert_eq!(cfg.status, "invisible");
        assert_eq!(cfg.cooldown_min, 2.0);
        assert_eq!(cfg.cooldown_max, 5.0);
    }

    #[test]
    fn normalizes_offline_and_custom_status() {
        let cfg = Config::load(
            Some("/nonexistent/config.json"),
            env_map(&[
                ("DISCORD_TOKEN", "valid.tok"),
                ("CHANNEL_IDS", "1267037237242232832, 987654321098765432"),
                ("STATUS", "OFFLINE"),
                ("CUSTOM_STATUS", "  chilling  "),
            ]),
        )
        .unwrap();
        assert_eq!(cfg.status, "invisible");
        assert_eq!(cfg.custom_status.as_deref(), Some("chilling"));
        assert_eq!(cfg.channel_ids.len(), 2);
    }

    #[test]
    fn deduplicates_channel_ids() {
        let cfg = Config::load(
            Some("/nonexistent/config.json"),
            env_map(&[
                ("DISCORD_TOKEN", "valid.tok"),
                (
                    "CHANNEL_IDS",
                    "1267037237242232832,1267037237242232832,987654321098765432",
                ),
            ]),
        )
        .unwrap();
        assert_eq!(
            cfg.channel_ids,
            vec![
                "1267037237242232832".to_string(),
                "987654321098765432".to_string()
            ]
        );
    }

    #[test]
    fn normalizes_log_levels() {
        let cfg = Config::load(
            Some("/nonexistent/config.json"),
            env_map(&[
                ("DISCORD_TOKEN", "valid.tok"),
                ("CHANNEL_IDS", "1267037237242232832"),
                ("LOG_LEVEL", "WARNING"),
            ]),
        )
        .unwrap();
        assert_eq!(cfg.log_level, "warn");
    }

    #[test]
    fn rejects_invalid_configs() {
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[("CHANNEL_IDS", "1267037237242232832")])
            )
            .is_err()
        );
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[
                    ("DISCORD_TOKEN", "PUT YOUR TOKEN HERE"),
                    ("CHANNEL_IDS", "1267037237242232832")
                ])
            )
            .is_err()
        );
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[("DISCORD_TOKEN", "tok"), ("CHANNEL_IDS", "bad")])
            )
            .is_err()
        );
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[
                    ("DISCORD_TOKEN", "tok"),
                    ("CHANNEL_IDS", "1267037237242232832"),
                    ("COOLDOWN_MIN", "5"),
                    ("COOLDOWN_MAX", "2")
                ])
            )
            .is_err()
        );
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[
                    ("DISCORD_TOKEN", "tok"),
                    ("CHANNEL_IDS", "1267037237242232832"),
                    ("LOG_LEVEL", "loud")
                ])
            )
            .is_err()
        );
        assert!(
            Config::load(
                Some("/nonexistent"),
                env_map(&[
                    ("DISCORD_TOKEN", "tok"),
                    ("CHANNEL_IDS", "1267037237242232832"),
                    ("DISBOARD_BOT_ID", "not-a-snowflake")
                ])
            )
            .is_err()
        );
    }
}
