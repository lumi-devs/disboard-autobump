use super::{DiscordClient, DiscordMessage, DiscordUser, GatewayEvent, SharedState};
use futures_util::{SinkExt, StreamExt};
use rand::RngExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const DEFAULT_GATEWAY: &str = "wss://gateway.discord.gg";
const GATEWAY_QUERY: &str = "v=10&encoding=json";
const MAX_BACKOFF_SECS: u64 = 60;
const STABLE_SESSION: Duration = Duration::from_secs(60);
const RESUME_HOST_ATTEMPTS: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionExit {
    Shutdown,
    Fatal,
    Reconnect,
    Reidentify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAction {
    Fatal,
    Reidentify,
    Resume,
}

fn classify_close_code(code: u16) -> CloseAction {
    match code {
        4004 | 4010 | 4011 | 4012 | 4013 | 4014 => CloseAction::Fatal,
        1000 | 4003 | 4005 | 4006 | 4007 | 4008 | 4009 => CloseAction::Reidentify,
        _ => CloseAction::Resume,
    }
}

struct SessionOutcome {
    exit: SessionExit,
    stable: bool,
}

struct GatewayTarget {
    url: String,
    resuming: bool,
}

#[derive(Default)]
struct Backoff {
    attempt: u32,
}

impl Backoff {
    fn reset(&mut self) {
        self.attempt = 0;
    }

    fn next_delay(&mut self) -> Duration {
        self.attempt = self.attempt.saturating_add(1);
        let exp = self.attempt.saturating_sub(1).min(6);
        let base = (1u64 << exp).min(MAX_BACKOFF_SECS);
        let jitter = rand::rng().random_range(0..=(base / 4));
        Duration::from_secs(base + jitter)
    }
}

pub(super) async fn run(
    client: &DiscordClient,
    event_tx: mpsc::UnboundedSender<GatewayEvent>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut backoff = Backoff::default();
    let mut resume_host_failures = 0u32;

    while !*shutdown.borrow() {
        let target = next_gateway_target(&client.state);

        let ws = match tokio_tungstenite::connect_async(&target.url).await {
            Ok((ws, _)) => ws,
            Err(err) => {
                crate::log_warn!(
                    "failed to connect to Discord Gateway ({}): {err}",
                    target.url
                );
                if target.resuming {
                    resume_host_failures = resume_host_failures.saturating_add(1);
                    if resume_host_failures >= RESUME_HOST_ATTEMPTS {
                        drop_resume_host(&client.state);
                        resume_host_failures = 0;
                    }
                }
                let delay = backoff.next_delay();
                crate::log_info!("reconnecting to Discord Gateway in {}s", delay.as_secs());
                if sleep_or_shutdown(delay, &mut shutdown).await {
                    return;
                }
                continue;
            }
        };

        resume_host_failures = 0;
        let outcome = run_session(client, ws, target.resuming, &event_tx, &mut shutdown).await;

        if outcome.stable {
            backoff.reset();
        }

        match outcome.exit {
            SessionExit::Shutdown | SessionExit::Fatal => return,
            SessionExit::Reconnect => {
                let delay = backoff.next_delay();
                crate::log_info!("reconnecting to Discord Gateway in {}s", delay.as_secs());
                if sleep_or_shutdown(delay, &mut shutdown).await {
                    return;
                }
            }
            SessionExit::Reidentify => {
                clear_session(&client.state);
                let recommended = Duration::from_secs(rand::rng().random_range(1..=5));
                let delay = backoff.next_delay().max(recommended);
                crate::log_info!(
                    "starting a fresh Discord Gateway session in {}s",
                    delay.as_secs()
                );
                if sleep_or_shutdown(delay, &mut shutdown).await {
                    return;
                }
            }
        }
    }
}

fn next_gateway_target(state: &Mutex<SharedState>) -> GatewayTarget {
    let st = state.lock().unwrap();
    let resuming = st.session_id.is_some() && st.seq.is_some();
    let base = if resuming {
        st.resume_url.as_deref().unwrap_or(DEFAULT_GATEWAY)
    } else {
        DEFAULT_GATEWAY
    };
    GatewayTarget {
        url: gateway_url(base),
        resuming,
    }
}

fn gateway_url(base: &str) -> String {
    let base = base.trim_end_matches('/');
    match base.split_once('?') {
        Some((host, query)) => format!("{}/?{query}", host.trim_end_matches('/')),
        None => format!("{base}/?{GATEWAY_QUERY}"),
    }
}

fn clear_session(state: &Mutex<SharedState>) {
    let mut st = state.lock().unwrap();
    st.session_id = None;
    st.seq = None;
    st.resume_url = None;
    crate::log_info!("cleared Discord Gateway session; next connection will identify");
}

fn drop_resume_host(state: &Mutex<SharedState>) {
    let mut st = state.lock().unwrap();
    if st.resume_url.take().is_some() {
        crate::log_info!(
            "resume gateway host was unreachable; retrying through the default gateway"
        );
    }
}

async fn sleep_or_shutdown(delay: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(delay) => false,
        _ = shutdown.changed() => true,
    }
}

