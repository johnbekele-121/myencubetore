//! Navigator search: rank report anchors for a natural-language query.
//!
//! Tokens are lowercased, stopwords dropped, synonyms expanded, then matched by
//! their first six characters (cheap stemming): +1 per hit in the text, +0.5
//! per hit in the label. "weakest/lowest/worst" jumps to the lowest dimension.

use serde::{Deserialize, Serialize};

const STOP: &[&str] = &[
    "the", "and", "for", "are", "was", "what", "where", "which", "who", "how", "show", "take",
    "open", "find", "with", "our", "this", "that", "its", "does", "can", "you", "please", "about",
    "there", "into", "from", "your", "mine", "give", "tell", "see", "look", "let", "want", "need",
    "is", "me", "my", "to", "go",
];

const SYN: &[(&str, &str)] = &[
    ("liable", "liability"),
    ("sick", "liability illness"),
    ("ill", "liability"),
    ("legal", "liability compliance regulat"),
    ("law", "statute regulat"),
    ("money", "revenue economics"),
    ("margin", "revenue economics fee"),
    ("margins", "revenue economics fee"),
    ("rivals", "competit"),
    ("competitors", "competit"),
    ("tender", "tender pzp procurement"),
    ("breakeven", "break-even"),
    ("break", "break-even"),
    ("cost", "cost fee"),
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Doc {
    pub anchor: String,
    pub label: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DimScore {
    pub key: String,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Query {
    pub query: String,
    pub corpus: Vec<Doc>,
    #[serde(default)]
    pub dims: Vec<DimScore>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    4
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hit {
    pub anchor: String,
    pub label: String,
    pub score: f64,
}

/// Lowercase, strip punctuation (keeping letters incl. Polish diacritics, digits and `-`), drop short and stop words, expand synonyms.
pub fn tokens(q: &str) -> Vec<String> {
    let clean: String = q
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                ' '
            }
        })
        .collect();
    clean
        .split_whitespace()
        .filter(|w| w.chars().count() >= 3 && !STOP.contains(w))
        .flat_map(|w| match SYN.iter().find(|(k, _)| *k == w) {
            Some((_, v)) => v.split(' ').map(str::to_string).collect::<Vec<_>>(),
            None => vec![w.to_string()],
        })
        .collect()
}

fn prefix(w: &str) -> String {
    w.chars().take(6).collect()
}

pub fn search(q: &Query) -> Vec<Hit> {
    let lower = q.query.to_lowercase();
    if ["weak", "lowest", "worst"]
        .iter()
        .any(|w| lower.contains(w))
    {
        if let Some(d) = q.dims.iter().min_by(|a, b| a.score.total_cmp(&b.score)) {
            return vec![Hit {
                anchor: format!("dim:{}", d.key),
                label: format!("lowest: {}", d.key),
                score: 10.0,
            }];
        }
    }
    let ts: Vec<String> = tokens(&q.query).iter().map(|t| prefix(t)).collect();
    let mut hits: Vec<Hit> = q
        .corpus
        .iter()
        .map(|d| {
            let (t, l) = (d.text.to_lowercase(), d.label.to_lowercase());
            let s = ts
                .iter()
                .map(|p| {
                    f64::from(u8::from(t.contains(p.as_str())))
                        + if l.contains(p.as_str()) { 0.5 } else { 0.0 }
                })
                .sum();
            Hit {
                anchor: d.anchor.clone(),
                label: d.label.clone(),
                score: s,
            }
        })
        .filter(|h| h.score > 0.0)
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.anchor.cmp(&b.anchor))
    });
    hits.truncate(q.limit);
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn corpus() -> Vec<Doc> {
        let d = |a: &str, l: &str, t: &str| Doc {
            anchor: a.into(),
            label: l.into(),
            text: t.into(),
        };
        vec![
            d(
                "finding:compliance:0",
                "CA-1 · Compliance finding",
                "Donation shield does not cover sales; operator keeps liability.",
            ),
            d(
                "kpi:breakeven",
                "Break-even",
                "break-even at about 33 sites",
            ),
            d(
                "source:11",
                "PZP threshold",
                "public procurement law tender threshold",
            ),
            d(
                "qa:q1",
                "Red Team question",
                "Why wouldn't caterers build this themselves?",
            ),
        ]
    }

    fn q(s: &str) -> Query {
        Query {
            query: s.into(),
            corpus: corpus(),
            dims: vec![],
            limit: 4,
        }
    }

    #[test]
    fn synonyms_route_to_the_right_anchor() {
        assert_eq!(
            search(&q("Show me the liability risk"))[0].anchor,
            "finding:compliance:0"
        );
        assert_eq!(
            search(&q("who is liable if someone gets sick"))[0].anchor,
            "finding:compliance:0"
        );
        assert_eq!(
            search(&q("show the break-even number"))[0].anchor,
            "kpi:breakeven"
        );
        assert_eq!(
            search(&q("open the PZP tender source"))[0].anchor,
            "source:11"
        );
        assert_eq!(
            search(&q("take me to the red team questions"))[0].anchor,
            "qa:q1"
        );
    }

    #[test]
    fn weakest_uses_dims_and_stopwords_alone_match_nothing() {
        let mut x = q("where is the weakest score?");
        x.dims = vec![
            DimScore {
                key: "gtm".into(),
                score: 5.5,
            },
            DimScore {
                key: "market".into(),
                score: 6.0,
            },
        ];
        assert_eq!(search(&x)[0].anchor, "dim:gtm");
        assert!(search(&q("show me the")).is_empty());
    }

    #[test]
    fn tokens_keep_polish_letters() {
        assert_eq!(
            tokens("Zamówień publicznych"),
            vec!["zamówień", "publicznych"]
        );
    }
}
