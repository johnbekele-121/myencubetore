# ruff: noqa: RUF001
# ruff: noqa: E501
"""Pre-extraction privacy filter. Runs before any model sees imported text.

Deterministic and model-free. A sentence is dropped when the Rust `sensitivity.filter` engine op OR the full
Python rule set (`_CORE`, a port of the engine's categories, plus `_EXTRA`) matches it. The engine is
therefore a floor, never the ceiling. Matching happens on normalized text (NFKC, zero-width characters
removed, casefold, Latin lookalikes folded), with hyphenated line breaks and wrapped lines joined first.
Oversized sentences are dropped unexamined (`oversize`): that also bounds regex work.

Dropped text is never returned, stored or logged: callers get `{category: count}`.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

log = logging.getLogger(__name__)

MAX_SENTENCE = 1000

_NATIONS = (
    "polish|german|french|american|british|english|scottish|welsh|irish|spanish|italian|portuguese|dutch|belgian|swiss"
    "|austrian|swedish|norwegian|danish|finnish|icelandic|russian|ukrainian|belarusian|czech|slovak|hungarian|romanian"
    "|bulgarian|greek|turkish|serbian|croatian|slovenian|lithuanian|latvian|estonian|chinese|japanese|korean|indian"
    "|pakistani|bangladeshi|iranian|iraqi|israeli|arab|saudi|egyptian|moroccan|nigerian|kenyan|ethiopian|ghanaian"
    "|south african|brazilian|mexican|argentine|argentinian|colombian|chilean|peruvian|venezuelan|canadian|australian"
    "|new zealander|vietnamese|thai|filipino|indonesian|malaysian|singaporean|syrian|afghan|nepalese|sri lankan|cuban"
)

# Python port of engines/sensitivity (also the fallback when the engine is unavailable), widened.
_CORE: tuple[tuple[str, str], ...] = (
    ("health", r"anxi|depress|therap|insomnia|\bsleep|stress|psychiatr|medicat|prescri|mental|overthink"
               r"|diagnos|exhaust|adhd|burn-?out|panic|medical|illness|disease|disabilit|surgery|surgical|pregnan"
               r"|cancer|diabet|\bhiv\b|bipolar|autis|epilep|\bchronic|remission|\bsick\b|\bhospitali[sz]"),
    ("body", r"\bweigh|\bkg\b|body fat|\bgym\b|muscle|\bskin\b|\bhair\b|beard|wrinkle|appearance|\bdiet\b"
             r"|\bheight\b|\btall\b|good-looking|attractive|\bfoot tall\b|\bcm tall\b|\bobese|\boverweight"),
    ("faith", r"christian|muslim|jewish|hindu|buddhis|\bfaith\b|relig|\bgod\b|church|mosque|\bpray"
              r"|atheis|\bsikh\b|synagogue|\btemple\b|\bcatholic|\bprotestant|\bjehovah|\bmormon"),
    ("family", r"\buncle\b|\baunt\b|\bfamily\b|\bmother\b|\bfather\b|\bparents?\b|\bwife\b|\bhusband\b"
               r"|girlfriend|boyfriend|sibling|\bmarried\b|\bchildren\b|\bkids?\b|\bson\b"
               r"|\bdaughter\b|\bbrother\b|\bsister\b|\bmarital\b|\bdivorc|\bwidow|\bspouse\b|\bpartner and i\b|\bmy baby\b"),
    ("lifestyle", r"\bgaming\b|\bps[45]\b|\bboxing\b|\bmarvel\b|\bmovies?\b|\btyres?\b|\btires?\b"
                  r"|\bvegan|\bvegetarian|\bhalal\b|\bkosher\b"),
    ("orientation", r"\bgay\b|lesbian|\blgbt|transgender|sexual orientation|\bqueer\b|bisexual|\bhomosexual|\basexual|\btrans (?:man|woman)\b"),
)

_EMAIL = re.compile(r"[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,63}|@\w{3,}")

_EXTRA: tuple[tuple[str, str], ...] = (
    ("contact", r"\+\d[\d\s().-]{7,20}\d|\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{3,4}\b|\b\d{9,}\b|\bphone\b|\bmobile number\b"
                r"|\be-?mail\b|\btelegram\b|\bwhatsapp\b|\bsignal handle\b|linkedin\.com|github\.com/|twitter\.com"
                r"|\bx\.com/|\bfacebook\b|\binstagram\b"),
    ("address", r"\bhome address\b|\bi live (?:at|in)\b|\blives? at\b|\bpostcode\b|\bpostal code\b|\bzip ?code\b"
                r"|\b\d{1,5}\s+(?:[a-z]{1,20}\s+){1,3}(?:street|st|road|rd|avenue|ave|lane|ln|boulevard|blvd"
                r"|drive|dr)\b|\b\d{2}-\d{3}\b"),
    ("government_id", r"\bssn\b|social security|\bpassport\b|national id|\bid card\b|\bpesel\b|\bnip\b|tax id"
                      r"|driver'?s licen[cs]e|\bvisa\b|residence permit|\biban\b|\bsort code\b|\d{3}-\d{2}-\d{4}"
                      r"|(?<!\d)(?:\d[ -]?){13,19}(?!\d)"),
    ("political", r"democrat|republican|conservative|\bliberal\b|socialis|communis|\bparty member\b|political"
                  r"|\bvoted?\b|\belection|left-wing|right-wing|\bactivis|\bunion member\b"),
    ("nationality", rf"nationality|\bcitizen|\bnative of\b|\bborn in\b|\bethnic|\brace\b|\bimmigra|\bgender\b"
                    rf"|\bcountry of origin\b|\bmother tongue\b"
                    rf"|\b(?:i am|i'm|im|we are|we're|am)\s+(?:an?\s+)?(?:{_NATIONS})\b"
                    rf"|\b(?:{_NATIONS})\s+(?:national|citizen|native|passport|origin|descent)\b"),
    ("age", r"\bbirthday\b|\bdate of birth\b|\bdob\b|\bborn\b|\bage\b|\baged\b|\b\d{1,2}\s*[- ]?(?:years?|yrs?)"
            r"[- ]?old\b|\b\d{1,2}\s*y/?o\b|\bin my (?:early |mid |late )?(?:twenties|thirties|forties|fifties)\b"
            r"|\b(?:i am|i'm|im)\s+\d{2}\b|\b\d{2}\s+years?\b(?!\s+(?:of|in|as|at|with|on|experience|building|working|ago))"),
)

# Polish rules (mirror `PL_CATEGORIES` in engines/sensitivity). Matched on text with Polish letters folded to
# ASCII (`fold_pl`), so the diacritic and the diacritic-free spelling hit the same pattern. Same safety rules as
# above: no lookaround, no nested quantifiers.
_PL_NOUN = (
    "polak|polk|niemiec|niemc|niemk|francuz|anglik|angielk|amerykan|rosjan|ukrain|bialorus|czech|czesz|slowak"
    "|slowacz|wegier|wegrz|rumun|bulgar|grek|grecz|turek|turc|turczyn|hiszpan|wlosz|wloch|portugal|holender"
    "|belg|szwajcar|austriak|szwed|norweg|dunczyk|dunk|finlandk|litwin|litew|lotysz|estonk|estonc|chinczyk"
    "|chink|japon|koreanczyk|koreank|hindus|pakistan|iranczyk|irank|izrael|arab|egipcj|marokan|nigeryj"
    "|kenij|etiop|brazylij|meksyk|argentyn|kolumbij|chilij|peruwi|wenezuel|kanadyj|australij|wietnam|tajk"
    "|filipin|indonezyj|malezyj|singapur|syry|afgan|nepal|kubanc|kubank|zyd"
)
_PL_ADJ = (
    "polsk|niemieck|francusk|angielsk|brytyjsk|amerykansk|rosyjsk|ukrainsk|bialorusk|czesk|slowack|wegiersk"
    "|rumunsk|bulgarsk|grecki|grecka|turecki|turecka|hiszpansk|wloski|wloska|portugalsk|holendersk|belgijsk"
    "|szwajcarsk|austriack|szwedzk|norwesk|dunsk|litewsk|lotewsk|estonsk|chinsk|japonsk|koreansk|indyjsk"
    "|pakistansk|iransk|izraelsk|arabsk|egipsk|marokansk|nigeryjsk|brazylijsk|meksykansk|kanadyjsk|wietnamsk"
)
_PL_CTX = r"(?:jestem|bylem|bylam|jestesmy|bylismy)"

_PL_RULES = (
    ("family", r"\bzon(?:a|y|ie|o|ami)\b|\b(?:mam|ma|mamy|mial|miala|moja|swoja|kocham|poslubil\w*)\s+zone\b"
               r"|\bmaz\b|\bmez(?:a|owi|em|u)\b|\bzonat\w*|\bzamezn\w*|\bmalzon\w*|\bmalzenst\w*"
               r"|\bdziec(?:i|k)\w*|\bcor(?:ka|ke|ki|ce|ko)\b|\bsyn(?:a|owi|em|u|owie|ow)?\b|\bsynow\w*"
               r"|\brodzin\w*|\brodzic\w*|\brodzen\w*|\bkrewn\w*|\bmam(?:a|ie|e|o)\b|\bmatk\w*"
               r"|\btat(?:a|o|e|y|usi\w*)\b|\btacie\b|\bojc\w*|\bbrat(?:a|u|em|owi|ow|ami)?\b|\bbratan\w*|\bbracia\b|\bbraci\b"
               r"|\bsiostr\w*|\bsiostrzen\w*|\bpartnerk\w*|\bnarzeczon\w*|\bnarzeczen\w*|\bdziewczyn\w*"
               r"|\bchlopak(?:a|iem|u)?\b|\bwnuk\w*|\bwnucz\w*|\bbabci\w*|\bbabc\w*|\bdziadk\w*|\bdziadek\b"
               r"|\bciocia\b|\bcioci\w*|\bwuj\w*|\bkuzyn\w*|\btesc\w*|\bslub(?:ie|em|u|y|a)?\b|\brozwod\w*"
               r"|\bwdow\w*|\bstan\w* cywiln\w*|\bsamotn\w* (?:matk|ojc)\w*"),
    ("faith", r"\bkatolik\w*|\bkatolic\w*|\bprawoslaw\w*|\bewangelick\w*|\bprotestan\w*|\bluteran\w*"
              r"|\bmuzulman\w*|\bislam\w*|\bzyd(?:a|owi|em|zi|ow|ami|owsk\w*)?\b|\bbuddyzm\w*|\bbuddys\w*"
              r"|\bhinduis\w*|\bwiara\b|\bwiary\b|\bwierzac\w*|\bniewierzac\w*|\bwyznani\w*"
              r"|\bbog(?:a|u|iem|owi)?\b|\bkosci(?:ol|el)\w*|\bmodl\w*|\bmeczet\w*|\bsynagog\w*|\bcerkie\w*"
              r"|\bcerkw\w*|\bparafi\w*|\bksiadz\w*|\bksiez(?:a|om|ami|ach)\b|\bmsz[aey]\b|\bateis\w*"
              r"|\bagnosty\w*|\brelig\w*|\bjehow\w*|\bchrzescij\w*|\bchrzest\w*|\bchrzci\w*|\bkomuni[aei]\b"
              r"|\bbierzmow\w*|\bbibli(?:a|i|e)\b|\bkoran\w*|\bsikh\w*|\bmormon\w*"),
    ("age", r"\bmam\s+(?:\d{1,3}|(?:dwadziescia|trzydziesci|czterdziesci|piecdziesiat|szescdziesiat"
            r"|siedemdziesiat|osiemdziesiat)(?:\s+\w+)?|\w+nascie|dziesiec)\s+lat(?:a)?\b"
            r"|\bukonczyl(?:em|am)\s+\d{1,3}\b|\b(?:jestem|mam|ma)\s+\d{1,3}\s*-?\s*letni\w*"
            r"|\b\d{1,3}\s*-?\s*lat(?:ek|ka|ki|kiem|kowie|kow)\b|\burodz(?:il\w*|on\w*|in\w*|enia|enie)\b"
            r"|\bdata urodzenia\b|\brocznik\w*|\bw wieku\s+(?:\d|\w+\s+lat)|\bwiek\s*[:=]\s*\d"
            r"|\bemeryt\w*|\bna emerytur\w*"
            r"|\b(?:dwudziest|trzydziest|czterdziest|piecdziesiat)(?:k[aeiu]|ce)\b"),
    ("nationality",
     rf"\bnarodowos\w*|\bobywatel(?:stw|k)\w*|\bobywatel(?:a|owi|em|u|e|i)?\b|\bpochodze\b|\bz pochodzenia\b"
     rf"|\bimigr\w*|\bemigr\w*|\bcudzoziem\w*|\bplec\b|\bplci\b"
     rf"|\b{_PL_CTX}\s+(?:(?:rodowit\w*|bardzo|dumn\w*)\s+)?(?:{_PL_NOUN}|{_PL_ADJ})\w*"
     rf"|\bz pochodzenia\s+(?:{_PL_NOUN}|{_PL_ADJ})\w*"
     rf"|\b(?:{_PL_NOUN}|{_PL_ADJ})\w*\s+(?:obywatelstw|paszport|pochodzeni|narodowos)\w*"),
    ("health", r"\bdepresj\w*|\bdepresyjn\w*|\blek(?:i|ow|u|iem|ach|ami)?\b|\bleczeni\w*|\bleczy\w*|\bterapi\w*"
               r"|\bterapeut\w*|\bpsycholog\w*|\bpsychiatr\w*|\bpsychoterap\w*|\bpsychiczn\w*|\bchoruj\w*"
               r"|\bchor(?:y|a|e|ego|ej|ym|ych)\b|\bchorob\w*|\bnerwic\w*|\blekarz\w*|\bzdrowotn\w*"
               r"|\bstan\w* zdrowia\b|\bze zdrowiem\b|\b(?:lezal\w*|bylem|bylam|trafil\w*|jestem)\s+w\s+szpitalu\b"
               r"|\bwypalen\w*|\b(?:ze|za)?stres\w*|\bbezsenn\w*|\bpanik\w*|\bataki? (?:paniki|lek\w*)"
               r"|\bzaburzen\w*\s+(?:lekow|nastroj|odzywiani|snu|psych|osobowosc|afektyw)\w*|\bautyzm\w*"
               r"|\bautystyc\w*|\bepilepsj\w*|\bcukrzyc\w*|\bnowotwor\w*|\bchemioterap\w*|\bdiagnoz\w*"
               r"|\bniepelnosprawn\w*|\bciaz\w*|\bporod\w*|\balergi\w*|\bastm\w*|\buzalezn\w*|\bnalog(?:i|u|iem|ow)?\b"
               r"|\balkoholizm\w*|\balkoholik\w*|\bsamobojcz\w*|\bsamobojstw\w*|\bsamopoczuci\w*"
               r"|\bwyczerpan\w*|\bprzemeczen\w*|\bprzewlekl\w*|\bcierpi\w*\s+na\b|\bcierpie\s+na\b"
               r"|\bboli mnie\b|\bmam bol\w*|\bzmeczen\w*"),
    ("body", r"\bwygladam\b|\bmoj(?:a|ego|ej|ym)?\s+wyglad\w*|\bwyglad\s+zewnetrzn\w*|\bmoja waga\b|\bwaga ciala\b"
             r"|\bwaze\b|\bwazy\b|\bwazenie\b|\bmam\s+\d{2,3}\s*(?:cm|kg)\b|\b\d{2,3}\s*kg\b|\b\d{3}\s*cm\b"
             r"|\bwzrost\s*[:=]\s*\d|\bmoj wzrost\b|\bnadwag\w*|\botylo\w*|\bchudn\w*|\bschudn\w*|\bodchudz\w*"
             r"|\bdiet\w*|\bsilown\w*|\bmiesnie\b|\bmiesien\b|\bmiesni(?:ach|ami)\b|\bwlos\w*|\bbrod(?:a|y|e|zie)\b"
             r"|\bzarost\b|\bzmarszcz\w*|\bmoja skora\b|\bcera\b|\bcery\b|\btrzadzik\w*|\bprzystojn\w*"
             r"|\bbrzydk\w*|\buroda\b|\burody\b|\btatuaz\w*|\bblizn\w*|\bpiegi\b"
             r"|\bjestem\s+(?:bardzo\s+)?(?:ladn|wysok|niski|niska|gruby|gruba|szczupl|chud|otyl)\w*"),
    ("lifestyle", r"\bgry komputerow\w*|\bgram w gry\b|\bgram na konsol\w*|\bboks(?:u|em)?\b|\bfilm(?:y|ow|ach|ami)\b|\bwegan\w*"
                  r"|\bwegetarian\w*|\bhalal\b|\bkoszern\w*|\bopon(?:a|y|e|ach)\b"),
    ("orientation", r"\bgej(?:em|a|u|ami)?\b|\blesbij\w*|\bbiseksual\w*|\bhomoseksual\w*|\btransplciow\w*"
                    r"|\borientacj\w* seksualn\w*"),
    ("political", r"\bpolityczn\w*|\bglosowal\w*|\bglosuje\b|\blewicow\w*|\bprawicow\w*|\bkonserwatyw\w*"
                  r"|\bsocjalis\w*|\bkomunis\w*"),
)

_CORE_RX = tuple((c, re.compile(p)) for c, p in _CORE)
_EXTRA_RX = tuple((c, re.compile(p)) for c, p in _EXTRA)
_ALL_RX = _CORE_RX + _EXTRA_RX
_PL_RX = tuple((c, re.compile(p)) for c, p in _PL_RULES)

# Cyrillic and Greek letters that read as Latin ones.
_CONFUSABLES = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s",
    "һ": "h", "к": "k", "м": "m", "т": "t", "н": "h", "в": "b", "ԁ": "d", "ɡ": "g", "ӏ": "l",
    "α": "a", "ε": "e", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ι": "i", "κ": "k", "ν": "v",
    "η": "n", "μ": "u", "β": "b",
})
_SPACES = re.compile(r"[^\S\n]+")
_HYPHEN_BREAK = re.compile(r"(\w)-[^\S\n]*\n[^\S\n]*(?=\w)")
_BULLET = re.compile(r"^\s*(?:[-*•–]|\d+[.)])\s")


@dataclass(frozen=True)
class FilterResult:
    kept: list[str]
    dropped: dict[str, int] = field(default_factory=dict)


def prepare(text: str) -> str:
    """NFKC, zero-width and other format characters removed, hyphenated line breaks and wrapped lines joined."""
    t = unicodedata.normalize("NFKC", text)
    t = "".join(ch for ch in t if unicodedata.category(ch) != "Cf")
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    t = _HYPHEN_BREAK.sub(r"\1", t)
    out: list[str] = []
    for line in t.split("\n"):
        if (out and out[-1] and not out[-1].rstrip().endswith((".", "!", "?", ":", ";"))
                and line.strip() and not _BULLET.match(line)):
            out[-1] = out[-1].rstrip() + " " + line.strip()
        else:
            out.append(line)
    return "\n".join(out)


def fold(s: str) -> str:
    return _SPACES.sub(" ", s.casefold().translate(_CONFUSABLES))


_PL_FOLD = str.maketrans("ąćęłńóśźż", "acelnoszz")


def fold_pl(s: str) -> str:
    """Casefolded text with Polish letters mapped to ASCII (the engine does the same on its side)."""
    return s.translate(_PL_FOLD)


def sentences(text: str) -> list[str]:
    """Same split as the engine: newlines and sentence punctuation followed by whitespace."""
    out: list[str] = []
    for line in text.splitlines():
        cur: list[str] = []
        for i, ch in enumerate(line):
            cur.append(ch)
            if ch in ".!?" and i + 1 < len(line) and line[i + 1].isspace():
                out.append("".join(cur).strip())
                cur = []
        tail = "".join(cur).strip()
        if tail:
            out.append(tail)
    return [s for s in out if s]


def classify(sentence: str) -> str | None:
    """Category of a sensitive sentence (first match wins), or None. Pure Python, every rule."""
    if len(sentence) > MAX_SENTENCE:
        return "oversize"
    f = fold(sentence)
    for cat, rx in _ALL_RX:
        if rx.search(f):
            return cat
    fp = fold_pl(f)
    for cat, rx in _PL_RX:
        if rx.search(fp):
            return cat
    if "@" in f and _EMAIL.search(f):
        return "contact"
    return None


def _count(into: dict[str, int], cat: str) -> None:
    into[cat] = into.get(cat, 0) + 1


def filter_text(text: str, engine_call: Callable[[str, dict[str, Any]], Any] | None = None) -> FilterResult:
    """Drop sensitive sentences; return the kept ones and per-category counts of what was dropped.

    `engine_call(op, input)` is the engine client's `call`. A sentence goes if the engine or Python rules match.
    Engine failure is logged by class name and the Python rules carry on alone.
    """
    dropped: dict[str, int] = {}
    cands: list[str] = []
    for s in sentences(prepare(text)):
        if len(s) > MAX_SENTENCE:
            _count(dropped, "oversize")
        else:
            cands.append(s)
    engine_kept: Counter[str] | None = None
    if engine_call is not None and cands:
        try:
            out = engine_call("sensitivity.filter", {"text": "\n".join(cands)})
            engine_kept = Counter(str(s) for s in out["kept"])
        except Exception as e:
            log.warning("sensitivity engine unavailable, using the Python rules: %s", type(e).__name__)
    kept: list[str] = []
    for s in cands:
        cat = classify(s)
        if engine_kept is not None:
            if engine_kept[s] > 0:
                engine_kept[s] -= 1
            elif cat is None:
                cat = "other"  # the engine dropped it, the Python rules did not
        if cat is None:
            kept.append(s)
        else:
            _count(dropped, cat)
    # a phrase split over two kept sentences (a break the line-joining did not heal)
    final: list[str] = []
    skip = False
    for i, s in enumerate(kept):
        if skip:
            skip = False
            continue
        if i + 1 < len(kept):
            cat = classify(f"{s} {kept[i + 1]}")
            if cat is not None and cat != "oversize":
                _count(dropped, cat)
                skip = True
                continue
        final.append(s)
    return FilterResult(final, dict(sorted(dropped.items())))
