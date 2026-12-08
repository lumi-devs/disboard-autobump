#![forbid(unsafe_code)]

mod bumper;
mod config;
mod discord;
mod logging;
mod scheduler;
mod state;
mod webhook;

use bumper::BumpRunner;
use config::Config;
use discord::{DiscordClient, GatewayEvent, Presence};
use logging::Level;
use state::StateStore;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::{mpsc, watch};
use webhook::{COLOR_ERROR, Notification};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if std::env::args().any(|arg| arg == "--healthcheck" || arg == "-healthcheck") {
        let path = std::env::var("HEALTH_FILE").unwrap_or_else(|_| "/tmp/autobump-healthy".into());
        let healthy = fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age <= Duration::from_secs(120));
        std::process::exit(if healthy { 0 } else { 1 });
    }

    let cfg = match Config::load(None, |key| std::env::var(key).ok()) {
        Ok(config) => config,
        Err(err) => {
            eprintln!("[ERROR] invalid configuration: {err}");
            std::process::exit(1);
        }
    };
    logging::set_max(Level::parse(&cfg.log_level).unwrap_or(Level::Info));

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

    let gateway_client = Arc::clone(&client);
    let gateway_task = tokio::spawn(async move {
        gateway_client.run(event_tx, shutdown_rx).await;
    });

    let signal_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        log_info!("shutdown signal received");
        let _ = signal_tx.send(true);
    });

    let health_file = cfg.health_file.clone();
    let touch_health = || {
        let _ = fs::write(&health_file, b"ok\n");
    };
    let clear_health = || {
        let _ = fs::remove_file(&health_file);
    };

    let mut has_started = false;
    let mut exit_code = 0;

    while let Some(event) = event_rx.recv().await {
        match event {
            GatewayEvent::Ready(user) => {
                touch_health();
                log_info!(
                    "logged in username={} id={} status={}",
                    user.username,
                    user.id,
                    cfg.status
                );
                if has_started {
                    runner.resume();
                } else {
                    has_started = true;
                    runner.start();
                }
            }
            GatewayEvent::Resumed => {
                touch_health();
                log_info!("discord gateway session resumed");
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
                let description = format!("Discord Gateway closed with code {code}: {reason}");
                webhook::send(
                    &http,
                    cfg.webhook_url.as_deref(),
                    Notification {
                        title: "Autobump Stopped (Fatal Gateway Error)",
                        description: &description,
                        color: COLOR_ERROR,
                    },
                )
                .await;
                exit_code = 1;
                let _ = shutdown_tx.send(true);
                break;
            }
        }
    }

    if !*shutdown_tx.borrow() {
        log_error!("discord gateway task ended unexpectedly");
        exit_code = 1;
    }

    runner.stop();
    clear_health();
    let _ = gateway_task.await;

    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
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
