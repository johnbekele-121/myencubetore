//! Pre-extraction privacy filter.
//!
//! Runs before any LLM sees imported text. Sentences touching an excluded
//! category are dropped and only counted, so the extractor never reads them.
//! Patterns are deliberately broad: a false positive drops a harmless sentence,
//! a false negative could store something sensitive.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

const CATEGORIES: &[(&str, &str)] = &[
    (
        "health",
        r"(?i)anxi|depress|therap|insomnia|\bsleep|stress|psychiatr|medicat|prescri|mental|overthink|diagnos|exhaust|adhd|burn-?out|panic",
    ),
    (
        "body",
        r"(?i)\bweigh|\bkg\b|body fat|\bgym\b|muscle|\bskin\b|\bhair\b|beard|wrinkle|appearance|\bdiet\b",
    ),
    (
        "faith",
        r"(?i)christian|muslim|jewish|hindu|buddhis|\bfaith\b|relig|\bgod\b|church|mosque|\bpray",
    ),
    (
        "family",
        r"(?i)\buncle\b|\baunt\b|\bfamily\b|\bmother\b|\bfather\b|\bparents?\b|\bwife\b|\bhusband\b|girlfriend|boyfriend|sibling",
    ),
    (
        "lifestyle",
        r"(?i)\bgaming\b|\bps[45]\b|\bboxing\b|\bmarvel\b|\bmovies?\b|\btyres?\b|\btires?\b",
    ),
];

fn rules() -> &'static [(&'static str, Regex)] {
    static R: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    R.get_or_init(|| {
        CATEGORIES
            .iter()
            .map(|(c, p)| (*c, Regex::new(p).expect("valid pattern")))
            .collect()
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Filtered {
    /// Sentences safe to pass to extraction, in order.
    pub kept: Vec<String>,
    /// Count of dropped sentences per category. The sentences themselves are discarded.
    pub excluded: BTreeMap<String, usize>,
}

/// Split on newlines and sentence-ending punctuation followed by whitespace.
pub fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let mut cur = String::new();
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            cur.push(c);
            if matches!(c, '.' | '!' | '?') && chars.peek().is_some_and(|n| n.is_whitespace()) {
                out.push(cur.trim().to_string());
                cur.clear();
            }
        }
        if !cur.trim().is_empty() {
            out.push(cur.trim().to_string());
        }
    }
    out.retain(|s| !s.is_empty());
    out
}

/// First matching category wins.
pub fn classify(sentence: &str) -> Option<&'static str> {
    rules()
        .iter()
        .find(|(_, re)| re.is_match(sentence))
        .map(|(c, _)| *c)
}

pub fn filter(text: &str) -> Filtered {
    let mut f = Filtered {
        kept: vec![],
        excluded: BTreeMap::new(),
    };
    for s in sentences(text) {
        match classify(&s) {
            Some(c) => *f.excluded.entry(c.to_string()).or_default() += 1,
            None => f.kept.push(s),
        }
    }
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_sensitive_keeps_business() {
        let text = "I build FastAPI services on AWS. I have been stressed and sleeping badly.\n\
                    I go to the gym on Mondays. My family lives abroad.\n\
                    I can give 12 hours a week. I pray every morning. I like boxing.";
        let f = filter(text);
        assert_eq!(
            f.kept,
            vec![
                "I build FastAPI services on AWS.",
                "I can give 12 hours a week."
            ]
        );
        for c in ["health", "body", "family", "faith", "lifestyle"] {
            assert_eq!(f.excluded.get(c), Some(&1), "{c}");
        }
    }

    #[test]
    fn business_terms_are_not_false_positives() {
        for s in [
            "Weekly sales pipeline review with the catering manager.",
            "Godaddy domain and a hairline-thin margin are fine.",
            "Built a skincare-free B2B dashboard for hospitals.",
        ] {
            assert_eq!(classify(s), None, "{s}");
        }
    }

    #[test]
    fn sentence_split() {
        assert_eq!(sentences("A. B? C\nD"), vec!["A.", "B?", "C", "D"]);
        assert_eq!(sentences("v1.2 is out."), vec!["v1.2 is out."]);
    }
}
