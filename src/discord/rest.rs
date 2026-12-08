use super::{AppCommand, BumpError, CachedCommand, ChannelInfo, DiscordClient};
use reqwest::multipart;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const API_BASE: &str = "https://discord.com/api/v10";
const USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

pub(super) async fn get_channel(
    client: &DiscordClient,
    channel_id: &str,
) -> Result<ChannelInfo, BumpError> {
    if let Some(cached) = client
        .state
        .lock()
        .unwrap()
        .channel_cache
        .get(channel_id)
        .cloned()
    {
        return Ok(cached);
    }

    let info: ChannelInfo = rest_get(client, &format!("/channels/{channel_id}")).await?;
    client
        .state
        .lock()
        .unwrap()
        .channel_cache
        .insert(channel_id.to_string(), info.clone());
    Ok(info)
}

pub(super) async fn find_bump_command(
    client: &DiscordClient,
    channel_id: &str,
    guild_id: &str,
    bot_id: &str,
) -> Result<CachedCommand, BumpError> {
    let key = if guild_id.is_empty() {
        format!("{channel_id}:{bot_id}")
    } else {
        format!("{guild_id}:{bot_id}")
    };
    if let Some(cached) = client.state.lock().unwrap().cmd_cache.get(&key).cloned() {
        return Ok(cached);
    }

    let path = if guild_id.is_empty() {
        format!("/channels/{channel_id}/application-command-index")
    } else {
        format!("/guilds/{guild_id}/application-command-index")
    };

    let idx: CommandIndexResp = rest_get(client, &path).await?;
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
    client
        .state
        .lock()
        .unwrap()
        .cmd_cache
        .insert(key, entry.clone());
    Ok(entry)
}

pub(super) async fn post_interaction(
    client: &DiscordClient,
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

    let mut payload = json!({
        "type": 2,
        "application_id": entry.app_id,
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
    });
    if !guild_id.is_empty() {
        payload["guild_id"] = json!(guild_id);
    }

    let form = multipart::Form::new().text("payload_json", payload.to_string());
    let resp = client
        .http
        .post(format!("{API_BASE}/interactions"))
        .header("Authorization", &client.token)
        .header("User-Agent", USER_AGENT)
        .multipart(form)
        .send()
        .await
        .map_err(|e| BumpError::Other(e.to_string()))?;

    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(parse_rate_limit(resp).await);
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(BumpError::Other(format!(
            "discord REST {status} on /interactions: {body}"
        )));
    }
    Ok(())
}

async fn rest_get<T: for<'de> Deserialize<'de>>(
    client: &DiscordClient,
    path: &str,
) -> Result<T, BumpError> {
    let resp = client
        .http
        .get(format!("{API_BASE}{path}"))
        .header("Authorization", &client.token)
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| BumpError::Other(e.to_string()))?;

    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(parse_rate_limit(resp).await);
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
