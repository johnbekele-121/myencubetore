/**
 * Zero-width, bidirectional-control and byte-order characters: U+200B-U+200F, U+202A-U+202E, U+2060-U+2069, U+FEFF.
 * Untrusted text could use them to reorder or hide what a reader sees in an export. Written as escapes on purpose.
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** The text without those characters. Shared by the markdown export and the PDF. */
export const stripInvisible = (text: string): string => text.replace(INVISIBLE, "");
