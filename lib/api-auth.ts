import { timingSafeEqual } from "node:crypto";

/**
 * Bearer-token check for the JSON API. Each route names the env var whose token it takes:
 * API_TOKEN (shares: can record payments) or SUMMARY_TOKEN (summary: read only). A token
 * shorter than 24 characters, or unset, turns that route off.
 */
export function bearerMatches(req: Request, envName: "API_TOKEN" | "SUMMARY_TOKEN"): boolean {
  const token = process.env[envName] ?? "";
  if (token.length < 24) return false;
  // The read-only token must never be the payments token.
  if (envName === "SUMMARY_TOKEN" && token === (process.env.API_TOKEN ?? "")) return false;
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });
