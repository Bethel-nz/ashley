// ashley-core/src/memory/people.rs
use anyhow::Result;
use aurora_db::{doc, Aurora};

pub struct Contact {
    pub name: String,         // snake_case key, e.g. "john doe"
    pub display_name: String, // original casing, e.g. "John Doe"
    pub phone: Option<String>,
    pub email: Option<String>,
    pub aliases: Vec<String>, // ["John", "Doe"] etc.
}

/// Normalise a human name to a stable snake_case key.
/// "John Doe" → "john_doe", "Mom" → "mom"
pub fn normalise(name: &str) -> String {
    name.trim().to_lowercase().replace(' ', "_")
}

pub async fn upsert_contact(db: &Aurora, contact: &Contact) -> Result<()> {
    let aliases_json = serde_json::to_string(&contact.aliases)?;
    let phone = contact.phone.as_deref().unwrap_or("");
    let email = contact.email.as_deref().unwrap_or("");
    let updated_at = chrono::Utc::now().to_rfc3339();

    // Delete any existing record for this key first (aurora upsert workaround).
    let name_clone1 = contact.name.clone();
    let del = doc!(
        r#"
        mutation($name: String) {
            deleteFrom(collection: "people", where: { name: { eq: $name } }) { _sid }
        }
    "#, { "name": name_clone1 }
    );
    db.execute(del).await?;

    let name_clone2 = contact.name.clone();
    let display_name_clone = contact.display_name.clone();
    let ins = doc!(
        r#"
        mutation($name: String, $display_name: String, $phone: String, $email: String, $aliases_json: String, $updated_at: String) {
            insertInto(collection: "people", data: {
                name:         $name,
                display_name: $display_name,
                phone:        $phone,
                email:        $email,
                aliases_json: $aliases_json,
                updated_at:   $updated_at
            }) { id }
        }
    "#, {
        "name": name_clone2,
        "display_name": display_name_clone,
        "phone": phone,
        "email": email,
        "aliases_json": aliases_json,
        "updated_at": updated_at
    });
    db.execute(ins).await?;
    Ok(())
}

/// Look up a contact by any identifier: name key, display name, or alias.
/// Query is normalised before matching.
pub async fn lookup_contact(db: &Aurora, query: &str) -> Result<Option<Contact>> {
    let key = normalise(query);

    // Fast path: exact key match
    let aql = doc!(
        r#"
        query($key: String) {
            people(where: { name: { eq: $key } }) {
                name display_name phone email aliases_json
            }
        }
    "#, { "key": key }
    );

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        if let Some(doc) = q.documents.into_iter().next() {
            return Ok(Some(doc_to_contact(&doc)));
        }
    }

    // Slow path: scan all and match on display_name or aliases (case-insensitive)
    let all = list_contacts(db).await?;
    let q_lower = query.trim().to_lowercase();
    Ok(all.into_iter().find(|c| {
        c.display_name.to_lowercase() == q_lower
            || c.aliases.iter().any(|a| a.to_lowercase() == q_lower)
    }))
}

pub async fn list_contacts(db: &Aurora) -> Result<Vec<Contact>> {
    let aql = doc!(
        "
        query {
            people { name display_name phone email aliases_json }
        }
    "
    );

    let result = db.execute(aql).await?;
    if let aurora_db::parser::executor::ExecutionResult::Query(q) = result {
        Ok(q.documents
            .into_iter()
            .map(|doc| doc_to_contact(&doc))
            .collect())
    } else {
        Ok(vec![])
    }
}

fn str_field<'a>(data: &'a aurora_db::Document, key: &str) -> &'a str {
    data.data.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