async fn run_session<S>(
    client: &DiscordClient,
    ws_stream: WebSocketStream<S>,
    is_resume: bool,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    shutdown: &mut watch::Receiver<bool>,
) -> SessionOutcome
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let started = Instant::now();
    let (mut write, mut read) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WsMessage>();
    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if write.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut hb_task: Option<JoinHandle<()>> = None;
    let (hb_failed_tx, mut hb_failed_rx) = mpsc::unbounded_channel::<()>();
    let mut established = false;

    let exit = loop {
        tokio::select! {
            _ = shutdown.changed() => break SessionExit::Shutdown,
            _ = hb_failed_rx.recv() => {
                crate::log_warn!("missed Gateway heartbeat ACK; reconnecting");
                break SessionExit::Reconnect;
            }
            frame = read.next() => {
                let Some(frame) = frame else {
                    break SessionExit::Reconnect;
                };
                if let Some(exit) = handle_frame(
                    client,
                    frame,
                    is_resume,
                    &out_tx,
                    event_tx,
                    &mut hb_task,
                    &hb_failed_tx,
                ) {
                    break exit;
                }
                if client.state.lock().unwrap().connected {
                    established = true;
                }
            }
        }
    };

    if let Some(hb) = hb_task {
        hb.abort();
    }
    writer.abort();

    let was_connected = {
        let mut st = client.state.lock().unwrap();
        let previous = st.connected;
        st.connected = false;
        previous
    };
    if was_connected && exit != SessionExit::Shutdown {
        let _ = event_tx.send(GatewayEvent::Disconnected);
    }

    SessionOutcome {
        exit,
        stable: established && started.elapsed() >= STABLE_SESSION,
    }
}

fn handle_frame(
    client: &DiscordClient,
    frame: Result<WsMessage, tokio_tungstenite::tungstenite::Error>,
    is_resume: bool,
    out_tx: &mpsc::UnboundedSender<WsMessage>,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    hb_task: &mut Option<JoinHandle<()>>,
    hb_failed_tx: &mpsc::UnboundedSender<()>,
) -> Option<SessionExit> {
    match frame {
        Ok(WsMessage::Text(text)) => {
            let payload = match serde_json::from_str::<Value>(&text) {
                Ok(payload) => payload,
                Err(err) => {
                    crate::log_warn!("failed to parse Gateway payload: {err}");
                    return None;
                }
            };
            if let Some(seq) = payload.get("s").and_then(Value::as_u64) {
                client.state.lock().unwrap().seq = Some(seq);
            }
            handle_opcode(
                client,
                &payload,
                is_resume,
                out_tx,
                event_tx,
                hb_task,
                hb_failed_tx,
            )
        }
        Ok(WsMessage::Ping(data)) => {
            let _ = out_tx.send(WsMessage::Pong(data));
            None
        }
        Ok(WsMessage::Close(frame)) => {
            let code = frame.as_ref().map_or(1000, |f| u16::from(f.code));
            let reason = frame.map_or_else(String::new, |f| f.reason.to_string());
            match classify_close_code(code) {
                CloseAction::Fatal => {
                    crate::log_error!("Discord Gateway closed fatally ({code}): {reason}");
                    let _ = event_tx.send(GatewayEvent::FatalError { code, reason });
                    Some(SessionExit::Fatal)
                }
                CloseAction::Reidentify => {
                    crate::log_warn!("Discord Gateway session ended ({code}): {reason}");
                    Some(SessionExit::Reidentify)
                }
                CloseAction::Resume => {
                    crate::log_info!("Discord Gateway closed ({code}); resuming session");
                    Some(SessionExit::Reconnect)
                }
            }
        }
        Ok(_) => None,
        Err(err) => {
            crate::log_warn!("Discord Gateway read error: {err}");
            Some(SessionExit::Reconnect)
        }
    }
}

