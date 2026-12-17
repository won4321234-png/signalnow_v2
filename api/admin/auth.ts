import { timingSafeEqual } from "node:crypto";

type Request = { method?: string; headers?: Record<string, string | string[] | undefined> };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };

function reply(res: Response, status: number, body: unknown) {
  return res.status(status).setHeader("Cache-Control", "no-store, max-age=0").json(body);
}
function sameOrigin(req: Request): boolean {
  const rawOrigin = req.headers?.origin;
  if (!rawOrigin) return true;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  const rawHost = req.headers?.["x-forwarded-host"] ?? req.headers?.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}
const authAttempts = new Map<string, { startedAt: number; count: number }>();
function allowAttempt(req: Request): boolean {
  const raw = req.headers?.["x-vercel-forwarded-for"] ?? req.headers?.["x-forwarded-for"];
  const forwarded = Array.isArray(raw) ? raw[0] : raw;
  const ip = String(forwarded ?? "unknown").split(",")[0].trim() || "unknown";
  const now = Date.now();
  if (authAttempts.size > 2000) for (const [key, value] of authAttempts) if (now - value.startedAt >= 60_000) authAttempts.delete(key);
  const current = authAttempts.get(ip);
  if (!current || now - current.startedAt >= 60_000) { authAttempts.set(ip, { startedAt: now, count: 1 }); return true; }
  if (current.count >= 10) return false;
  current.count += 1; return true;
}
function validToken(req: Request): boolean {
  const expected = process.env.SIGNALNOW_ADMIN_TOKEN?.trim() ?? "";
  const raw = req.headers?.["x-admin-token"];
  const supplied = Array.isArray(raw) ? raw[0] : raw;
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
export default function handler(req: Request, res: Response) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return reply(res, 405, { error: "Method not allowed" }); }
  if (!sameOrigin(req)) return reply(res, 403, { error: "Cross-origin request denied" });
  if (!allowAttempt(req)) return reply(res, 429, { error: "Too many admin authentication attempts" });
  if (!process.env.SIGNALNOW_ADMIN_TOKEN) return reply(res, 503, { error: "Admin authentication is not configured" });
  if (!validToken(req)) return reply(res, 401, { error: "Invalid admin token" });
  return reply(res, 200, { ok: true });
}
