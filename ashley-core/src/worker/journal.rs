use crate::memory::{
    memvid::MemvidStore,
    aql_escape,
};
use anyhow::Result;
use aurora_db::Aurora;
use serde::Deserialize;
use super::summarizer::RawTurn;

#[derive(Deserialize)]
pub struct JournalResponse {
    pub journal_entry: serde_json::Value,
}

pub fn build_journal_prompt(turns: &[RawTurn]) -> String {
    let conversation = turns
        .iter()
        .enumerate()
        .map(|(i, t)| format!("[Turn {}]\nUser: {}\nAshley: {}", i + 1, t.user, t.ashley))
        .collect::<Vec<_>>()
        .join("\n\n");

    format!(
        r#"You are a daily journal summarization agent for Ashley, an AI assistant.
Your task is to write a structured end-of-day entry summarizing the user's activity based on today's conversation logs.

Include:
1. What was worked on today
2. Decisions made
3. Commitments created
4. A brief note on the inferred mood or tone of the user

Respond ONLY with valid JSON in this exact format:
{{"journal_entry": "..."}}

Conversation from today:
{conversation}"#
    )
}

pub async fn run_journal(
    db: &Aurora,
    memvid: &mut MemvidStore,
    api_key: &str,
    model: &str,
    base_url: &str,
) -> Result<()> {
    let now = chrono::Utc::now();
    let start_of_day = now.date_naive().and_hms_opt(0, 0, 0).unwrap().and_utc().to_rfc3339();

    // Fetch turns from today
    let aql = format!(r#"
        query {{
            conversation_turns(where: {{ created_at: {{ gte: "{}" }} }}) {{
                user_msg ashley_msg
            }}
        }}
    "#, aql_escape(&start_of_day));

    let result = db.execute(aql).await?;
    let mut raw_turns = Vec::new();
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        for doc in q.documents {
            raw_turns.push(RawTurn {
                user: doc.data.get("user_msg").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                ashley: doc.data.get("ashley_msg").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            });
        }
    }

    if raw_turns.is_empty() {
        crate::dbg!("worker:journal", "no turns today, skipping");
        return Ok(());
    }

    let prompt = build_journal_prompt(&raw_turns);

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

    let journal_resp: JournalResponse = serde_json::from_str(content)?;

    let journal_entry_str = if journal_resp.journal_entry.is_string() {
        journal_resp.journal_entry.as_str().unwrap().to_string()
    } else {
        serde_json::to_string_pretty(&journal_resp.journal_entry).unwrap_or_default()
    };

    // Store in Memvid as mv2://journal/YYYY-MM-DD
    let today_str = now.format("%Y-%m-%d").to_string();
    let timestamp = now.to_rfc3339();

    memvid.put_journal(&journal_entry_str, &today_str, &timestamp)?;

    crate::dbg!("worker:journal", "journal entry saved for {}", today_str);
    Ok(())
}