fn handle_opcode(
    client: &DiscordClient,
    payload: &Value,
    is_resume: bool,
    out_tx: &mpsc::UnboundedSender<WsMessage>,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    hb_task: &mut Option<JoinHandle<()>>,
    hb_failed_tx: &mpsc::UnboundedSender<()>,
) -> Option<SessionExit> {
    let op = payload
        .get("op")
        .and_then(Value::as_u64)
        .unwrap_or(u64::MAX);
    match op {
        10 => {
            let interval_ms = payload["d"]["heartbeat_interval"]
                .as_u64()
                .unwrap_or(41_250);
            if let Some(hb) = hb_task.take() {
                hb.abort();
            }
            *hb_task = Some(spawn_heartbeat(
                Arc::clone(&client.state),
                out_tx.clone(),
                interval_ms,
                hb_failed_tx.clone(),
            ));
            send_auth(client, is_resume, out_tx);
            None
        }
        11 => {
            client.state.lock().unwrap().ack_received = true;
            let _ = event_tx.send(GatewayEvent::HeartbeatAck);
            None
        }
        1 => {
            let seq = client.state.lock().unwrap().seq;
            send_json(out_tx, json!({ "op": 1, "d": seq }));
            None
        }
        7 => {
            crate::log_info!("Discord Gateway requested a reconnect (OP 7)");
            Some(SessionExit::Reconnect)
        }
        9 => {
            let resumable = payload["d"].as_bool().unwrap_or(false);
            crate::log_warn!(
                "Discord Gateway invalidated the session (OP 9, resumable={resumable})"
            );
            Some(if resumable {
                SessionExit::Reconnect
            } else {
                SessionExit::Reidentify
            })
        }
        0 => {
            let event = payload["t"].as_str().unwrap_or("");
            handle_dispatch(client, event, &payload["d"], out_tx, event_tx);
            None
        }
        _ => None,
    }
}

fn spawn_heartbeat(
    state: Arc<Mutex<SharedState>>,
    out_tx: mpsc::UnboundedSender<WsMessage>,
    interval_ms: u64,
    hb_failed_tx: mpsc::UnboundedSender<()>,
) -> JoinHandle<()> {
    state.lock().unwrap().ack_received = true;
    tokio::spawn(async move {
        let jitter = (rand::rng().random_range(0.0..1.0) * interval_ms as f64) as u64;
        tokio::time::sleep(Duration::from_millis(jitter)).await;
        loop {
            let (seq, acknowledged) = {
                let mut st = state.lock().unwrap();
                if st.ack_received {
                    st.ack_received = false;
                    (st.seq, true)
                } else {
                    (None, false)
                }
            };
            if !acknowledged {
                crate::log_warn!("Discord Gateway missed a heartbeat ACK");
                let _ = hb_failed_tx.send(());
                break;
            }
            send_json(&out_tx, json!({ "op": 1, "d": seq }));
            tokio::time::sleep(Duration::from_millis(interval_ms)).await;
        }
    })
}

fn send_json(out_tx: &mpsc::UnboundedSender<WsMessage>, payload: Value) {
    let _ = out_tx.send(WsMessage::Text(payload.to_string().into()));
}

fn send_auth(client: &DiscordClient, is_resume: bool, out_tx: &mpsc::UnboundedSender<WsMessage>) {
    let msg = if is_resume {
        let st = client.state.lock().unwrap();
        json!({
            "op": 6,
            "d": {
                "token": client.token,
                "session_id": st.session_id,
                "seq": st.seq
            }
        })
    } else {
        json!({
            "op": 2,
            "d": {
                "token": client.token,
                "capabilities": 16381,
                "properties": { "os": "Linux", "browser": "Chrome", "device": "" },
                "presence": client.presence_payload(),
                "compress": false,
                "client_state": { "guild_versions": {} }
            }
        })
    };
    send_json(out_tx, msg);
}

