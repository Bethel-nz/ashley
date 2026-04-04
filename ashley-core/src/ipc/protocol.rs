// ashley-core/src/ipc/protocol.rs
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Recall { query: String, top_k: u8 },
    AppendTurn {
        session_id: String,
        user_msg: String,
        ashley_msg: String,
        tools_used: Vec<String>,
    },
    UpsertFact {
        key: String,
        value: serde_json::Value,
    },
    Query { aql: String },
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Response {
    pub ok: bool,
    pub data: Option<serde_json::Value>,
    pub error: Option<String>,
}

impl Response {
    pub fn ok(data: serde_json::Value) -> Self {
        Self { ok: true, data: Some(data), error: None }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self { ok: false, data: None, error: Some(msg.into()) }
    }
}

/// Encodes a payload with a 4-byte big-endian length prefix.
pub fn encode_frame(payload: &[u8]) -> Vec<u8> {
    let len = (payload.len() as u32).to_be_bytes();
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&len);
    frame.extend_from_slice(payload);
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_recall_request_roundtrip() {
        let req = Request::Recall { query: "past tasks".into(), top_k: 8 };
        let bytes = rmp_serde::to_vec_named(&req).unwrap();
        let decoded: Request = rmp_serde::from_slice(&bytes).unwrap();
        match decoded {
            Request::Recall { query, top_k } => {
                assert_eq!(query, "past tasks");
                assert_eq!(top_k, 8);
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn test_response_roundtrip() {
        let resp = Response {
            ok: true,
            data: Some(serde_json::json!({ "episodes": [] })),
            error: None,
        };
        let bytes = rmp_serde::to_vec_named(&resp).unwrap();
        let decoded: Response = rmp_serde::from_slice(&bytes).unwrap();
        assert!(decoded.ok);
    }

    #[test]
    fn test_frame_encode_decode() {
        let payload = b"hello world";
        let frame = encode_frame(payload);
        assert_eq!(&frame[..4], &(payload.len() as u32).to_be_bytes());
        assert_eq!(&frame[4..], payload);
    }
}
