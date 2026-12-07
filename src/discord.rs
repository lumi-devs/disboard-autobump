use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use reqwest::multipart;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const API_BASE: &str = "https://discord.com/api/v10";
const DEFAULT_GW: &str = "wss://gateway.discord.gg/?v=10&encoding=json";
const DISCORD_EPOCH_MS: u64 = 1_420_070_400_000;
const REPLY_TIMEOUT: Duration = Duration::from_secs(12);
const USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
            Self::RateLimited(d) => {
                write!(f, "discord rate limited (retry after {}s)", d.as_secs())
            }
            Self::Other(s) => write!(f, "{s}"),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct ChannelInfo {
    #[serde(default)]
    name: String,
    #[serde(default)]
    guild_id: String,
}

#[derive(Debug, Clone, Deserialize)]
struct AppCommand {
    id: String,
    application_id: String,
    version: String,
    name: String,
    #[serde(default)]
    name_default: String,
    #[serde(rename = "type", default)]
    cmd_type: u8,
}

#[derive(Debug, Deserialize)]
struct CommandIndexResp {
    #[serde(default)]
    applications: Vec<AppEntry>,
    #[serde(default)]
    application_commands: Vec<AppCommand>,
}

#[derive(Debug, Deserialize)]
struct AppEntry {
    id: String,
    #[serde(default)]
    bot_id: String,
}

#[derive(Clone)]
struct CachedCommand {
    app_id: String,
    cmd: AppCommand,
}

struct Waiter {
    id: u64,
    nonce: String,
    channel_id: String,
    author_id: String,
    tx: oneshot::Sender<DiscordMessage>,
}

struct SharedState {
    connected: bool,
    session_id: Option<String>,
    resume_url: Option<String>,
    seq: Option<u64>,
    ack_received: bool,
    channel_cache: HashMap<String, ChannelInfo>,
    cmd_cache: HashMap<String, CachedCommand>,
    waiters: Vec<Waiter>,
    next_waiter_id: u64,
}

