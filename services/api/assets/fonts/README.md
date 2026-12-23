# Fonts

Noto Sans Regular, Bold and Italic (SIL Open Font License 1.1, see `OFL.txt`).

Source: notofonts `latin-greek-cyrillic` release `NotoSans-v2.015`, `hinted/ttf`. The files are cut down with
`pyftsubset` (fonttools) to Latin, Latin Extended (incl. Vietnamese), combining marks, Greek, Cyrillic, general punctuation,
currency and arrows, with hinting dropped and the `kern liga ccmp locl mark mkmk` features kept, to stay about 0.5 MB in total.
No outlines were changed. Do not swap in the upstream files as they are: with a long `loca` table (which every
full-size Noto file has, and these must stay under 128 KB of glyph data to avoid it) pdf-lib's fontkit subsetter writes blank glyphs. These cut-down files have a short `loca`.

Used by `src/pdf/report-pdf.ts`, which subsets again at embed time.
