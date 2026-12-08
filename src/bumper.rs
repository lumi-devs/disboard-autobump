use crate::config::Config;
use crate::discord::{BumpError, DiscordClient, DiscordMessage};
use crate::scheduler::{calculate_cooldown, format_duration};
use crate::state::{StateStore, now_epoch_ms};
use crate::webhook::{self, COLOR_ERROR, COLOR_INFO, COLOR_SUCCESS, Notification};
use crate::{log_error, log_info, log_warn};
use rand::RngExt;
use regex::Regex;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const BASE_RETRY: Duration = Duration::from_secs(15);
const MAX_RETRY: Duration = Duration::from_secs(15 * 60);
const COOLDOWN_BUFFER: Duration = Duration::from_secs(60);
const RESUME_MIN_DELAY: Duration = Duration::from_secs(2);

static COOLDOWN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)please wait another\s+(\d+)\s+minute").expect("valid cooldown regex")
});
static PROMO_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\n\s*\*\*Bump sooner with DISBOARD Pro\.").expect("valid promo regex")
});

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
            let mut status = self.status.lock().unwrap();
            if *status != RunnerStatus::Stopped {
                return;
            }
            *status = RunnerStatus::Running;
        }

        log_info!(
            "starting per-channel autobump scheduler channels={:?}",
            self.cfg.channel_ids
        );

        for channel_id in &self.cfg.channel_ids {
            let runner = Arc::clone(self);
            let channel = channel_id.clone();
            tokio::spawn(async move {
                runner.channel_loop(channel).await;
            });
        }
    }

    pub fn pause(&self) {
        let mut status = self.status.lock().unwrap();
        if *status != RunnerStatus::Running {
            return;
        }
        *status = RunnerStatus::Paused;
        log_warn!("paused bump timers while Discord Gateway is disconnected");
        for slot in self.slots.lock().unwrap().values() {
            slot.notify.notify_one();
        }
    }

    pub fn resume(&self) {
        let mut status = self.status.lock().unwrap();
        if *status != RunnerStatus::Paused {
            return;
        }
        *status = RunnerStatus::Running;
        log_info!("resuming per-channel bump timers after Gateway reconnect");
        for slot in self.slots.lock().unwrap().values() {
            slot.notify.notify_one();
        }
    }

    pub fn stop(&self) {
        let mut status = self.status.lock().unwrap();
        if *status == RunnerStatus::Stopped {
            return;
        }
        *status = RunnerStatus::Stopped;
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
            .expect("channel slot exists")
            .notify
            .clone();

        let mut next_delay = match self.store.get_next_bump_ms(&channel_id) {
            Some(saved_ms) if saved_ms > now_epoch_ms() => {
                let delay = Duration::from_millis(saved_ms - now_epoch_ms());
                log_info!(
                    "restored active cooldown channel={channel_id} in={}",
                    format_duration(delay)
                );
                delay
            }
            _ => Duration::ZERO,
        };

        loop {
            let target_ms = now_epoch_ms().saturating_add(next_delay.as_millis() as u64);

            loop {
                let status = *self.status.lock().unwrap();
                match status {
                    RunnerStatus::Stopped => return,
                    RunnerStatus::Paused => notify.notified().await,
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
                BumpOutcome::Paused => next_delay = RESUME_MIN_DELAY,
                BumpOutcome::Next(delay) => {
                    next_delay = delay;
                    let next_at = now_epoch_ms().saturating_add(delay.as_millis() as u64);
                    self.store.set_next_bump_ms(&channel_id, next_at);
                    log_info!(
                        "next bump scheduled channel={channel_id} in={}",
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
            Ok((channel_name, message)) => {
                if let Some(slot) = self.slots.lock().unwrap().get_mut(channel_id) {
                    slot.failures = 0;
                }

                let reply = extract_disboard_reply(message.as_ref());
                if let Some(wait_minutes) = parse_cooldown_minutes(&reply) {
                    let delay = Duration::from_secs(wait_minutes * 60) + COOLDOWN_BUFFER;
                    log_warn!(
                        "disboard bump is on cooldown channel={channel_id} name={channel_name} wait_minutes={wait_minutes}"
                    );
                    let description = format!(
                        "Disboard reported a cooldown in <#{channel_id}> ({wait_minutes}m remaining)."
                    );
                    webhook::send(
                        &self.http,
                        self.cfg.webhook_url.as_deref(),
                        Notification {
                            title: "Disboard Bump On Cooldown",
                            description: &description,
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
                    &mut || rand::rng().random_range(0.0..1.0),
                );
                log_info!(
                    "bump command sent successfully channel={channel_id} name={channel_name}"
                );
                let description = format!("Triggered `/bump` in <#{channel_id}>.");
                webhook::send(
                    &self.http,
                    self.cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Disboard Bump Sent",
                        description: &description,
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
                    match slots.get_mut(channel_id) {
                        Some(slot) => {
                            slot.failures = slot.failures.saturating_add(1);
                            slot.failures
                        }
                        None => 1,
                    }
                };

                let delay = match err {
                    BumpError::RateLimited(delay) => delay,
                    _ => {
                        let multiplier = 1u64 << failures.saturating_sub(1).min(10);
                        BASE_RETRY.saturating_mul(multiplier as u32).min(MAX_RETRY)
                    }
                };
                log_error!("error executing /bump channel={channel_id}: {err}");
                let description = format!("Failed to trigger `/bump` in <#{channel_id}>: {err}");
                webhook::send(
                    &self.http,
                    self.cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Disboard Bump Failed",
                        description: &description,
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

pub fn extract_disboard_reply(message: Option<&DiscordMessage>) -> String {
    let Some(message) = message else {
        return String::new();
    };

    let mut parts = Vec::new();
    let content = strip_promo(&message.content);
    if !content.is_empty() {
        parts.push(content);
    }
    for embed in &message.embeds {
        let description = strip_promo(&embed.description);
        if !description.is_empty() {
            parts.push(description);
        } else if !embed.title.trim().is_empty() {
            parts.push(embed.title.trim().to_string());
        }
    }
    parts.join(" — ")
}

pub fn parse_cooldown_minutes(reply: &str) -> Option<u64> {
    let captures = COOLDOWN_RE.captures(reply)?;
    let minutes: u64 = captures.get(1)?.as_str().parse().ok()?;
    (minutes > 0).then_some(minutes)
}

fn strip_promo(text: &str) -> String {
    PROMO_RE
        .split(text)
        .next()
        .unwrap_or(text)
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discord::{DiscordAuthor, DiscordEmbed};

    #[test]
    fn extracts_and_parses_cooldown_without_promo() {
        let message = DiscordMessage {
            id: "175928847299117063".into(),
            channel_id: "123".into(),
            nonce: None,
            content: String::new(),
            embeds: vec![DiscordEmbed {
                title: "DISBOARD".into(),
                description: "Please wait another 96 minutes until the server can be bumped\n\n**Bump sooner with DISBOARD Pro.**\nPromo".into(),
            }],
            author: DiscordAuthor {
                id: "302050872383242240".into(),
            },
        };
        let reply = extract_disboard_reply(Some(&message));
        assert_eq!(
            reply,
            "Please wait another 96 minutes until the server can be bumped"
        );
        assert_eq!(parse_cooldown_minutes(&reply), Some(96));
    }

    #[test]
    fn ignores_non_positive_cooldowns() {
        assert_eq!(
            parse_cooldown_minutes("Please wait another 0 minutes"),
            None
        );
        assert_eq!(parse_cooldown_minutes("no cooldown here"), None);
    }
}
