export type Tone = "good" | "warn" | "crit" | "neutral";

/** Score → tone, using the report gate bands (≥6.5 good, ≥5.5 warn). Display only: the score comes from the engine. */
export const toneFor = (score: number): Tone => (score >= 6.5 ? "good" : score >= 5.5 ? "warn" : "crit");
