use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const COLOR_SUCCESS: u32 = 0x2EA043;
pub const COLOR_ERROR: u32 = 0xD1242F;
pub const COLOR_INFO: u32 = 0x1F6FEB;

const FLAG_IS_COMPONENTS_V2: u32 = 1 << 15;

pub struct Notification<'a> {
    pub title: &'a str,
    pub description: &'a str,
    pub color: u32,
}

pub fn build_webhook_url(raw: &str) -> Result<String, url::ParseError> {
    let mut u = Url::parse(raw)?;
    u.query_pairs_mut().append_pair("with_components", "true");
    Ok(u.to_string())
}

pub fn build_payload(n: &Notification<'_>) -> serde_json::Value {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    json!({
        "flags": FLAG_IS_COMPONENTS_V2,
        "components": [{
            "type": 17,
            "accent_color": n.color,
            "components": [
                { "type": 10, "content": format!("### {}\n{}", n.title, n.description) },
                { "type": 14, "divider": false, "spacing": 1 },
                { "type": 10, "content": format!("-# <t:{ts}:R>") }
            ]
        }]
    })
}

pub async fn send(client: &reqwest::Client, webhook_url: Option<&str>, n: Notification<'_>) {
    let Some(raw_url) = webhook_url else {
        return;
    };
    let Ok(target) = build_webhook_url(raw_url) else {
        eprintln!("[WARN] invalid webhook URL");
        return;
    };

    match client.post(target).json(&build_payload(&n)).send().await {
        Ok(resp) if !resp.status().is_success() => {
            eprintln!("[WARN] webhook returned status {}", resp.status());
        }
        Err(err) => {
            eprintln!("[WARN] webhook request failed: {err}");
        }
        Ok(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_components_v2_payload_and_url() {
        let u = build_webhook_url("https://discord.com/api/webhooks/1/abc").unwrap();
        assert!(u.contains("with_components=true"));

        let payload = build_payload(&Notification {
            title: "Disboard Bump Sent",
            description: "Triggered `/bump` in <#123>.",
            color: COLOR_SUCCESS,
        });
        assert_eq!(payload["flags"], FLAG_IS_COMPONENTS_V2);
        assert_eq!(payload["components"][0]["type"], 17);
        assert_eq!(payload["components"][0]["accent_color"], COLOR_SUCCESS);
    }
}
