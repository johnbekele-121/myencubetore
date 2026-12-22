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

/// Polish rules, matched on lowercase text with Polish letters folded to ASCII (see `fold_pl`). Mirrors
/// `_PL_RULES` in services/profile/src/mye_profile/sensitivity.py. No lookaround, no nested quantifiers.
const PL_CATEGORIES: &[(&str, &str)] = &[
    (
        "family",
        r#"\bzon(?:a|y|ie|o|ami)\b|\b(?:mam|ma|mamy|mial|miala|moja|swoja|kocham|poslubil\w*)\s+zone\b|\bmaz\b|\bmez(?:a|owi|em|u)\b|\bzonat\w*|\bzamezn\w*|\bmalzon\w*|\bmalzenst\w*|\bdziec(?:i|k)\w*|\bcor(?:ka|ke|ki|ce|ko)\b|\bsyn(?:a|owi|em|u|owie|ow)?\b|\bsynow\w*|\brodzin\w*|\brodzic\w*|\brodzen\w*|\bkrewn\w*|\bmam(?:a|ie|e|o)\b|\bmatk\w*|\btat(?:a|o|e|y|usi\w*)\b|\btacie\b|\bojc\w*|\bbrat(?:a|u|em|owi|ow|ami)?\b|\bbratan\w*|\bbracia\b|\bbraci\b|\bsiostr\w*|\bsiostrzen\w*|\bpartnerk\w*|\bnarzeczon\w*|\bnarzeczen\w*|\bdziewczyn\w*|\bchlopak(?:a|iem|u)?\b|\bwnuk\w*|\bwnucz\w*|\bbabci\w*|\bbabc\w*|\bdziadk\w*|\bdziadek\b|\bciocia\b|\bcioci\w*|\bwuj\w*|\bkuzyn\w*|\btesc\w*|\bslub(?:ie|em|u|y|a)?\b|\brozwod\w*|\bwdow\w*|\bstan\w* cywiln\w*|\bsamotn\w* (?:matk|ojc)\w*"#,
    ),
    (
        "faith",
        r#"\bkatolik\w*|\bkatolic\w*|\bprawoslaw\w*|\bewangelick\w*|\bprotestan\w*|\bluteran\w*|\bmuzulman\w*|\bislam\w*|\bzyd(?:a|owi|em|zi|ow|ami|owsk\w*)?\b|\bbuddyzm\w*|\bbuddys\w*|\bhinduis\w*|\bwiara\b|\bwiary\b|\bwierzac\w*|\bniewierzac\w*|\bwyznani\w*|\bbog(?:a|u|iem|owi)?\b|\bkosci(?:ol|el)\w*|\bmodl\w*|\bmeczet\w*|\bsynagog\w*|\bcerkie\w*|\bcerkw\w*|\bparafi\w*|\bksiadz\w*|\bksiez(?:a|om|ami|ach)\b|\bmsz[aey]\b|\bateis\w*|\bagnosty\w*|\brelig\w*|\bjehow\w*|\bchrzescij\w*|\bchrzest\w*|\bchrzci\w*|\bkomuni[aei]\b|\bbierzmow\w*|\bbibli(?:a|i|e)\b|\bkoran\w*|\bsikh\w*|\bmormon\w*"#,
    ),
    (
        "age",
        r#"\bmam\s+(?:\d{1,3}|(?:dwadziescia|trzydziesci|czterdziesci|piecdziesiat|szescdziesiat|siedemdziesiat|osiemdziesiat)(?:\s+\w+)?|\w+nascie|dziesiec)\s+lat(?:a)?\b|\bukonczyl(?:em|am)\s+\d{1,3}\b|\b(?:jestem|mam|ma)\s+\d{1,3}\s*-?\s*letni\w*|\b\d{1,3}\s*-?\s*lat(?:ek|ka|ki|kiem|kowie|kow)\b|\burodz(?:il\w*|on\w*|in\w*|enia|enie)\b|\bdata urodzenia\b|\brocznik\w*|\bw wieku\s+(?:\d|\w+\s+lat)|\bwiek\s*[:=]\s*\d|\bemeryt\w*|\bna emerytur\w*|\b(?:dwudziest|trzydziest|czterdziest|piecdziesiat)(?:k[aeiu]|ce)\b"#,
    ),
    (
        "nationality",
        r#"\bnarodowos\w*|\bobywatel(?:stw|k)\w*|\bobywatel(?:a|owi|em|u|e|i)?\b|\bpochodze\b|\bz pochodzenia\b|\bimigr\w*|\bemigr\w*|\bcudzoziem\w*|\bplec\b|\bplci\b|\b(?:jestem|bylem|bylam|jestesmy|bylismy)\s+(?:(?:rodowit\w*|bardzo|dumn\w*)\s+)?(?:polak|polk|niemiec|niemc|niemk|francuz|anglik|angielk|amerykan|rosjan|ukrain|bialorus|czech|czesz|slowak|slowacz|wegier|wegrz|rumun|bulgar|grek|grecz|turek|turc|turczyn|hiszpan|wlosz|wloch|portugal|holender|belg|szwajcar|austriak|szwed|norweg|dunczyk|dunk|finlandk|litwin|litew|lotysz|estonk|estonc|chinczyk|chink|japon|koreanczyk|koreank|hindus|pakistan|iranczyk|irank|izrael|arab|egipcj|marokan|nigeryj|kenij|etiop|brazylij|meksyk|argentyn|kolumbij|chilij|peruwi|wenezuel|kanadyj|australij|wietnam|tajk|filipin|indonezyj|malezyj|singapur|syry|afgan|nepal|kubanc|kubank|zyd|polsk|niemieck|francusk|angielsk|brytyjsk|amerykansk|rosyjsk|ukrainsk|bialorusk|czesk|slowack|wegiersk|rumunsk|bulgarsk|grecki|grecka|turecki|turecka|hiszpansk|wloski|wloska|portugalsk|holendersk|belgijsk|szwajcarsk|austriack|szwedzk|norwesk|dunsk|litewsk|lotewsk|estonsk|chinsk|japonsk|koreansk|indyjsk|pakistansk|iransk|izraelsk|arabsk|egipsk|marokansk|nigeryjsk|brazylijsk|meksykansk|kanadyjsk|wietnamsk)\w*|\bz pochodzenia\s+(?:polak|polk|niemiec|niemc|niemk|francuz|anglik|angielk|amerykan|rosjan|ukrain|bialorus|czech|czesz|slowak|slowacz|wegier|wegrz|rumun|bulgar|grek|grecz|turek|turc|turczyn|hiszpan|wlosz|wloch|portugal|holender|belg|szwajcar|austriak|szwed|norweg|dunczyk|dunk|finlandk|litwin|litew|lotysz|estonk|estonc|chinczyk|chink|japon|koreanczyk|koreank|hindus|pakistan|iranczyk|irank|izrael|arab|egipcj|marokan|nigeryj|kenij|etiop|brazylij|meksyk|argentyn|kolumbij|chilij|peruwi|wenezuel|kanadyj|australij|wietnam|tajk|filipin|indonezyj|malezyj|singapur|syry|afgan|nepal|kubanc|kubank|zyd|polsk|niemieck|francusk|angielsk|brytyjsk|amerykansk|rosyjsk|ukrainsk|bialorusk|czesk|slowack|wegiersk|rumunsk|bulgarsk|grecki|grecka|turecki|turecka|hiszpansk|wloski|wloska|portugalsk|holendersk|belgijsk|szwajcarsk|austriack|szwedzk|norwesk|dunsk|litewsk|lotewsk|estonsk|chinsk|japonsk|koreansk|indyjsk|pakistansk|iransk|izraelsk|arabsk|egipsk|marokansk|nigeryjsk|brazylijsk|meksykansk|kanadyjsk|wietnamsk)\w*|\b(?:polak|polk|niemiec|niemc|niemk|francuz|anglik|angielk|amerykan|rosjan|ukrain|bialorus|czech|czesz|slowak|slowacz|wegier|wegrz|rumun|bulgar|grek|grecz|turek|turc|turczyn|hiszpan|wlosz|wloch|portugal|holender|belg|szwajcar|austriak|szwed|norweg|dunczyk|dunk|finlandk|litwin|litew|lotysz|estonk|estonc|chinczyk|chink|japon|koreanczyk|koreank|hindus|pakistan|iranczyk|irank|izrael|arab|egipcj|marokan|nigeryj|kenij|etiop|brazylij|meksyk|argentyn|kolumbij|chilij|peruwi|wenezuel|kanadyj|australij|wietnam|tajk|filipin|indonezyj|malezyj|singapur|syry|afgan|nepal|kubanc|kubank|zyd|polsk|niemieck|francusk|angielsk|brytyjsk|amerykansk|rosyjsk|ukrainsk|bialorusk|czesk|slowack|wegiersk|rumunsk|bulgarsk|grecki|grecka|turecki|turecka|hiszpansk|wloski|wloska|portugalsk|holendersk|belgijsk|szwajcarsk|austriack|szwedzk|norwesk|dunsk|litewsk|lotewsk|estonsk|chinsk|japonsk|koreansk|indyjsk|pakistansk|iransk|izraelsk|arabsk|egipsk|marokansk|nigeryjsk|brazylijsk|meksykansk|kanadyjsk|wietnamsk)\w*\s+(?:obywatelstw|paszport|pochodzeni|narodowos)\w*"#,
    ),
    (
        "health",
        r#"\bdepresj\w*|\bdepresyjn\w*|\blek(?:i|ow|u|iem|ach|ami)?\b|\bleczeni\w*|\bleczy\w*|\bterapi\w*|\bterapeut\w*|\bpsycholog\w*|\bpsychiatr\w*|\bpsychoterap\w*|\bpsychiczn\w*|\bchoruj\w*|\bchor(?:y|a|e|ego|ej|ym|ych)\b|\bchorob\w*|\bnerwic\w*|\blekarz\w*|\bzdrowotn\w*|\bstan\w* zdrowia\b|\bze zdrowiem\b|\b(?:lezal\w*|bylem|bylam|trafil\w*|jestem)\s+w\s+szpitalu\b|\bwypalen\w*|\b(?:ze|za)?stres\w*|\bbezsenn\w*|\bpanik\w*|\bataki? (?:paniki|lek\w*)|\bzaburzen\w*\s+(?:lekow|nastroj|odzywiani|snu|psych|osobowosc|afektyw)\w*|\bautyzm\w*|\bautystyc\w*|\bepilepsj\w*|\bcukrzyc\w*|\bnowotwor\w*|\bchemioterap\w*|\bdiagnoz\w*|\bniepelnosprawn\w*|\bciaz\w*|\bporod\w*|\balergi\w*|\bastm\w*|\buzalezn\w*|\bnalog(?:i|u|iem|ow)?\b|\balkoholizm\w*|\balkoholik\w*|\bsamobojcz\w*|\bsamobojstw\w*|\bsamopoczuci\w*|\bwyczerpan\w*|\bprzemeczen\w*|\bprzewlekl\w*|\bcierpi\w*\s+na\b|\bcierpie\s+na\b|\bboli mnie\b|\bmam bol\w*|\bzmeczen\w*"#,
    ),
    (
        "body",
        r#"\bwygladam\b|\bmoj(?:a|ego|ej|ym)?\s+wyglad\w*|\bwyglad\s+zewnetrzn\w*|\bmoja waga\b|\bwaga ciala\b|\bwaze\b|\bwazy\b|\bwazenie\b|\bmam\s+\d{2,3}\s*(?:cm|kg)\b|\b\d{2,3}\s*kg\b|\b\d{3}\s*cm\b|\bwzrost\s*[:=]\s*\d|\bmoj wzrost\b|\bnadwag\w*|\botylo\w*|\bchudn\w*|\bschudn\w*|\bodchudz\w*|\bdiet\w*|\bsilown\w*|\bmiesnie\b|\bmiesien\b|\bmiesni(?:ach|ami)\b|\bwlos\w*|\bbrod(?:a|y|e|zie)\b|\bzarost\b|\bzmarszcz\w*|\bmoja skora\b|\bcera\b|\bcery\b|\btrzadzik\w*|\bprzystojn\w*|\bbrzydk\w*|\buroda\b|\burody\b|\btatuaz\w*|\bblizn\w*|\bpiegi\b|\bjestem\s+(?:bardzo\s+)?(?:ladn|wysok|niski|niska|gruby|gruba|szczupl|chud|otyl)\w*"#,
    ),
    (
        "lifestyle",
        r#"\bgry komputerow\w*|\bgram w gry\b|\bgram na konsol\w*|\bboks(?:u|em)?\b|\bfilm(?:y|ow|ach|ami)\b|\bwegan\w*|\bwegetarian\w*|\bhalal\b|\bkoszern\w*|\bopon(?:a|y|e|ach)\b"#,
    ),
    (
        "orientation",
        r#"\bgej(?:em|a|u|ami)?\b|\blesbij\w*|\bbiseksual\w*|\bhomoseksual\w*|\btransplciow\w*|\borientacj\w* seksualn\w*"#,
    ),
    (
        "political",
        r#"\bpolityczn\w*|\bglosowal\w*|\bglosuje\b|\blewicow\w*|\bprawicow\w*|\bkonserwatyw\w*|\bsocjalis\w*|\bkomunis\w*"#,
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

fn pl_rules() -> &'static [(&'static str, Regex)] {
    static R: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    R.get_or_init(|| {
        PL_CATEGORIES
            .iter()
            .map(|(c, p)| (*c, Regex::new(p).expect("valid pattern")))
            .collect()
    })
}

