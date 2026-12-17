import { timingSafeEqual } from "node:crypto";
import { supabase } from "../_lib/supabase.js";

type Request = { method?: string; headers?: Record<string, string | string[] | undefined> };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };
function reply(res: Response, status: number, body: unknown) { return res.status(status).setHeader("Cache-Control", "no-store, max-age=0").json(body); }
const healthBuckets = new Map<string, { startedAt: number; count: number }>();
function allowHealthCheck(req: Request): boolean {
  const raw = req.headers?.["x-vercel-forwarded-for"] ?? req.headers?.["x-forwarded-for"];
  const forwarded = Array.isArray(raw) ? raw[0] : raw;
  const ip = String(forwarded ?? "unknown").split(",")[0].trim() || "unknown";
  const now = Date.now();
  if (healthBuckets.size > 2000) for (const [key, value] of healthBuckets) if (now - value.startedAt >= 60_000) healthBuckets.delete(key);
  const current = healthBuckets.get(ip);
  if (!current || now - current.startedAt >= 60_000) { healthBuckets.set(ip, { startedAt: now, count: 1 }); return true; }
  if (current.count >= 30) return false; current.count += 1; return true;
}
function sameOrigin(req: Request): boolean {
  const rawOrigin = req.headers?.origin; if (!rawOrigin) return true;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  const rawHost = req.headers?.["x-forwarded-host"] ?? req.headers?.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}
function authorized(req: Request): boolean {
  const expected = process.env.SIGNALNOW_ADMIN_TOKEN?.trim() ?? "";
  const raw = req.headers?.["x-admin-token"]; const supplied = Array.isArray(raw) ? raw[0] : raw;
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
export default async function handler(req: Request, res: Response) {
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return reply(res, 405, { ok: false, error: "Method not allowed" }); }
  if (!sameOrigin(req)) return reply(res, 403, { ok: false, error: "Cross-origin request denied" });
  if (!allowHealthCheck(req)) return reply(res, 429, { ok: false, error: "Health check rate limit exceeded" });
  if (!authorized(req)) return reply(res, process.env.SIGNALNOW_ADMIN_TOKEN ? 401 : 503, { ok: false, error: "Admin authorization required" });
  if (!supabase) return reply(res, 503, { ok: false, status: "disconnected", error: "Supabase environment is not configured" });
  try {
    const { error } = await supabase.from("ground_truth").select("intersection_id").limit(1);
    if (error) return reply(res, 503, { ok: false, status: "disconnected", error: error.message });
    return reply(res, 200, { ok: true, status: "connected", checkedAt: new Date().toISOString() });
  } catch (error) {
    return reply(res, 503, { ok: false, status: "disconnected", error: error instanceof Error ? error.message : "Supabase health check failed" });
  }
}
