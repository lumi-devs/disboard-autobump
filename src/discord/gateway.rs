use super::{DiscordClient, DiscordMessage, DiscordUser, GatewayEvent, SharedState};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const DEFAULT_GW: &str = "wss://gateway.discord.gg/?v=10&encoding=json";

#[derive(PartialEq, Eq)]
enum SessionExit {
    Shutdown,
    Reconnect,
    ResetAndReconnect,
    Fatal,
}

pub(super) async fn run(
    client: &DiscordClient,
    event_tx: mpsc::UnboundedSender<GatewayEvent>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut attempt: u32 = 0;

    while !*shutdown.borrow() {
        let (url, is_resume) = next_gateway_target(&client.state);

        match run_session(client, &url, is_resume, &event_tx, &mut shutdown).await {
            SessionExit::Shutdown | SessionExit::Fatal => return,
            SessionExit::ResetAndReconnect => {
                attempt = 0;
                if sleep_or_shutdown(Duration::from_secs(1), &mut shutdown).await {
                    return;
                }
            }
            SessionExit::Reconnect => {
                attempt = attempt.saturating_add(1);
                if is_resume && attempt >= 2 {
                    clear_session(&client.state);
                }
                let secs = (1u64 << attempt.saturating_sub(1).min(6)).min(60);
                println!("[INFO] reconnecting to Discord Gateway in {secs}s (attempt={attempt})");
                if sleep_or_shutdown(Duration::from_secs(secs), &mut shutdown).await {
                    return;
                }
            }
        }
    }
}

fn next_gateway_target(state: &Mutex<SharedState>) -> (String, bool) {
    let st = state.lock().unwrap();
    let can_resume = st.session_id.is_some() && st.seq.is_some();
    let base = if can_resume {
        st.resume_url.as_deref().unwrap_or(DEFAULT_GW)
    } else {
        DEFAULT_GW
    };
    let url = if base.contains('?') {
        base.to_string()
    } else {
        format!("{base}?v=10&encoding=json")
    };
    (url, can_resume)
}

fn clear_session(state: &Mutex<SharedState>) {
    let mut st = state.lock().unwrap();
    st.session_id = None;
    st.seq = None;
    st.resume_url = None;
    println!("[INFO] clearing stale resume session; falling back to default gateway");
}

async fn sleep_or_shutdown(d: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(d) => false,
        _ = shutdown.changed() => true,
    }
}

async fn run_session(
    client: &DiscordClient,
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

    let mut hb_task: Option<JoinHandle<()>> = None;

    let exit = loop {
        tokio::select! {
            _ = shutdown.changed() => break SessionExit::Shutdown,
            frame = read.next() => {
                let Some(frame) = frame else { break SessionExit::Reconnect; };
                if let Some(exit) = handle_frame(client, frame, is_resume, &out_tx, event_tx, &mut hb_task) {
                    break exit;
                }
            }
        }
    };

    if let Some(h) = hb_task {
        h.abort();
    }
    writer.abort();

    let was_connected = {
        let mut st = client.state.lock().unwrap();
        let prev = st.connected;
        st.connected = false;
        prev
    };
    if was_connected && exit == SessionExit::Reconnect {
        let _ = event_tx.send(GatewayEvent::Disconnected);
    }
    exit
}

fn handle_frame(
    client: &DiscordClient,
    frame: Result<WsMessage, tokio_tungstenite::tungstenite::Error>,
    is_resume: bool,
    out_tx: &mpsc::UnboundedSender<String>,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    hb_task: &mut Option<JoinHandle<()>>,
) -> Option<SessionExit> {
    match frame {
        Ok(WsMessage::Text(text)) => {
            let payload = serde_json::from_str::<Value>(&text).ok()?;
            if let Some(s) = payload.get("s").and_then(Value::as_u64) {
                client.state.lock().unwrap().seq = Some(s);
            }
            handle_opcode(client, &payload, is_resume, out_tx, event_tx, hb_task)
        }
        Ok(WsMessage::Close(frame)) => {
            let code = frame.as_ref().map(|f| f.code.into()).unwrap_or(1000u16);
            let reason = frame.map(|f| f.reason.to_string()).unwrap_or_default();
            if matches!(code, 4004 | 4010 | 4011 | 4013 | 4014) {
                let _ = event_tx.send(GatewayEvent::FatalError { code, reason });
                return Some(SessionExit::Fatal);
            }
            Some(SessionExit::Reconnect)
        }
        Err(_) => Some(SessionExit::Reconnect),
        _ => None,
    }
}

fn handle_opcode(
    client: &DiscordClient,
    payload: &Value,
    is_resume: bool,
    out_tx: &mpsc::UnboundedSender<String>,
    event_tx: &mpsc::UnboundedSender<GatewayEvent>,
    hb_task: &mut Option<JoinHandle<()>>,
) -> Option<SessionExit> {
    let op = payload.get("op").and_then(Value::as_u64).unwrap_or(999);
    match op {
        10 => {
            let interval_ms = payload["d"]["heartbeat_interval"]
                .as_u64()
                .unwrap_or(41_250);
            if let Some(h) = hb_task.take() {
                h.abort();
            }
            *hb_task = Some(spawn_heartbeat(
                Arc::clone(&client.state),
                out_tx.clone(),
                interval_ms,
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
            let _ = out_tx.send(json!({ "op": 1, "d": seq }).to_string());
            None
        }
        7 => {
            println!("[INFO] gateway requested reconnect (OP 7)");
            Some(SessionExit::ResetAndReconnect)
        }
        9 => {
            let resumable = payload["d"].as_bool().unwrap_or(false);
            eprintln!("[WARN] gateway invalid session (OP 9, resumable={resumable})");
            if !resumable {
                clear_session(&client.state);
            }
            Some(SessionExit::Reconnect)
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
    out_tx: mpsc::UnboundedSender<String>,
    interval_ms: u64,
) -> JoinHandle<()> {
    state.lock().unwrap().ack_received = true;
    tokio::spawn(async move {
        let jitter = (rand::thread_rng().gen::<f64>() * interval_ms as f64) as u64;
        tokio::time::sleep(Duration::from_millis(jitter)).await;
        loop {
            let seq = {
                let mut st = state.lock().unwrap();
                if !st.ack_received {
                    eprintln!("[WARN] missed gateway heartbeat ACK; reconnecting");
                    break;
                }
                st.ack_received = false;
                st.seq
            };
            if out_tx
                .send(json!({ "op": 1, "d": seq }).to_string())
                .is_err()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(interval_ms)).await;
        }
    })
}

fn send_auth(client: &DiscordClient, is_resume: bool, out_tx: &mpsc::UnboundedSender<String>) {
    let msg = if is_resume {
        let st = client.state.lock().unwrap();
        json!({
            "op": 6,
            "d": { "token": client.token, "session_id": st.session_id, "seq": st.seq }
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
    let _ = out_tx.send(msg.to_string());
}

fn handle_dispatch(
    client: &DiscordClient,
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
            {
                let mut st = client.state.lock().unwrap();
                st.session_id = data["session_id"].as_str().map(String::from);
                st.resume_url = data["resume_gateway_url"].as_str().map(String::from);
                st.connected = true;
            }
            let _ = out_tx.send(json!({ "op": 3, "d": client.presence_payload() }).to_string());
            let _ = event_tx.send(GatewayEvent::Ready(user));
        }
        "RESUMED" => {
            client.state.lock().unwrap().connected = true;
            let _ = out_tx.send(json!({ "op": 3, "d": client.presence_payload() }).to_string());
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
    let nonce_str = match &msg.nonce {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };

    let mut st = state.lock().unwrap();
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
