// ashley-core/src/memory/schema.rs
use anyhow::Result;
use aurora_db::Aurora;

pub async fn init_schema(db: &Aurora) -> Result<()> {
    db.execute(
        r#"
        schema {
            define collection conversation_turns if not exists {
                session_id: String! @indexed
                user_msg:   String!
                ashley_msg: String!
                tools_used: String!
                summarized: Boolean! @indexed
                created_at: String!
            }

            define collection facts if not exists {
                key:        String! @unique
                value_json: String!
            }

            define collection summary_state if not exists {
                last_summarized_id: String
            }

            define collection commitments if not exists {
                action:     String!
                logic:      String!
                deadline:   String
                status:     String! @indexed
                created_at: String!
            }

            define collection reminders if not exists {
                title:      String!
                body:       String
                remind_at:  String! @indexed
                status:     String! @indexed
                created_at: String!
            }

            define collection plans if not exists {
                name:         String! @indexed
                goal:         String!
                trigger_kind: String! @indexed
                status:       String! @indexed
                created_at:   String! @indexed
                completed_at: String
            }

            define collection plan_steps if not exists {
                plan_id:     String! @indexed
                step_id:     String! @indexed
                tool:        String! @indexed
                status:      String! @indexed
                depends_on:  String!
                input_json:  String!
                result_json: String
                constraints_json: String
                created_at:  String!
                executed_at: String
            }
            define collection goals if not exists {
                title:         String!
                status:        String! @indexed
                progress_note: String
                created_at:    String!
                updated_at:    String! @indexed
            }

            define collection personality_observations if not exists {
                trait:       String! @indexed
                observation: String!
                confidence:  String! @indexed
                created_at:  String!
            }

            define collection people if not exists {
                name:         String! @unique
                display_name: String!
                phone:        String
                email:        String
                aliases_json: String!
                updated_at:   String! @indexed
            }

            define collection tool_usage if not exists {
                tool:       String! @unique
                value_json: String!
            }

            define collection plan_cases if not exists {
                goal:          String! @indexed
                goal_embedding: String!
                steps_json:    String!
                success_count: Int!
                fail_count:    Int!
                created_at:    String! @indexed
                last_used:     String!
            }

            define collection cognitive_params if not exists {
                value_json:    String!
                updated_at:    String!
            }

            define collection epistemic_state if not exists {
                proposition_hash: String! @unique
                value_json:       String!
            }

            define collection utility_weights if not exists {
                value_json: String!
                updated_at: String!
            }

            define collection active_intentions if not exists {
                id:          String! @unique
                description: String!
                desire:      String!
                status:      String! @indexed
                created_at:  String!
            }

            define collection second_order if not exists {
                value_json: String!
                updated_at: String!
            }

            define collection trajectory_pairs if not exists {
                id:         String! @unique
                value_json: String!
                created_at: String!
            }
        }
    "#
        .to_string(),
    )
    .await?;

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

        // Calling twice must be a no-op (if not exists)
        init_schema(&db).await.unwrap();

        let insert_aql = r#"
            mutation {
                insertInto(collection: "conversation_turns", data: {
                    session_id: "sess-1",
                    user_msg:   "hi",
                    ashley_msg: "hey",
                    tools_used: "[]",
                    summarized: false,
                    created_at: "2026-04-05T00:00:00Z"
                }) { id }
            }
        "#
        .to_string();

        let result = db.execute(insert_aql).await.unwrap();
        if let aurora_db::parser::executor::ExecutionResult::Mutation(m) = result {
            assert_eq!(m.affected_count, 1);
        } else {
            panic!("Expected mutation result");
        }

        let query_aql = r#"
            query {
                conversation_turns(where: { session_id: { eq: "sess-1" } }) {
                    user_msg
                }
            }
        "#
        .to_string();

        let result = db.execute(query_aql).await.unwrap();
        if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
            assert_eq!(q.documents.len(), 1);
            assert_eq!(q.documents[0].data["user_msg"].as_str().unwrap(), "hi");
        } else {
            panic!("Expected query result");
        }
    }
}
