use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct UtilityWeights {
    pub w_speed: f32,
    pub w_thoroughness: f32,
    pub w_risk_aversion: f32,
    pub w_innovation: f32,
    pub competence_estimate: f32,
}

impl Default for UtilityWeights {
    fn default() -> Self {
        Self {
            w_speed: 0.5,
            w_thoroughness: 0.5,
            w_risk_aversion: 0.5,
            w_innovation: 0.5,
            competence_estimate: 0.5,
        }
    }
}

pub struct Stereotype {
    pub title: &'static str,
    pub weights: UtilityWeights,
}

const STEREOTYPES: &[Stereotype] = &[
    Stereotype {
        title: "Senior DevOps Engineer",
        weights: UtilityWeights {
            w_speed: 0.4,
            w_thoroughness: 0.8,
            w_risk_aversion: 0.95,
            w_innovation: 0.3,
            competence_estimate: 0.9,
        },
    },
    Stereotype {
        title: "Junior Developer",
        weights: UtilityWeights {
            w_speed: 0.3,
            w_thoroughness: 0.7,
            w_risk_aversion: 0.85,
            w_innovation: 0.6,
            competence_estimate: 0.4,
        },
    },
    Stereotype {
        title: "Data Scientist",
        weights: UtilityWeights {
            w_speed: 0.3,
            w_thoroughness: 0.9,
            w_risk_aversion: 0.6,
            w_innovation: 0.7,
            competence_estimate: 0.75,
        },
    },
    Stereotype {
        title: "Product Manager",
        weights: UtilityWeights {
            w_speed: 0.7,
            w_thoroughness: 0.5,
            w_risk_aversion: 0.5,
            w_innovation: 0.85,
            competence_estimate: 0.5,
        },
    },
    Stereotype {
        title: "CEO / Executive",
        weights: UtilityWeights {
            w_speed: 0.9,
            w_thoroughness: 0.3,
            w_risk_aversion: 0.4,
            w_innovation: 0.9,
            competence_estimate: 0.6,
        },
    },
    Stereotype {
        title: "Security Engineer",
        weights: UtilityWeights {
            w_speed: 0.2,
            w_thoroughness: 0.95,
            w_risk_aversion: 0.98,
            w_innovation: 0.2,
            competence_estimate: 0.85,
        },
    },
    Stereotype {
        title: "Designer / Creative",
        weights: UtilityWeights {
            w_speed: 0.5,
            w_thoroughness: 0.6,
            w_risk_aversion: 0.3,
            w_innovation: 0.95,
            competence_estimate: 0.5,
        },
    },
    Stereotype {
        title: "Researcher / Academic",
        weights: UtilityWeights {
            w_speed: 0.2,
            w_thoroughness: 0.95,
            w_risk_aversion: 0.5,
            w_innovation: 0.8,
            competence_estimate: 0.8,
        },
    },
];

pub fn stereotype_for(title: &str) -> Option<&'static Stereotype> {
    STEREOTYPES
        .iter()
        .find(|s| s.title.eq_ignore_ascii_case(title))
}

pub fn guess_stereotype(query: &str) -> &'static Stereotype {
    let lower = query.to_lowercase();
    if lower.contains("devops")
        || lower.contains("sre")
        || lower.contains("infra")
        || lower.contains("platform")
    {
        return &STEREOTYPES[0];
    }
    if lower.contains("junior") || lower.contains("intern") || lower.contains("trainee") {
        return &STEREOTYPES[1];
    }
    if lower.contains("data")
        || lower.contains("scientist")
        || lower.contains("analyst")
        || lower.contains("ml")
    {
        return &STEREOTYPES[2];
    }
    if lower.contains("product") || lower.contains("program manager") || lower.contains("pm") {
        return &STEREOTYPES[3];
    }
    if lower.contains("ceo")
        || lower.contains("cto")
        || lower.contains("founder")
        || lower.contains("vp")
        || lower.contains("executive")
        || lower.contains("chief")
    {
        return &STEREOTYPES[4];
    }
    if lower.contains("security") || lower.contains("soc") || lower.contains("pentest") {
        return &STEREOTYPES[5];
    }
    if lower.contains("designer")
        || lower.contains("creative")
        || lower.contains("artist")
        || lower.contains("ux")
        || lower.contains("ui")
    {
        return &STEREOTYPES[6];
    }
    if lower.contains("researcher")
        || lower.contains("academic")
        || lower.contains("phd")
        || lower.contains("professor")
        || lower.contains("scientist")
    {
        return &STEREOTYPES[7];
    }
    &STEREOTYPES[0]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_senior_devops_stereotype() {
        let s = guess_stereotype("Senior DevOps Engineer at AWS");
        assert!((s.weights.w_risk_aversion - 0.95).abs() < 0.01);
        assert!((s.weights.competence_estimate - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_junior_developer_stereotype() {
        let s = guess_stereotype("Junior Software Developer");
        assert!((s.weights.competence_estimate - 0.4).abs() < 0.01);
    }

    #[test]
    fn test_fallback_to_devops() {
        let s = guess_stereotype("Unknown Job Title");
        assert_eq!(s.title, "Senior DevOps Engineer");
    }

    #[test]
    fn test_exact_match() {
        let s = stereotype_for("Data Scientist").unwrap();
        assert!((s.weights.w_thoroughness - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_case_insensitive() {
        let s = stereotype_for("data scientist").unwrap();
        assert!((s.weights.w_thoroughness - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_no_match_returns_none() {
        assert!(stereotype_for("Nonexistent Role").is_none());
    }
}
