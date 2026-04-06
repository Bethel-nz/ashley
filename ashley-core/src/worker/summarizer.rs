// ashley-core/src/worker/summarizer.rs
use crate::memory::{
    facts::upsert_fact,
    memvid::MemvidStore,
    turns::{fetch_unsummarized, mark_summarized},
};
use anyhow::Result;
use aurora_db::Aurora;
use serde::Deserialize;

#[allow(dead_code)]
pub struct RawTurn {
    pub user: String,
    pub ashley: String,
}

#[derive(Deserialize)]
pub struct SummaryResponse {
    pub summary: String,
    pub facts: Vec<ExtractedFact>,
}

#[allow(dead_code)]
#[derive(Deserialize)]
pub struct ExtractedFact {
    pub key: String,
    pub value: serde_json::Value,
}

pub fn build_prompt(turns: &[RawTurn]) -> String {
    let conversation = turns
        .iter()
        .enumerate()
        .map(|(i, t)| format!("[Turn {}]\nUser: {}\nAshley: {}", i + 1, t.user, t.ashley))
        .collect::<Vec<_>>()
        .join("\n\n");

    format!(
        r#"You are a memory consolidation agent for Ashley, a personal AI assistant.

Given these conversation turns, produce:
1. A concise summary (2-3 or more sentences) of key topics, decisions, and context
2. A list of discrete facts worth remembering long-term (user preferences, commitments, names, dates)

Respond ONLY with valid JSON in this exact format:
{{"summary": "...", "facts": [{{"key": "...", "value": ...}}]}}

Conversation:
{conversation}"#
    )
}

#[allow(dead_code)]
pub async fn run_once(
    db: &Aurora,
    memvid: &mut MemvidStore,
    api_key: &str,
    model: &str,
    base_url: &str,
) -> Result<()> {
    let raw_turns = fetch_unsummarized(db).await?;
    if raw_turns.is_empty() {
        return Ok(());
    }

    let turns: Vec<RawTurn> = raw_turns
        .iter()
        .map(|t| RawTurn {
            user: t.user_msg.clone(),
            ashley: t.ashley_msg.clone(),
        })
        .collect();

    let prompt = build_prompt(&turns);

    // Call OpenAI-compatible API
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "model": model,
        "messages": [{ "role": "user", "content": prompt }],
        "response_format": { "type": "json_object" }
    });

    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));

    let resp = client
        .post(url)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await?
        .json::<serde_json::Value>()
        .await?;

    let content = resp["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Groq response missing content: {:?}", resp))?;

    let summary_resp: SummaryResponse = serde_json::from_str(content)?;

    // Write episodic frame to Memvid
    let timestamp = chrono::Utc::now().to_rfc3339();
    let session_id = raw_turns
        .first()
        .map(|t| t.session_id.as_str())
        .unwrap_or("unknown");
    memvid.put_frame(&summary_resp.summary, session_id, &timestamp)?;

    // Promote extracted facts to Aurora
    for fact in &summary_resp.facts {
        upsert_fact(db, &fact.key, &fact.value).await?;
    }

    // Mark processed turns as summarized
    let ids: Vec<String> = raw_turns.iter().map(|t| t.id.clone()).collect();
    mark_summarized(db, &ids).await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_summarization_prompt() {
        let turns = vec![
            RawTurn {
                user: "what's my main project".into(),
                ashley: "Project Alpha".into(),
            },
            RawTurn {
                user: "when is it due".into(),
                ashley: "end of April".into(),
            },
        ];
        let prompt = build_prompt(&turns);
        assert!(prompt.contains("Project Alpha"));
        assert!(prompt.contains("end of April"));
        assert!(prompt.contains("summary"));
    }

    #[test]
    fn test_parse_groq_response() {
        let json = r#"{"summary": "Discussed Project Alpha due April.", "facts": [{"key": "deadline", "value": "end of April"}]}"#;
        let parsed: SummaryResponse = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.summary, "Discussed Project Alpha due April.");
        assert_eq!(parsed.facts.len(), 1);
    }
}
