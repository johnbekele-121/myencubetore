import { timingSafeEqual } from "node:crypto";

/**
 * Internal calls between the two local processes (Python agents <-> Node api) carry
 * `authorization: Bearer <MYE_INTERNAL_TOKEN>`. tools/dev.mjs generates the token per start.
 * Constant-time compare; an unset or short token never matches.
 */
export const INTERNAL_TOKEN_MIN_LENGTH = 32;

export function internalTokenFromEnv(): string | undefined {
  const t = process.env.MYE_INTERNAL_TOKEN;
  return t && t.length >= INTERNAL_TOKEN_MIN_LENGTH ? t : undefined;
}

export function isInternal(req: Request, token: string | undefined): boolean {
  if (!token) return false;
  const m = /^bearer[ \t]+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim());
  if (!m) return false;
  const a = Buffer.from(m[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Single-user local runtime: every caller acts as this user unless an internal caller names one via x-mye-user. */
export const LOCAL_USER_ID = process.env.MYE_USER_ID ?? "local";