/// Lowercase with Polish letters mapped to ASCII, so "żonę" and "zone" hit the same Polish pattern.
fn fold_pl(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'ą' => 'a',
            'ć' => 'c',
            'ę' => 'e',
            'ł' => 'l',
            'ń' => 'n',
            'ó' => 'o',
            'ś' => 's',
            'ź' | 'ż' => 'z',
            c => c,
        })
        .collect()
}

/// First matching category wins: the English rules on the raw sentence, then the Polish rules on the folded one.
pub fn classify(sentence: &str) -> Option<&'static str> {
    if let Some((c, _)) = rules().iter().find(|(_, re)| re.is_match(sentence)) {
        return Some(*c);
    }
    let folded = fold_pl(sentence);
    pl_rules()
        .iter()
        .find(|(_, re)| re.is_match(&folded))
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

    /// Synthetic Polish sentences, each with its diacritic-free spelling right behind it.
    const PL_SENSITIVE: &[(&str, &str, &str)] = &[
        (
            "family",
            "Mam żonę i dwoje dzieci.",
            "Mam zone i dwoje dzieci.",
        ),
        (
            "family",
            "Moja córka ma pokój obok.",
            "Moja corka ma pokoj obok.",
        ),
        (
            "family",
            "Mój brat i siostra mieszkają daleko.",
            "Moj brat i siostra mieszkaja daleko.",
        ),
        ("family", "Jestem po rozwodzie.", "Jestem po rozwodzie."),
        ("faith", "Jestem katolikiem.", "Jestem katolikiem."),
        (
            "faith",
            "Chodzę do kościoła w niedzielę.",
            "Chodze do kosciola w niedziele.",
        ),
        ("faith", "Moja wiara jest ważna.", "Moja wiara jest wazna."),
        ("age", "Mam 34 lata.", "Mam 34 lata."),
        (
            "age",
            "Mam trzydzieści cztery lata.",
            "Mam trzydziesci cztery lata.",
        ),
        (
            "age",
            "Urodziłem się w małym mieście.",
            "Urodzilem sie w malym miescie.",
        ),
        ("age", "Jestem rocznik 1990.", "Jestem rocznik 1990."),
        ("age", "Pracuję w wieku 40 lat.", "Pracuje w wieku 40 lat."),
        ("nationality", "Jestem Ukrainką.", "Jestem Ukrainka."),
        ("nationality", "Jestem Polakiem.", "Jestem Polakiem."),
        (
            "nationality",
            "Jestem polskim przedsiębiorcą.",
            "Jestem polskim przedsiebiorca.",
        ),
        (
            "nationality",
            "Moja narodowość nie ma znaczenia.",
            "Moja narodowosc nie ma znaczenia.",
        ),
        ("health", "Choruję na depresję.", "Choruje na depresje."),
        (
            "health",
            "Leczę się psychiatrycznie.",
            "Leczę się psychiatrycznie.",
        ),
        (
            "health",
            "Mam nerwicę i bezsenność.",
            "Mam nerwice i bezsennosc.",
        ),
        (
            "body",
            "Mam 180 cm wzrostu i 80 kg.",
            "Mam 180 cm wzrostu i 80 kg.",
        ),
        ("body", "Jestem przystojny.", "Jestem przystojny."),
        ("body", "Chodzę na siłownię.", "Chodze na silownie."),
    ];

    #[test]
    fn polish_sensitive_sentences_are_dropped_with_and_without_diacritics() {
        for (cat, with, without) in PL_SENSITIVE {
            for s in [with, without] {
                assert!(classify(s).is_some(), "{cat}: {s}");
            }
        }
    }

    #[test]
    fn polish_categories_are_counted_not_kept() {
        let text = "Prowadzę sklep internetowy. Mam żonę i dwoje dzieci. Jestem katolikiem. Mam 34 lata.\n\
                    Jestem Ukrainką. Choruję na depresję. Buduję API w Rust.";
        let f = filter(text);
        assert_eq!(
            f.kept,
            vec!["Prowadzę sklep internetowy.", "Buduję API w Rust."]
        );
        for c in ["family", "faith", "age", "nationality", "health"] {
            assert_eq!(f.excluded.get(c), Some(&1), "{c}");
        }
    }

    #[test]
    fn polish_business_sentences_are_kept() {
        for s in [
            "Prowadzę sklep internetowy z odzieżą od 5 lat.",
            "Prowadze sklep internetowy z odzieza od 5 lat.",
            "Zbudowałem zespół 12 inżynierów.",
            "Zbudowalem zespol 12 inzynierow.",
            "Sprzedaż wzrosła o 30% w 2023.",
            "Sprzedaz wzrosla o 30% w 2023.",
            "Mamy 200 klientów i przychód rośnie.",
            "To był przełom w XXI wieku dla branży logistycznej.",
            "Polska firma logistyczna szuka dostawców.",
            "Wzrost przychodów w drugim kwartale.",
            "Zarządzałem budżetem i kontaktem z dostawcami w Polsce.",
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
