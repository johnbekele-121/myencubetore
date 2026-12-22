// Client-side validation mirroring packages/contracts/schemas/settings.schema.json. The server stays the authority.
export const ID_RE = /^[a-z0-9-]{2,32}$/;
export const BASE_URL_RE = /^(https:\/\/[^\s/?#@]+([/?#][^\s]*)?|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?([/?#][^\s]*)?)$/;
export const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
export const HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

export const checkBaseUrl = (v: string): string | null =>
  v.length > 300 ? "Base URL is too long (max 300)." : BASE_URL_RE.test(v) ? null : "Base URL must be https, or http only for localhost, 127.0.0.1 or [::1].";

export const checkApiKey = (v: string): string | null => (v.length < 8 || v.length > 512 ? "API key must be 8 to 512 characters." : null);

/** "" -> undefined (field left empty); otherwise a finite number >= 0 or NaN-marker error. */
export function parsePrice(v: string): { value?: number; error?: string } {
  const t = v.trim();
  if (t === "") return {};
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return { error: "Prices must be numbers of 0 or more." };
  return { value: n };
}

export function parseIntIn(v: string, min: number, max: number | undefined, label: string): { value?: number; error?: string } {
  const t = v.trim();
  const n = Number(t);
  if (t === "" || !Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    return { error: max === undefined ? `${label} must be a whole number of ${min} or more.` : `${label} must be a whole number from ${min} to ${max}.` };
  }
  return { value: n };
}