fn doc_to_contact(doc: &aurora_db::Document) -> Contact {
    let name = str_field(doc, "name").to_string();
    let display_name = {
        let d = str_field(doc, "display_name");
        if d.is_empty() {
            name.clone()
        } else {
            d.to_string()
        }
    };
    let phone = {
        let p = str_field(doc, "phone");
        if p.is_empty() {
            None
        } else {
            Some(p.to_string())
        }
    };
    let email = {
        let e = str_field(doc, "email");
        if e.is_empty() {
            None
        } else {
            Some(e.to_string())
        }
    };
    let aliases =
        serde_json::from_str::<Vec<String>>(str_field(doc, "aliases_json")).unwrap_or_default();
    Contact {
        name,
        display_name,
        phone,
        email,
        aliases,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::schema::init_schema;
    use aurora_db::Aurora;
    use tempfile::tempdir;

    async fn fresh_db() -> Aurora {
        let dir = Box::leak(Box::new(tempdir().unwrap()));
        let db = Aurora::open(dir.path().join("test.db").to_str().unwrap())
            .await
            .unwrap();
        init_schema(&db).await.unwrap();
        db
    }

    #[tokio::test]
    async fn test_upsert_and_lookup_by_key() {
        let db = fresh_db().await;
        upsert_contact(
            &db,
            &Contact {
                name: "mum".into(),
                display_name: "Mum".into(),
                phone: Some("+2348012345678".into()),
                email: None,
                aliases: vec!["Mom".into(), "Mother".into()],
            },
        )
        .await
        .unwrap();

        let found = lookup_contact(&db, "mum").await.unwrap().unwrap();
        assert_eq!(found.phone.unwrap(), "+2348012345678");
    }

    #[tokio::test]
    async fn test_lookup_by_alias() {
        let db = fresh_db().await;
        upsert_contact(
            &db,
            &Contact {
                name: "mum".into(),
                display_name: "Mum".into(),
                phone: Some("+2348012345678".into()),
                email: None,
                aliases: vec!["Mom".into(), "Mother".into()],
            },
        )
        .await
        .unwrap();

        let by_alias = lookup_contact(&db, "Mom").await.unwrap().unwrap();
        assert_eq!(by_alias.name, "mum");
    }

    #[tokio::test]
    async fn test_lookup_by_display_name() {
        let db = fresh_db().await;
        upsert_contact(
            &db,
            &Contact {
                name: "john doe".into(),
                display_name: "John Doe".into(),
                phone: Some("+2348099999999".into()),
                email: Some("john.doe@example.com".into()),
                aliases: vec!["doe".into()],
            },
        )
        .await
        .unwrap();

        let found = lookup_contact(&db, "John Doe").await.unwrap().unwrap();
        assert_eq!(found.name, "john doe"); // stored as-is, normalised only for lookup key
        assert_eq!(found.email.unwrap(), "john.doe@example.com");
    }

    #[tokio::test]
    async fn test_upsert_overwrites_existing() {
        let db = fresh_db().await;
        upsert_contact(
            &db,
            &Contact {
                name: "dad".into(),
                display_name: "Dad".into(),
                phone: Some("+234000".into()),
                email: None,
                aliases: vec![],
            },
        )
        .await
        .unwrap();

        upsert_contact(
            &db,
            &Contact {
                name: "dad".into(),
                display_name: "Dad".into(),
                phone: Some("+234999".into()),
                email: None,
                aliases: vec!["Father".into()],
            },
        )
        .await
        .unwrap();

        let found = lookup_contact(&db, "dad").await.unwrap().unwrap();
        assert_eq!(found.phone.unwrap(), "+234999");
        assert_eq!(found.aliases, vec!["Father"]);
    }

    #[tokio::test]
    async fn test_normalise_name() {
        assert_eq!(normalise("Mom"), "mom");
        assert_eq!(normalise("  Dad  "), "dad");
    }

    #[tokio::test]
    async fn test_list_contacts() {
        let db = fresh_db().await;
        for (name, display) in [("mum", "Mum"), ("dad", "Dad")] {
            upsert_contact(
                &db,
                &Contact {
                    name: name.into(),
                    display_name: display.into(),
                    phone: None,
                    email: None,
                    aliases: vec![],
                },
            )
            .await
            .unwrap();
        }
        let all = list_contacts(&db).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn test_missing_contact_returns_none() {
        let db = fresh_db().await;
        let result = lookup_contact(&db, "ghost").await.unwrap();
        assert!(result.is_none());
    }
}
