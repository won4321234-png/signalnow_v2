import { timingSafeEqual } from "node:crypto";
import { supabase } from "../_lib/supabase.js";

type Request = { method?: string; headers?: Record<string, string | string[] | undefined>; body?: unknown };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };
function reply(res: Response, status: number, body: unknown) { return res.status(status).setHeader("Cache-Control", "no-store, max-age=0").json(body); }
function authorized(req: Request): boolean {
  const expected = process.env.SIGNALNOW_ADMIN_TOKEN?.trim() ?? "";
  const raw = req.headers?.["x-admin-token"]; const supplied = Array.isArray(raw) ? raw[0] : raw;
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
const backupBuckets = new Map<string, { startedAt: number; count: number }>();
function allowBackupRequest(req: Request): boolean {
  const raw = req.headers?.["x-vercel-forwarded-for"] ?? req.headers?.["x-forwarded-for"];
  const forwarded = Array.isArray(raw) ? raw[0] : raw;
  const ip = String(forwarded ?? "unknown").split(",")[0].trim() || "unknown";
  const now = Date.now();
  if (backupBuckets.size > 2000) for (const [key, value] of backupBuckets) if (now - value.startedAt >= 60_000) backupBuckets.delete(key);
  const current = backupBuckets.get(ip);
  if (!current || now - current.startedAt >= 60_000) { backupBuckets.set(ip, { startedAt: now, count: 1 }); return true; }
  if (current.count >= 12) return false;
  current.count += 1; return true;
}
function sameOrigin(req: Request): boolean {
  const rawOrigin = req.headers?.origin; if (!rawOrigin) return true;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  const rawHost = req.headers?.["x-forwarded-host"] ?? req.headers?.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}
function validLayout(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const x = value as Record<string, any>, c = x.coordinate;
  if (x.schemaVersion !== 1 || typeof x.intersectionId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(x.intersectionId) || typeof x.intersectionName !== "string" || !c || typeof c !== "object" || !Number.isFinite(c.lat) || c.lat < -90 || c.lat > 90 || !Number.isFinite(c.lng) || c.lng < -180 || c.lng > 180 || !Array.isArray(x.approaches) || x.approaches.length > 8 || typeof x.status !== "string") return false;
  return x.approaches.every((a: any) => a && typeof a === "object" && ["North","NorthEast","East","SouthEast","South","SouthWest","West","NorthWest"].includes(a.direction));
}
export default async function handler(req: Request, res: Response) {
  if (req.method !== "GET" && req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return reply(res, 405, { error: "Method not allowed" }); }
  if (!sameOrigin(req)) return reply(res, 403, { error: "Cross-origin request denied" });
  if (!allowBackupRequest(req)) return reply(res, 429, { error: "Ground Truth backup rate limit exceeded" });
  if (!authorized(req)) return reply(res, process.env.SIGNALNOW_ADMIN_TOKEN ? 401 : 503, { error: "Admin authorization required" });
  if (!supabase) return reply(res, 503, { error: "Supabase storage is unavailable" });
  if (req.method === "GET") {
    try {
      const { data, error } = await supabase.from("ground_truth").select("intersection_id,layout").order("intersection_id", { ascending: true });
      if (error) return reply(res, 503, { error: "Ground Truth backup export failed", detail: error.message });
      const intersections = (data ?? []).map((row) => row.layout).filter(validLayout);
      return reply(res, 200, { schemaVersion: 1, generatedAt: new Date().toISOString(), exportedAt: new Date().toISOString(), source: "SignalNow Ground Truth Editor", intersections });
    } catch (error) { return reply(res, 500, { error: error instanceof Error ? error.message : "Export failed" }); }
  }
  let payload: any = req.body;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return reply(res, 400, { error: "Invalid JSON body" }); } }
  if (!payload || payload.schemaVersion !== 1 || !Array.isArray(payload.intersections) || payload.intersections.length > 1000) return reply(res, 400, { error: "Invalid backup. schemaVersion 1 and at most 1000 layouts are required." });
  const layouts = payload.intersections;
  if (!layouts.every(validLayout)) return reply(res, 400, { error: "Backup contains invalid Ground Truth layout data." });
  const ids = new Set<string>();
  for (const layout of layouts) { if (ids.has(layout.intersectionId)) return reply(res, 400, { error: "Duplicate intersectionId in backup." }); ids.add(layout.intersectionId); }
  try {
    const rows = layouts.map((layout: Record<string, any>) => ({ intersection_id: layout.intersectionId, layout, updated_at: new Date().toISOString() }));
    if (rows.length) {
      const { error } = await supabase.from("ground_truth").upsert(rows, { onConflict: "intersection_id" });
      if (error) return reply(res, 500, { error: "Ground Truth backup restore failed", detail: error.message });
    }
    return reply(res, 200, { ok: true, restored: rows.length });
  } catch (error) { return reply(res, 500, { error: error instanceof Error ? error.message : "Restore failed" }); }
}
