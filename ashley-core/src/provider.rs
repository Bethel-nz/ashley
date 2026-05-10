use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;
use std::{future::Future, pin::Pin};

pub type ProviderFuture<'a> = Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>>;

pub trait LlmProvider: Send + Sync {
    fn chat_json<'a>(&'a self, model: &'a str, prompt: &'a str) -> ProviderFuture<'a>;

    fn describe_image<'a>(
        &'a self,
        model: &'a str,
        image_bytes: &'a [u8],
        prompt: &'a str,
        max_tokens: u32,
    ) -> ProviderFuture<'a>;
}

#[derive(Clone)]
pub struct OpenAiCompatibleProvider {
    api_key: String,
    base_url: String,
    client: reqwest::Client,
}

impl OpenAiCompatibleProvider {
    pub fn new(api_key: impl Into<String>, base_url: impl Into<String>) -> Self {
        Self {
            api_key: api_key.into(),
            base_url: base_url.into(),
            client: reqwest::Client::new(),
        }
    }

    fn chat_url(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }

    fn extract_message_content(resp: &Value) -> Result<String> {
        resp["choices"][0]["message"]["content"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("provider response missing message content: {resp:?}"))
    }
}

impl LlmProvider for OpenAiCompatibleProvider {
    fn chat_json<'a>(&'a self, model: &'a str, prompt: &'a str) -> ProviderFuture<'a> {
        Box::pin(async move {
            let body = serde_json::json!({
                "model": model,
                "messages": [{ "role": "user", "content": prompt }],
                "response_format": { "type": "json_object" }
            });

            let resp = self
                .client
                .post(self.chat_url())
                .bearer_auth(&self.api_key)
                .json(&body)
                .send()
                .await?
                .json::<Value>()
                .await?;

            Self::extract_message_content(&resp)
        })
    }

    fn describe_image<'a>(
        &'a self,
        model: &'a str,
        image_bytes: &'a [u8],
        prompt: &'a str,
        max_tokens: u32,
    ) -> ProviderFuture<'a> {
        Box::pin(async move {
            let b64 = STANDARD.encode(image_bytes);
            let body = serde_json::json!({
                "model": model,
                "messages": [{
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": { "url": format!("data:image/jpeg;base64,{b64}") }
                        },
                        {
                            "type": "text",
                            "text": prompt
                        }
                    ]
                }],
                "max_tokens": max_tokens
            });

            let resp = self
                .client
                .post(self.chat_url())
                .bearer_auth(&self.api_key)
                .json(&body)
                .send()
                .await?
                .json::<Value>()
                .await?;

            Self::extract_message_content(&resp)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_chat_url_trims_base_url_slash() {
        let provider = OpenAiCompatibleProvider::new("key", "https://example.com/v1/");
        assert_eq!(
            provider.chat_url(),
            "https://example.com/v1/chat/completions"
        );
    }

    #[test]
    fn test_extract_message_content() {
        let resp = serde_json::json!({
            "choices": [{ "message": { "content": "{\"ok\":true}" } }]
        });

        assert_eq!(
            OpenAiCompatibleProvider::extract_message_content(&resp).unwrap(),
            "{\"ok\":true}"
        );
    }

    #[test]
    fn test_extract_message_content_errors_when_missing() {
        let err = OpenAiCompatibleProvider::extract_message_content(&serde_json::json!({}))
            .unwrap_err()
            .to_string();

        assert!(err.contains("missing message content"));
    }
}
