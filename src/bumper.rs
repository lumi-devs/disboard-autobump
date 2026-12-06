use crate::config::Config;
use crate::discord::{BumpError, DiscordClient, DiscordMessage};
use crate::scheduler::{calculate_cooldown, format_duration};
use crate::state::{now_epoch_ms, StateStore};
use crate::webhook::{self, Notification, COLOR_ERROR, COLOR_INFO, COLOR_SUCCESS};
use rand::Rng;
use regex::Regex;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const BASE_RETRY: Duration = Duration::from_secs(15);
const MAX_RETRY: Duration = Duration::from_secs(15 * 60);
const COOLDOWN_BUFFER: Duration = Duration::from_secs(60);
const RESUME_MIN_DELAY: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq, Eq)]
enum RunnerStatus {
    Running,
    Paused,
    Stopped,
}

struct ChannelSlot {
    failures: u32,
    notify: Arc<Notify>,
}

pub struct BumpRunner {
    cfg: Config,
    client: Arc<DiscordClient>,
    http: reqwest::Client,
    store: Arc<StateStore>,
    status: Mutex<RunnerStatus>,
    slots: Mutex<HashMap<String, ChannelSlot>>,
}

impl BumpRunner {
    pub fn new(
        cfg: Config,
        client: Arc<DiscordClient>,
        http: reqwest::Client,
        store: Arc<StateStore>,
    ) -> Arc<Self> {
        let mut slots = HashMap::with_capacity(cfg.channel_ids.len());
        for id in &cfg.channel_ids {
            slots.insert(
                id.clone(),
                ChannelSlot {
                    failures: 0,
                    notify: Arc::new(Notify::new()),
                },
            );
        }

        Arc::new(Self {
            cfg,
            client,
            http,
            store,
            status: Mutex::new(RunnerStatus::Stopped),
            slots: Mutex::new(slots),
        })
    }

    pub fn start(self: &Arc<Self>) {
        {
            let mut st = self.status.lock().unwrap();
            if *st != RunnerStatus::Stopped {
                return;
            }
            *st = RunnerStatus::Running;
        }

        println!(
            "[INFO] starting per-channel autobump scheduler channels={:?}",
            self.cfg.channel_ids
        );

        for channel_id in &self.cfg.channel_ids {
            let runner = Arc::clone(self);
            let cid = channel_id.clone();
            tokio::spawn(async move {
                runner.channel_loop(cid).await;
            });
        }
    }

    pub fn pause(&self) {
        let mut st = self.status.lock().unwrap();
        if *st != RunnerStatus::Running {
            return;
        }
        *st = RunnerStatus::Paused;
        println!("[WARN] paused bump timers while Discord Gateway is disconnected");
        for slot in self.slots.lock().unwrap().values() {
            slot.notify.notify_one();
        }
    }

    pub fn resume(&self) {
        let mut st = self.status.lock().unwrap();
        if *st != RunnerStatus::Paused {
            return;
        }
        *st = RunnerStatus::Running;
        println!("[INFO] resuming per-channel bump timers after Gateway reconnect");
        for slot in self.slots.lock().unwrap().values() {
            slot.notify.notify_one();
        }
    }

    pub fn stop(&self) {
        let mut st = self.status.lock().unwrap();
        *st = RunnerStatus::Stopped;
        for slot in self.slots.lock().unwrap().values() {
            slot.notify.notify_one();
        }
    }

    async fn channel_loop(self: Arc<Self>, channel_id: String) {
        let notify = self
            .slots
            .lock()
            .unwrap()
            .get(&channel_id)
            .unwrap()
            .notify
            .clone();

        let mut next_delay = if let Some(saved_ms) = self.store.get_next_bump_ms(&channel_id) {
            let now = now_epoch_ms();
            if saved_ms > now {
                let d = Duration::from_millis(saved_ms - now);
                println!(
                    "[INFO] restored active cooldown channel={channel_id} in={}",
                    format_duration(d)
                );
                d
            } else {
                Duration::ZERO
            }
        } else {
            Duration::ZERO
        };

        loop {
            let target_ms = now_epoch_ms().saturating_add(next_delay.as_millis() as u64);
            // Wait until target_ms while running, or wait while paused
            loop {
                let current_status = *self.status.lock().unwrap();
                match current_status {
                    RunnerStatus::Stopped => return,
                    RunnerStatus::Paused => {
                        notify.notified().await;
                    }
                    RunnerStatus::Running => {
                        let now = now_epoch_ms();
                        if now >= target_ms {
                            break;
                        }
                        let wait = Duration::from_millis(target_ms - now);
                        tokio::select! {
                            _ = tokio::time::sleep(wait) => break,
                            _ = notify.notified() => {}
                        }
                    }
                }
            }

            if *self.status.lock().unwrap() != RunnerStatus::Running {
                continue;
            }

            match self.bump_once(&channel_id).await {
                BumpOutcome::Paused => {
                    next_delay = RESUME_MIN_DELAY;
                }
                BumpOutcome::Next(delay) => {
                    next_delay = delay;
                    let next_at = now_epoch_ms().saturating_add(delay.as_millis() as u64);
                    self.store.set_next_bump_ms(&channel_id, next_at);
                    println!(
                        "[INFO] next bump scheduled channel={channel_id} in={}",
                        format_duration(delay)
                    );
                }
            }
        }
    }