fn handle_dispatch(
    client: &DiscordClient,
    event: &str,
    data: &Value,
    out_tx: &mpsc::UnboundedSender<WsMessage>,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
) {
    match event {
        "READY" => {
            let Ok(user) = serde_json::from_value::<DiscordUser>(data["user"].clone()) else {
                crate::log_warn!("received READY without a valid user object");
                return;
            };
            {
                let mut st = client.state.lock().unwrap();
                st.session_id = data["session_id"].as_str().map(String::from);
                st.resume_url = data["resume_gateway_url"].as_str().map(String::from);
                st.connected = true;
            }
            send_json(out_tx, json!({ "op": 3, "d": client.presence_payload() }));
            let _ = event_tx.send(GatewayEvent::Ready(user));
        }
        "RESUMED" => {
            client.state.lock().unwrap().connected = true;
            send_json(out_tx, json!({ "op": 3, "d": client.presence_payload() }));
            let _ = event_tx.send(GatewayEvent::Resumed);
        }
        "MESSAGE_CREATE" => {
            if let Ok(msg) = serde_json::from_value::<DiscordMessage>(data.clone()) {
                resolve_waiters(&client.state, msg);
            }
        }
        _ => {}
    }
}

fn resolve_waiters(state: &Mutex<SharedState>, msg: DiscordMessage) {
    let nonce = match &msg.nonce {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let created_ms = message_timestamp_ms(&msg.id).unwrap_or_default();

    let mut st = state.lock().unwrap();
    st.waiters.retain_mut(|waiter| {
        let nonce_matches = !nonce.is_empty() && nonce == waiter.nonce;
        let reply_matches = msg.channel_id == waiter.channel_id
            && msg.author.id == waiter.author_id
            && created_ms.saturating_add(2_000) >= waiter.created_ms;
        if nonce_matches || reply_matches {
            if let Some(tx) = waiter.tx.take() {
                let _ = tx.send(msg.clone());
            }
            false
        } else {
            true
        }
    });
}

fn message_timestamp_ms(id: &str) -> Option<u64> {
    let id: u64 = id.parse().ok()?;
    Some((id >> 22).saturating_add(super::DISCORD_EPOCH_MS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_root_path_to_host_only_gateway_urls() {
        assert_eq!(
            gateway_url("wss://gateway.discord.gg"),
            "wss://gateway.discord.gg/?v=10&encoding=json"
        );
        assert_eq!(
            gateway_url("wss://gateway-us-east1-b.discord.gg"),
            "wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json"
        );
        assert_eq!(
            gateway_url("wss://gateway.discord.gg/"),
            "wss://gateway.discord.gg/?v=10&encoding=json"
        );
    }

    #[test]
    fn preserves_existing_query_and_adds_root_path() {
        assert_eq!(
            gateway_url("wss://gateway.discord.gg/?v=10&encoding=json"),
            "wss://gateway.discord.gg/?v=10&encoding=json"
        );
        assert_eq!(
            gateway_url("wss://host/gateway?x=1"),
            "wss://host/gateway/?x=1"
        );
    }

    #[test]
    fn decodes_snowflake_timestamps() {
        assert!(message_timestamp_ms("175928847299117063").is_some());
        assert_eq!(message_timestamp_ms("not-a-snowflake"), None);
    }

    #[test]
    fn classifies_gateway_close_codes() {
        assert_eq!(classify_close_code(1000), CloseAction::Reidentify);
        assert_eq!(classify_close_code(1001), CloseAction::Resume);
        assert_eq!(classify_close_code(4000), CloseAction::Resume);
        assert_eq!(classify_close_code(4001), CloseAction::Resume);
        assert_eq!(classify_close_code(4002), CloseAction::Resume);
        assert_eq!(classify_close_code(4003), CloseAction::Reidentify);
        assert_eq!(classify_close_code(4004), CloseAction::Fatal);
        assert_eq!(classify_close_code(4005), CloseAction::Reidentify);
        assert_eq!(classify_close_code(4007), CloseAction::Reidentify);
        assert_eq!(classify_close_code(4008), CloseAction::Reidentify);
        assert_eq!(classify_close_code(4009), CloseAction::Reidentify);
        assert_eq!(classify_close_code(4011), CloseAction::Fatal);
        assert_eq!(classify_close_code(4014), CloseAction::Fatal);
        assert_eq!(classify_close_code(4999), CloseAction::Resume);
    }
}
