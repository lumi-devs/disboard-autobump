use crate::config::Config;
use crate::discord::{BumpError, DiscordClient, DiscordMessage};
use crate::scheduler::{calculate_cooldown, format_duration};
use crate::state::{StateStore, now_epoch_ms};
use crate::webhook::{self, COLOR_ERROR, COLOR_INFO, COLOR_SUCCESS, Notification};
use crate::{log_error, log_info, log_warn};
use rand::RngExt;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

const BASE_RETRY: Duration = Duration::from_secs(15);
const MAX_RETRY: Duration = Duration::from_secs(15 * 60);
const COOLDOWN_BUFFER: Duration = Duration::from_secs(60);
const RESUME_MIN_DELAY: Duration = Duration::from_secs(2);

const COOLDOWN_MARKER: &str = "please wait another";
const PROMO_MARKER: &str = "**bump sooner with disboard pro.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum RunnerStatus {
    Running,
    Paused,
    Stopped,
}

pub struct BumpRunner {
    cfg: Config,
    client: Arc<DiscordClient>,
    http: reqwest::Client,
    store: Arc<StateStore>,
    status: watch::Sender<RunnerStatus>,
}

impl BumpRunner {
    pub fn new(
        cfg: Config,
        client: Arc<DiscordClient>,
        http: reqwest::Client,
        store: Arc<StateStore>,
    ) -> Arc<Self> {
        let (status, _) = watch::channel(RunnerStatus::Stopped);

        Arc::new(Self {
            cfg,
            client,
            http,
            store,
            status,
        })
    }

    pub fn start(self: &Arc<Self>) {
        if *self.status.borrow() != RunnerStatus::Stopped {
            return;
        }
        self.status.send_replace(RunnerStatus::Running);

        log_info!(
            "starting per-channel autobump scheduler channels={:?}",
            self.cfg.channel_ids
        );

        for channel_id in &self.cfg.channel_ids {
            let runner = Arc::clone(self);
            let channel = channel_id.clone();
            let status = self.status.subscribe();
            tokio::spawn(async move {
                runner.channel_loop(channel, status).await;
            });
        }
    }

    pub fn pause(&self) {
        if *self.status.borrow() != RunnerStatus::Running {
            return;
        }
        self.status.send_replace(RunnerStatus::Paused);
        log_warn!("paused bump timers while Discord Gateway is disconnected");
    }

    pub fn resume(&self) {
        if *self.status.borrow() != RunnerStatus::Paused {
            return;
        }
        self.status.send_replace(RunnerStatus::Running);
        log_info!("resuming per-channel bump timers after Gateway reconnect");
    }

    pub fn stop(&self) {
        if *self.status.borrow() == RunnerStatus::Stopped {
            return;
        }
        self.status.send_replace(RunnerStatus::Stopped);
    }

    async fn channel_loop(
        self: Arc<Self>,
        channel_id: String,
        mut status: watch::Receiver<RunnerStatus>,
    ) {
        let mut failures = 0u32;
        let now = now_epoch_ms();
        let mut next_delay = match self.store.get_next_bump_ms(&channel_id) {
            Some(saved_ms) if saved_ms > now => {
                let delay = Duration::from_millis(saved_ms - now);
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
                let current = *status.borrow_and_update();
                match current {
                    RunnerStatus::Stopped => return,
                    RunnerStatus::Paused => {
                        if status.changed().await.is_err() {
                            return;
                        }
                    }
                    RunnerStatus::Running => {
                        let now = now_epoch_ms();
                        if now >= target_ms {
                            break;
                        }
                        let wait = Duration::from_millis(target_ms - now);
                        tokio::select! {
                            _ = tokio::time::sleep(wait) => break,
                            changed = status.changed() => {
                                if changed.is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }

            if *status.borrow() != RunnerStatus::Running {
                continue;
            }

            match self.bump_once(&channel_id, &mut failures).await {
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

    async fn bump_once(&self, channel_id: &str, failures: &mut u32) -> BumpOutcome {
        if !self.client.is_connected() {
            return BumpOutcome::Paused;
        }

        match self
            .client
            .trigger_bump(channel_id, &self.cfg.disboard_bot_id)
            .await
        {
            Ok((channel_name, message)) => {
                *failures = 0;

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
                *failures = failures.saturating_add(1);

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
    let lower = reply.to_ascii_lowercase();
    let start = lower.find(COOLDOWN_MARKER)? + COOLDOWN_MARKER.len();
    let rest = reply.get(start..)?.trim_start();
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let minutes: u64 = rest.get(..digits)?.parse().ok()?;
    if !rest
        .get(digits..)?
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("minute")
    {
        return None;
    }
    (minutes > 0).then_some(minutes)
}

fn strip_promo(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    if let Some(pos) = lower.find(PROMO_MARKER)
        && let Some(newline) = text[..pos].rfind('\n')
        && text[newline + 1..pos].trim().is_empty()
    {
        return text[..newline].trim().to_string();
    }
    text.trim().to_string()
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

    #[test]
    fn parses_messy_cooldown_text() {
        assert_eq!(
            parse_cooldown_minutes("PLEASE WAIT ANOTHER\n  12  MINUTES"),
            Some(12)
        );
        assert_eq!(
            parse_cooldown_minutes("Please wait another 7 seconds"),
            None
        );
        assert_eq!(parse_cooldown_minutes("Please wait another minutes"), None);
    }
}