pub struct DiscordClient {
    token: String,
    presence: Presence,
    http: reqwest::Client,
    state: Arc<Mutex<SharedState>>,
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
        let guard = self.state.lock().unwrap();
        guard.connected && guard.session_id.is_some()
    }

    fn presence_payload(&self) -> Value {
        let status = if self.presence.status.is_empty() {
            "invisible"
        } else {
            &self.presence.status
        };
        let activities = match &self.presence.custom_status {
            Some(cs) if !cs.is_empty() => json!([{
                "name": "Custom Status",
                "type": 4,
                "state": cs
            }]),
            _ => json!([]),
        };
        json!({
            "status": status,
            "since": 0,
            "activities": activities,
            "afk": status == "idle"
        })
    }

    pub async fn run(
        &self,
        event_tx: mpsc::UnboundedSender<GatewayEvent>,
        mut shutdown: watch::Receiver<bool>,
    ) {
        let mut attempt: u32 = 0;

        loop {
            if *shutdown.borrow() {
                return;
            }

            let (url, is_resume) = {
                let s = self.state.lock().unwrap();
                let can_resume = s.session_id.is_some() && s.seq.is_some();
                let target = if can_resume {
                    s.resume_url
                        .clone()
                        .unwrap_or_else(|| DEFAULT_GW.to_string())
                } else {
                    DEFAULT_GW.to_string()
                };
                let full_url = if target.contains('?') {
                    target
                } else {
                    format!("{target}?v=10&encoding=json")
                };
                (full_url, can_resume)
            };

            match self
                .run_session(&url, is_resume, &event_tx, &mut shutdown)
                .await
            {
                SessionExit::Shutdown | SessionExit::Fatal => return,
                SessionExit::ResetAndReconnect => {
                    attempt = 0;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                        _ = shutdown.changed() => return,
                    }
                }
                SessionExit::Reconnect => {
                    attempt = attempt.saturating_add(1);
                    // Clear stale resume state after a failed resume attempt so we fall back to DEFAULT_GW.
                    if is_resume && attempt >= 2 {
                        let mut s = self.state.lock().unwrap();
                        s.session_id = None;
                        s.seq = None;
                        s.resume_url = None;
                        println!(
                            "[INFO] clearing stale resume session; falling back to default gateway"
                        );
                    }
                    let secs = (1u64 << attempt.saturating_sub(1).min(6)).min(60);
                    println!(
                        "[INFO] reconnecting to Discord Gateway in {secs}s (attempt={attempt})"
                    );
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(secs)) => {}
                        _ = shutdown.changed() => return,
                    }
                }
            }
        }
    }

    async fn run_session(
        &self,
        url: &str,
        is_resume: bool,
        event_tx: &mpsc::UnboundedSender<GatewayEvent>,
        shutdown: &mut watch::Receiver<bool>,
    ) -> SessionExit {
        let (ws_stream, _) = match tokio_tungstenite::connect_async(url).await {
            Ok(res) => res,
            Err(err) => {
                eprintln!("[WARN] failed to connect to Discord Gateway ({url}): {err}");
                return SessionExit::Reconnect;
            }
        };

        let (mut write, mut read) = ws_stream.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if write.send(WsMessage::Text(msg)).await.is_err() {
                    break;
                }
            }
        });

        let mut hb_task: Option<tokio::task::JoinHandle<()>> = None;

        let exit = loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    break SessionExit::Shutdown;
                }
                frame = read.next() => {
                    let Some(frame) = frame else {
                        break SessionExit::Reconnect;
                    };
                    match frame {
                        Ok(WsMessage::Text(text)) => {
                            let Ok(payload) = serde_json::from_str::<Value>(&text) else { continue; };
                            if let Some(s) = payload.get("s").and_then(|v| v.as_u64()) {
                                self.state.lock().unwrap().seq = Some(s);
                            }
                            let op = payload.get("op").and_then(|v| v.as_u64()).unwrap_or(999);
                            match op {
                                10 => {
                                    let interval_ms = payload["d"]["heartbeat_interval"].as_u64().unwrap_or(41250);
                                    if let Some(h) = hb_task.take() {
                                        h.abort();
                                    }
                                    self.state.lock().unwrap().ack_received = true;
                                    let hb_out = out_tx.clone();
                                    let hb_state = Arc::clone(&self.state);
                                    hb_task = Some(tokio::spawn(async move {
                                        let jitter = (rand::thread_rng().gen::<f64>() * interval_ms as f64) as u64;
                                        tokio::time::sleep(Duration::from_millis(jitter)).await;
                                        loop {
                                            let seq = {
                                                let mut st = hb_state.lock().unwrap();
                                                if !st.ack_received {
                                                    eprintln!("[WARN] missed gateway heartbeat ACK; reconnecting");
                                                    break;
                                                }
                                                st.ack_received = false;
                                                st.seq
                                            };
                                            let msg = json!({ "op": 1, "d": seq }).to_string();
                                            if hb_out.send(msg).is_err() {
                                                break;
                                            }
                                            tokio::time::sleep(Duration::from_millis(interval_ms)).await;
                                        }
                                    }));

                                    let auth_msg = if is_resume {
                                        let st = self.state.lock().unwrap();
                                        json!({
                                            "op": 6,
                                            "d": {
                                                "token": self.token,
                                                "session_id": st.session_id,
                                                "seq": st.seq
                                            }
                                        })
                                    } else {
                                        json!({
                                            "op": 2,
                                            "d": {
                                                "token": self.token,
                                                "capabilities": 16381,
                                                "properties": {
                                                    "os": "Linux",
                                                    "browser": "Chrome",
                                                    "device": ""
                                                },
                                                "presence": self.presence_payload(),
                                                "compress": false,
                                                "client_state": { "guild_versions": {} }
                                            }
                                        })
                                    };
                                    let _ = out_tx.send(auth_msg.to_string());
                                }
                                11 => {
                                    self.state.lock().unwrap().ack_received = true;
                                    let _ = event_tx.send(GatewayEvent::HeartbeatAck);
                                }
                                1 => {
                                    let seq = self.state.lock().unwrap().seq;
                                    let _ = out_tx.send(json!({ "op": 1, "d": seq }).to_string());
                                }
                                7 => {
                                    println!("[INFO] gateway requested reconnect (OP 7)");
                                    break SessionExit::ResetAndReconnect;
                                }
                                9 => {
                                    let resumable = payload["d"].as_bool().unwrap_or(false);
                                    eprintln!("[WARN] gateway invalid session (OP 9, resumable={resumable})");
                                    if !resumable {
                                        let mut st = self.state.lock().unwrap();
                                        st.session_id = None;
                                        st.seq = None;
                                        st.resume_url = None;
                                    }
                                    break SessionExit::Reconnect;
                                }
                                0 => {
                                    let t = payload["t"].as_str().unwrap_or("");
                                    self.handle_dispatch(t, &payload["d"], &out_tx, event_tx);
                                }
                                _ => {}
                            }
                        }
                        Ok(WsMessage::Close(frame)) => {
                            let code = frame.as_ref().map(|f| f.code.into()).unwrap_or(1000u16);
                            let reason = frame.map(|f| f.reason.to_string()).unwrap_or_default();
                            if matches!(code, 4004 | 4010 | 4011 | 4013 | 4014) {
                                let _ = event_tx.send(GatewayEvent::FatalError { code, reason });
                                break SessionExit::Fatal;
                            }
                            break SessionExit::Reconnect;
                        }
                        Err(_) => break SessionExit::Reconnect,
                        _ => {}
                    }
                }
            }
        };

        if let Some(h) = hb_task {
            h.abort();
        }
        writer.abort();

        let was_connected = {
            let mut st = self.state.lock().unwrap();
            let prev = st.connected;
            st.connected = false;
            prev
        };
        if was_connected && exit == SessionExit::Reconnect {
            let _ = event_tx.send(GatewayEvent::Disconnected);
        }
        exit
    }

    fn handle_dispatch(
        &self,
        event: &str,
        data: &Value,
        out_tx: &mpsc::UnboundedSender<String>,
        event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    ) {
        match event {
            "READY" => {
                let Ok(user) = serde_json::from_value::<DiscordUser>(data["user"].clone()) else {
                    return;
                };
                let sid = data["session_id"].as_str().map(String::from);
                let resume_url = data["resume_gateway_url"].as_str().map(String::from);
                {
                    let mut st = self.state.lock().unwrap();
                    st.session_id = sid;
                    st.resume_url = resume_url;
                    st.connected = true;
                }
                let _ = out_tx.send(json!({ "op": 3, "d": self.presence_payload() }).to_string());
                let _ = event_tx.send(GatewayEvent::Ready(user));
            }
            "RESUMED" => {
                self.state.lock().unwrap().connected = true;
                let _ = out_tx.send(json!({ "op": 3, "d": self.presence_payload() }).to_string());
                let _ = event_tx.send(GatewayEvent::Resumed);
            }
            "MESSAGE_CREATE" => {
                let Ok(msg) = serde_json::from_value::<DiscordMessage>(data.clone()) else {
                    return;
                };
                self.resolve_waiters(msg);
            }
            _ => {}
        }
    }

    fn resolve_waiters(&self, msg: DiscordMessage) {
        let nonce_str = match &msg.nonce {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        };

        let mut st = self.state.lock().unwrap();
        let mut remaining = Vec::with_capacity(st.waiters.len());
        for w in st.waiters.drain(..) {
            let matches_nonce = !nonce_str.is_empty() && nonce_str == w.nonce;
            let matches_channel = msg.channel_id == w.channel_id && msg.author.id == w.author_id;
            if matches_nonce || matches_channel {
                let _ = w.tx.send(msg.clone());
            } else {
                remaining.push(w);
            }
        }
        st.waiters = remaining;
    }

    pub async fn trigger_bump(
        &self,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<(String, Option<DiscordMessage>), BumpError> {
        let session_id = {
            let st = self.state.lock().unwrap();
            if !st.connected {
                return Err(BumpError::Disconnected);
            }
            st.session_id.clone().ok_or(BumpError::Disconnected)?
        };

        let ch = self.get_channel(channel_id).await?;
        let entry = self
            .find_bump_command(channel_id, &ch.guild_id, bot_id)
            .await?;

        let nonce = generate_nonce();
        let (tx, rx) = oneshot::channel();
        let waiter_id = {
            let mut st = self.state.lock().unwrap();
            let id = st.next_waiter_id;
            st.next_waiter_id += 1;
            st.waiters.push(Waiter {
                id,
                nonce: nonce.clone(),
                channel_id: channel_id.to_string(),
                author_id: bot_id.to_string(),
                tx,
            });
            id
        };

        let post_res = self
            .post_interaction(&session_id, channel_id, &ch.guild_id, &entry, &nonce)
            .await;

        if let Err(err) = post_res {
            self.remove_waiter(waiter_id);
            return Err(err);
        }

        let reply = tokio::time::timeout(REPLY_TIMEOUT, rx)
            .await
            .ok()
            .and_then(|r| r.ok());
        self.remove_waiter(waiter_id);
        Ok((ch.name, reply))
    }

    fn remove_waiter(&self, id: u64) {
        let mut st = self.state.lock().unwrap();
        st.waiters.retain(|w| w.id != id);
    }

    async fn get_channel(&self, channel_id: &str) -> Result<ChannelInfo, BumpError> {
        if let Some(cached) = self
            .state
            .lock()
            .unwrap()
            .channel_cache
            .get(channel_id)
            .cloned()
        {
            return Ok(cached);
        }
        let info: ChannelInfo = self.rest_get(&format!("/channels/{channel_id}")).await?;
        self.state
            .lock()
            .unwrap()
            .channel_cache
            .insert(channel_id.to_string(), info.clone());
        Ok(info)
    }

    async fn find_bump_command(
        &self,
        channel_id: &str,
        guild_id: &str,
        bot_id: &str,
    ) -> Result<CachedCommand, BumpError> {
        let key = if guild_id.is_empty() {
            format!("{channel_id}:{bot_id}")
        } else {
            format!("{guild_id}:{bot_id}")
        };
        if let Some(cached) = self.state.lock().unwrap().cmd_cache.get(&key).cloned() {
            return Ok(cached);
        }

        let path = if guild_id.is_empty() {
            format!("/channels/{channel_id}/application-command-index")
        } else {
            format!("/guilds/{guild_id}/application-command-index")
        };

        let idx: CommandIndexResp = self.rest_get(&path).await?;
        let app_id = idx
            .applications
            .iter()
            .find(|a| a.id == bot_id || a.bot_id == bot_id)
            .map(|a| a.id.clone())
            .unwrap_or_else(|| bot_id.to_string());

        let cmd = idx
            .application_commands
            .into_iter()
            .find(|c| c.application_id == app_id && (c.name == "bump" || c.name_default == "bump"))
            .ok_or_else(|| {
                BumpError::Other(format!(
                    "'/bump' command for bot {bot_id} not found in {channel_id}"
                ))
            })?;

        let entry = CachedCommand { app_id, cmd };
        self.state
            .lock()
            .unwrap()
            .cmd_cache
            .insert(key, entry.clone());
        Ok(entry)
    }

    async fn rest_get<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T, BumpError> {
        let resp = self
            .http
            .get(format!("{API_BASE}{path}"))
            .header("Authorization", &self.token)
            .header("User-Agent", USER_AGENT)
            .send()
            .await
            .map_err(|e| BumpError::Other(e.to_string()))?;

        Self::handle_response(resp, path).await
    }

    async fn post_interaction(
        &self,
        session_id: &str,
        channel_id: &str,
        guild_id: &str,
        entry: &CachedCommand,
        nonce: &str,
    ) -> Result<(), BumpError> {
        let name = if entry.cmd.name_default.is_empty() {
            &entry.cmd.name
        } else {
            &entry.cmd.name_default
        };
        let cmd_type = if entry.cmd.cmd_type == 0 {
            1
        } else {
            entry.cmd.cmd_type
        };

        let payload = json!({
            "type": 2,
            "application_id": entry.app_id,
            "guild_id": guild_id,
            "channel_id": channel_id,
            "session_id": session_id,
            "data": {
                "version": entry.cmd.version,
                "id": entry.cmd.id,
                "name": name,
                "type": cmd_type,
                "options": [],
                "attachments": []
            },
            "nonce": nonce
        })
        .to_string();

        let form = multipart::Form::new().text("payload_json", payload);
        let resp = self
            .http
            .post(format!("{API_BASE}/interactions"))
            .header("Authorization", &self.token)
            .header("User-Agent", USER_AGENT)
            .multipart(form)
            .send()
            .await
            .map_err(|e| BumpError::Other(e.to_string()))?;

        let status = resp.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Self::parse_rate_limit(resp).await);
        }
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(BumpError::Other(format!(
                "discord REST {status} on /interactions: {body}"
            )));
        }
        Ok(())
    }

    async fn handle_response<T: for<'de> Deserialize<'de>>(
        resp: reqwest::Response,
        path: &str,
    ) -> Result<T, BumpError> {
        let status = resp.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Self::parse_rate_limit(resp).await);
        }
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(BumpError::Other(format!(
                "discord REST {status} on {path}: {body}"
            )));
        }
        resp.json::<T>()
            .await
            .map_err(|e| BumpError::Other(e.to_string()))
    }

    async fn parse_rate_limit(resp: reqwest::Response) -> BumpError {
        let header_retry = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<f64>().ok());

        let body_retry = resp
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v["retry_after"].as_f64());

        let secs = body_retry
            .or(header_retry)
            .filter(|&v| v > 0.0)
            .unwrap_or(15.0);
        BumpError::RateLimited(Duration::from_secs_f64(secs))
    }
}

#[derive(PartialEq, Eq)]
enum SessionExit {
    Shutdown,
    Reconnect,
    ResetAndReconnect,
    Fatal,
}

fn generate_nonce() -> String {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let ts = now_ms.saturating_sub(DISCORD_EPOCH_MS);
    let rand_bits = rand::thread_rng().gen_range(0u64..4096);
    ((ts << 22) | rand_bits).to_string()
}
