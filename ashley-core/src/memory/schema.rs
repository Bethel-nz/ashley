// ashley-core/src/memory/schema.rs
use anyhow::Result;
use aurora_db::{Aurora, FieldType};
use aurora_db::types::FieldDefinition;

pub async fn init_schema(db: &Aurora) -> Result<()> {
    // Raw conversation turns — written every turn, summarized by worker
    db.new_collection("conversation_turns", vec![
        ("session_id",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: true,  nullable: false, validations: vec![] }),
        ("user_msg",    FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false, validations: vec![] }),
        ("ashley_msg",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false, validations: vec![] }),
        ("tools_used",  FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false, validations: vec![] }),
        ("summarized",  FieldDefinition { field_type: FieldType::SCALAR_BOOL,   unique: false, indexed: true,  nullable: false, validations: vec![] }),
    ]).await?;

    // Structured facts extracted from conversations
    db.new_collection("facts", vec![
        ("key",        FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: true,  indexed: true,  nullable: false, validations: vec![] }),
        ("value_json", FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: false, validations: vec![] }),
    ]).await?;

    // Single-row checkpoint for the summary worker
    db.new_collection("summary_state", vec![
        ("last_summarized_id", FieldDefinition { field_type: FieldType::SCALAR_STRING, unique: false, indexed: false, nullable: true, validations: vec![] }),
    ]).await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_schema_creates_collections() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db").to_str().unwrap().to_string();
        let db = Aurora::open(&db_path).await.unwrap();
        init_schema(&db).await.unwrap();

        // Insert a turn using AQL
        let insert_aql = r#"
            mutation {
                insertInto(collection: "conversation_turns", data: {
                    session_id: "sess-1",
                    user_msg:   "hi",
                    ashley_msg: "hey",
                    tools_used: "[]",
                    summarized: false
                }) { id }
            }
        "#.to_string();

        let insert_result = db.execute(insert_aql).await.unwrap();
        
        if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = insert_result {
            assert_eq!(m.affected_count, 1);
        } else {
            panic!("Expected mutation result");
        }

        // Query it back separately
        let query_aql = r#"
            query {
                conversation_turns(where: { session_id: { eq: "sess-1" } }) {
                    user_msg
                }
            }
        "#.to_string();

        let query_result = db.execute(query_aql).await.unwrap();
        if let aurora_db::parser::executor::ExecutionResult::Query(q) = query_result {
            assert_eq!(q.documents.len(), 1);
            assert_eq!(q.documents[0].data["user_msg"].as_str().unwrap(), "hi");
        } else {
            panic!("Expected query result");
        }
    }
}