    async fn bump_once(&self, channel_id: &str) -> BumpOutcome {
        if !self.client.is_connected() {
            return BumpOutcome::Paused;
        }

        match self
            .client
            .trigger_bump(channel_id, &self.cfg.disboard_bot_id)
            .await
        {
            Ok((channel_name, msg)) => {
                if let Some(slot) = self.slots.lock().unwrap().get_mut(channel_id) {
                    slot.failures = 0;
                }
                let reply = extract_disboard_reply(msg.as_ref());
                if let Some(wait_min) = parse_cooldown_minutes(&reply) {
                    let delay = Duration::from_secs(wait_min * 60) + COOLDOWN_BUFFER;
                    println!(
                        "[WARN] disboard bump is on cooldown channel={channel_id} name={channel_name} wait_minutes={wait_min}"
                    );
                    let desc = format!(
                        "Disboard reported a cooldown in <#{channel_id}> ({wait_min}m remaining)."
                    );
                    webhook::send(
                        &self.http,
                        self.cfg.webhook_url.as_deref(),
                        Notification {
                            title: "Disboard Bump On Cooldown",
                            description: &desc,
                            color: COLOR_INFO,
                        },
                    )
                    .await;
                    return BumpOutcome::Next(delay);
                }

                let delay = calculate_cooldown(
                    self.cfg.cooldown_min,
                    self.cfg.cooldown_max,
                    self.cfg.cooldown_fixed,
                    &mut || rand::thread_rng().gen::<f64>(),
                );
                println!("[INFO] bump command sent successfully channel={channel_id} name={channel_name}");
                let desc = format!("Triggered `/bump` in <#{channel_id}>.");
                webhook::send(
                    &self.http,
                    self.cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Disboard Bump Sent",
                        description: &desc,
                        color: COLOR_SUCCESS,
                    },
                )
                .await;
                BumpOutcome::Next(delay)
            }
            Err(BumpError::Disconnected) => BumpOutcome::Paused,
            Err(err) => {
                let failures = {
                    let mut slots = self.slots.lock().unwrap();
                    if let Some(slot) = slots.get_mut(channel_id) {
                        slot.failures = slot.failures.saturating_add(1);
                        slot.failures
                    } else {
                        1
                    }
                };

                let delay = if let BumpError::RateLimited(d) = err {
                    d
                } else {
                    let mult = 1u64 << failures.saturating_sub(1).min(10);
                    BASE_RETRY.saturating_mul(mult as u32).min(MAX_RETRY)
                };
                eprintln!("[ERROR] error executing /bump channel={channel_id}: {err}");
                let desc = format!("Failed to trigger `/bump` in <#{channel_id}>: {err}");
                webhook::send(
                    &self.http,
                    self.cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Disboard Bump Failed",
                        description: &desc,
                        color: COLOR_ERROR,
                    },
                )
                .await;
                BumpOutcome::Next(delay)
            }
        }
    }
}

enum BumpOutcome {
    Paused,
    Next(Duration),
}

pub fn extract_disboard_reply(msg: Option<&DiscordMessage>) -> String {
    let Some(m) = msg else {
        return String::new();
    };
    let mut parts = Vec::new();
    let content = strip_promo(&m.content);
    if !content.is_empty() {
        parts.push(content);
    }
    for e in &m.embeds {
        let desc = strip_promo(&e.description);
        if !desc.is_empty() {
            parts.push(desc);
        } else if !e.title.trim().is_empty() {
            parts.push(e.title.trim().to_string());
        }
    }
    parts.join(" — ")
}

pub fn parse_cooldown_minutes(reply: &str) -> Option<u64> {
    let re = Regex::new(r"(?i)please wait another\s+(\d+)\s+minute").ok()?;
    let caps = re.captures(reply)?;
    let mins: u64 = caps.get(1)?.as_str().parse().ok()?;
    (mins > 0).then_some(mins)
}

fn strip_promo(s: &str) -> String {
    let re = Regex::new(r"(?i)\n\s*\*\*Bump sooner with DISBOARD Pro\.").unwrap();
    let trimmed = re.split(s).next().unwrap_or(s).trim().to_string();
    trimmed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discord::{DiscordAuthor, DiscordEmbed};

    #[test]
    fn extracts_and_parses_cooldown_without_promo() {
        let msg = DiscordMessage {
            channel_id: "123".into(),
            nonce: None,
            content: String::new(),
            embeds: vec![DiscordEmbed {
                title: "DISBOARD".into(),
                description: "Please wait another 96 minutes until the server can be bumped\n\n**Bump sooner with DISBOARD Pro.**\nPromo".into(),
            }],
            author: DiscordAuthor { id: "302050872383242240".into() },
        };
        let reply = extract_disboard_reply(Some(&msg));
        assert_eq!(
            reply,
            "Please wait another 96 minutes until the server can be bumped"
        );
        assert_eq!(parse_cooldown_minutes(&reply), Some(96));
    }
}
