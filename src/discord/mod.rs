mod gateway;
mod rest;

use crate::state::now_epoch_ms;
use rand::RngExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot, watch};

pub(super) const DISCORD_EPOCH_MS: u64 = 1_420_070_400_000;
const REPLY_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone)]
pub struct Presence {
    pub status: String,
    pub custom_status: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DiscordEmbed {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DiscordMessage {
    #[serde(default)]
    pub id: String,
    pub channel_id: String,
    #[serde(default)]
    pub nonce: Option<Value>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub embeds: Vec<DiscordEmbed>,
    pub author: DiscordAuthor,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DiscordAuthor {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DiscordUser {
    pub id: String,
    pub username: String,
}

#[derive(Debug, Clone)]
pub enum GatewayEvent {
    Ready(DiscordUser),
    Resumed,
    HeartbeatAck,
    Disconnected,
    FatalError { code: u16, reason: String },
}

#[derive(Debug)]
pub enum BumpError {
    Disconnected,
    RateLimited(Duration),
    Other(String),
}

impl std::fmt::Display for BumpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Disconnected => write!(f, "discord gateway is not connected"),
            Self::RateLimited(delay) => {
                write!(f, "discord rate limited (retry after {}s)", delay.as_secs())
            }
            Self::Other(message) => write!(f, "{message}"),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct ChannelInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub guild_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct AppCommand {
    pub id: String,
    pub application_id: String,
    pub version: String,
    pub name: String,
    #[serde(default)]
    pub name_default: String,
    #[serde(rename = "type", default)]
    pub cmd_type: u8,
}

#[derive(Clone)]
pub(super) struct CachedCommand {
    pub app_id: String,
    pub cmd: AppCommand,
}

pub(super) struct Waiter {
    pub id: u64,
    pub nonce: String,
    pub channel_id: String,
    pub author_id: String,
    /// Unix epoch milliseconds at registration, used to ignore older messages.
    pub created_ms: u64,
    pub tx: oneshot::Sender<DiscordMessage>,
}

pub(super) struct SharedState {
    pub connected: bool,
    pub session_id: Option<String>,
    pub resume_url: Option<String>,
    pub seq: Option<u64>,
    pub ack_received: bool,
    pub channel_cache: HashMap<String, ChannelInfo>,
    pub cmd_cache: HashMap<String, CachedCommand>,
    pub waiters: Vec<Waiter>,
    pub next_waiter_id: u64,
}

pub struct DiscordClient {
    pub(super) token: String,
    pub(super) presence: Presence,
    pub(super) http: reqwest::Client,
    pub(super) state: Arc<Mutex<SharedState>>,
}

impl DiscordClient {
    pub fn new(token: String, presence: Presence, http: reqwest::Client) -> Self {
        Self {
            token,
            presence,
            http,
            state: Arc::new(Mutex::new(SharedState {
                connected: false,
                session_id: None,
                resume_url: None,
                seq: None,
                ack_received: true,
                channel_cache: HashMap::new(),
                cmd_cache: HashMap::new(),
                waiters: Vec::new(),
                next_waiter_id: 1,
            })),
        }
    }

    pub fn is_connected(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.connected && state.session_id.is_some()
    }

    pub async fn run(
        &self,
        event_tx: mpsc::UnboundedSender<GatewayEvent>,
        shutdown: watch::Receiver<bool>,
    ) {
        gateway::run(self, event_tx, shutdown).await;
    }

    pub async fn trigger_bump(
        &self,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<(String, Option<DiscordMessage>), BumpError> {
        let session_id = {
            let state = self.state.lock().unwrap();
            if !state.connected {
                return Err(BumpError::Disconnected);
            }
            state.session_id.clone().ok_or(BumpError::Disconnected)?
        };

        let channel = rest::get_channel(self, channel_id).await?;
        let command = rest::find_bump_command(self, channel_id, &channel.guild_id, bot_id).await?;

        let nonce = generate_nonce();
        let (waiter_id, rx) = self.register_waiter(&nonce, channel_id, bot_id);

        if let Err(err) = rest::post_interaction(
            self,
            &session_id,
            channel_id,
            &channel.guild_id,
            &command,
            &nonce,
        )
        .await
        {
            self.remove_waiter(waiter_id);
            return Err(err);
        }

        let reply = tokio::time::timeout(REPLY_TIMEOUT, rx)
            .await
            .ok()
            .and_then(Result::ok);
        self.remove_waiter(waiter_id);
        Ok((channel.name, reply))
    }

    pub(super) fn presence_payload(&self) -> Value {
        let status = if self.presence.status.is_empty() {
            "invisible"
        } else {
            &self.presence.status
        };
        let activities = match &self.presence.custom_status {
            Some(custom) if !custom.is_empty() => {
                json!([{ "name": "Custom Status", "type": 4, "state": custom }])
            }
            _ => json!([]),
        };
        json!({
            "status": status,
            "since": 0,
            "activities": activities,
            "afk": status == "idle"
        })
    }

    fn register_waiter(
        &self,
        nonce: &str,
        channel_id: &str,
        author_id: &str,
    ) -> (u64, oneshot::Receiver<DiscordMessage>) {
        let (tx, rx) = oneshot::channel();
        let mut state = self.state.lock().unwrap();
        let id = state.next_waiter_id;
        state.next_waiter_id += 1;
        state.waiters.push(Waiter {
            id,
            nonce: nonce.to_string(),
            channel_id: channel_id.to_string(),
            author_id: author_id.to_string(),
            created_ms: now_epoch_ms(),
            tx,
        });
        (id, rx)
    }

    fn remove_waiter(&self, id: u64) {
        self.state.lock().unwrap().waiters.retain(|w| w.id != id);
    }
}

fn generate_nonce() -> String {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let timestamp = now_ms.saturating_sub(DISCORD_EPOCH_MS);
    let random_bits = rand::rng().random_range(0u64..4096);
    ((timestamp << 22) | random_bits).to_string()
}
