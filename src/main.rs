#![forbid(unsafe_code)]

mod bumper;
mod config;
mod discord;
mod scheduler;
mod state;
mod webhook;

use bumper::BumpRunner;
use config::Config;
use discord::{DiscordClient, GatewayEvent, Presence};
use state::StateStore;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::{mpsc, watch};
use webhook::{Notification, COLOR_ERROR};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if std::env::args().any(|a| a == "--healthcheck" || a == "-healthcheck") {
        let path = std::env::var("HEALTH_FILE").unwrap_or_else(|_| "/tmp/autobump-healthy".into());
        let ok = fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age <= Duration::from_secs(120));
        std::process::exit(if ok { 0 } else { 1 });
    }

    let cfg = match Config::load(None, |k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("[ERROR] invalid configuration: {err}");
            std::process::exit(1);
        }
    };

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("failed to build HTTP client");

    let store = Arc::new(StateStore::load(&cfg.state_file));
    let client = Arc::new(DiscordClient::new(
        cfg.token.clone(),
        Presence {
            status: cfg.status.clone(),
            custom_status: cfg.custom_status.clone(),
        },
        http.clone(),
    ));
    let runner = BumpRunner::new(cfg.clone(), Arc::clone(&client), http.clone(), store);

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();

    let gw_client = Arc::clone(&client);
    let gw_task = tokio::spawn(async move {
        gw_client.run(event_tx, shutdown_rx).await;
    });

    let sig_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        let _ = wait_for_shutdown_signal().await;
        println!("[INFO] shutdown signal received");
        let _ = sig_tx.send(true);
    });

    let health_file = cfg.health_file.clone();
    let touch_health = || {
        let _ = fs::write(&health_file, b"ok\n");
    };
    let clear_health = || {
        let _ = fs::remove_file(&health_file);
    };

    let mut has_started = false;
    while let Some(ev) = event_rx.recv().await {
        match ev {
            GatewayEvent::Ready(user) => {
                touch_health();
                println!(
                    "[INFO] logged in username={} id={} status={}",
                    user.username, user.id, cfg.status
                );
                if !has_started {
                    has_started = true;
                    runner.start();
                } else {
                    runner.resume();
                }
            }
            GatewayEvent::Resumed => {
                touch_health();
                println!("[INFO] discord gateway session resumed");
                runner.resume();
            }
            GatewayEvent::HeartbeatAck => {
                touch_health();
            }
            GatewayEvent::Disconnected => {
                clear_health();
                runner.pause();
            }
            GatewayEvent::FatalError { code, reason } => {
                clear_health();
                runner.stop();
                let desc = format!("Discord Gateway closed with code {code}: {reason}");
                webhook::send(
                    &http,
                    cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Autobump Stopped (Fatal Gateway Error)",
                        description: &desc,
                        color: COLOR_ERROR,
                    },
                )
                .await;
                let _ = shutdown_tx.send(true);
                break;
            }
        }
    }

    runner.stop();
    clear_health();
    let _ = gw_task.await;
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("sigterm handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
