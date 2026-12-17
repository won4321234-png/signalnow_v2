import { timingSafeEqual } from "node:crypto";
import { supabase } from "../_lib/supabase.js";

type Request = { method?: string; query: Record<string, unknown>; body?: unknown; headers?: Record<string, string | string[] | undefined> };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };

type Layout = {
  schemaVersion: number;
  intersectionId: string;
  intersectionName: string;
  coordinate: { lat: number; lng: number };
  approaches: unknown[];
  status: string;
};

const validMovements = new Set(["Straight", "Left Turn", "Right Turn", "U Turn", "Pedestrian", "Bus", "Bicycle"]);

function jsonResponse(res: Response, status: number, body: unknown): void {
  res.status(status).setHeader("Cache-Control", "no-store, max-age=0").json(body);
}

function isValidSignalRotation(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value === "number") return Number.isFinite(value) && value >= -180 && value <= 180;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([movement, rotation]) => validMovements.has(movement) && typeof rotation === "number" && Number.isFinite(rotation) && rotation >= -180 && rotation <= 180);
}

function isValidLayout(value: unknown): value is Layout {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const coordinate = item.coordinate;
  if (!coordinate || typeof coordinate !== "object") return false;
  const point = coordinate as Record<string, unknown>;
  if (!Array.isArray(item.approaches)) return false;
  const approachesValid = item.approaches.every((approach) => {
    if (!approach || typeof approach !== "object") return false;
    const candidate = approach as Record<string, unknown>;
    const manual = candidate.manual;
    const final = candidate.final;
    const manualRotation = manual && typeof manual === "object" ? (manual as Record<string, unknown>).signalRotation : undefined;
    const finalRotation = final && typeof final === "object" ? (final as Record<string, unknown>).signalRotation : undefined;
    return isValidSignalRotation(manualRotation) && isValidSignalRotation(finalRotation);
  });
  return (
    item.schemaVersion === 1 &&
    typeof item.intersectionId === "string" &&
    typeof item.intersectionName === "string" &&
    approachesValid &&
    typeof item.status === "string" &&
    typeof point.lat === "number" && Number.isFinite(point.lat) &&
    point.lat >= -90 && point.lat <= 90 &&
    typeof point.lng === "number" && Number.isFinite(point.lng) &&
    point.lng >= -180 && point.lng <= 180
  );
}

function normalizeIntersectionId(value: string): string {
  return value.trim();
}

const writeBuckets = new Map<string, { startedAt: number; count: number }>();
function allowWrite(req: Request): boolean {
  const raw = req.headers?.["x-vercel-forwarded-for"] ?? req.headers?.["x-forwarded-for"];
  const forwarded = Array.isArray(raw) ? raw[0] : raw;
  const ip = String(forwarded ?? "unknown").split(",")[0].trim() || "unknown";
  const now = Date.now();
  if (writeBuckets.size > 2000) for (const [key, value] of writeBuckets) if (now - value.startedAt >= 60_000) writeBuckets.delete(key);
  const current = writeBuckets.get(ip);
  if (!current || now - current.startedAt >= 60_000) { writeBuckets.set(ip, { startedAt: now, count: 1 }); return true; }
  if (current.count >= 30) return false;
  current.count += 1; return true;
}
function isAuthorizedAdmin(req: Request): boolean {
  const expected = process.env.SIGNALNOW_ADMIN_TOKEN?.trim() ?? "";
  if (!expected) return false;
  const header = req.headers?.["x-admin-token"];
  const authorization = req.headers?.authorization;
  const supplied = (Array.isArray(header) ? header[0] : header) ??
    (typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
  if (typeof supplied !== "string" || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function isSameOrigin(req: Request): boolean {
  const originHeader = req.headers?.origin;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!origin) return true;
  const hostHeader = req.headers?.["x-forwarded-host"] ?? req.headers?.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}

function logSupabaseError(operation: string, intersectionId: string, error: unknown): void {
  const detail = error && typeof error === "object" ? error as Record<string, unknown> : null;
  console.error(`[ground-truth] ${operation} failed`, {
    intersectionId,
    message: detail?.message,
    code: detail?.code,
    details: detail?.details,
    hint: detail?.hint,
  });
}

export default async function handler(req: Request, res: Response) {
  const rawIntersectionId = typeof req.query.intersectionId === "string" ? req.query.intersectionId : "";
  const intersectionId = normalizeIntersectionId(rawIntersectionId);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(intersectionId)) return jsonResponse(res, 400, { error: "Invalid intersectionId" });
  if (!isSameOrigin(req)) return jsonResponse(res, 403, { error: "Cross-origin request denied" });

  if (req.method === "GET") {
    // Ground Truth is optional calibration metadata. Missing configuration,
    // missing rows, query errors, and transient exceptions must never break driving.
    if (!supabase) {
      console.error("[ground-truth] GET skipped: Supabase environment is not configured", { intersectionId });
      return jsonResponse(res, 200, null);
    }
    try {
      const { data, error } = await supabase
        .from("ground_truth")
        .select("layout")
        .eq("intersection_id", intersectionId)
        .maybeSingle();

      if (error) {
        logSupabaseError("GET", intersectionId, error);
        return jsonResponse(res, 200, null);
      }
      if (!data || data.layout == null) return jsonResponse(res, 200, null);
      return jsonResponse(res, 200, data.layout);
    } catch (error) {
      console.error("[ground-truth] GET exception; returning null", { intersectionId, message: error instanceof Error ? error.message : String(error) });
      return jsonResponse(res, 200, null);
    }
  }

  if (req.method === "PUT") {
    if (!isAuthorizedAdmin(req)) return jsonResponse(res, process.env.SIGNALNOW_ADMIN_TOKEN ? 401 : 503, { error: "Ground Truth admin authorization required" });
    if (!allowWrite(req)) return jsonResponse(res, 429, { error: "Ground Truth write rate limit exceeded" });
    if (!supabase) {
      console.error("[ground-truth] PUT failed: Supabase environment is not configured", { intersectionId });
      return jsonResponse(res, 503, { error: "Ground Truth storage is unavailable" });
    }
    try {
      let body: Record<string, unknown> | undefined;
      if (typeof req.body === "string") {
        try {
          body = JSON.parse(req.body) as Record<string, unknown>;
        } catch {
          return jsonResponse(res, 400, { error: "Invalid JSON body" });
        }
      } else {
        body = req.body as Record<string, unknown> | undefined;
      }

      if (!body || typeof body !== "object") return jsonResponse(res, 400, { error: "JSON body is required" });
      if (body.intersectionId !== intersectionId) return jsonResponse(res, 400, { error: "intersectionId mismatch" });
      if (!isValidLayout(body)) return jsonResponse(res, 400, { error: "Invalid Ground Truth layout" });

      const { error } = await supabase
        .from("ground_truth")
        .upsert(
          {
            intersection_id: intersectionId,
            layout: body,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "intersection_id" },
        );

      if (error) {
        logSupabaseError("PUT", intersectionId, error);
        return jsonResponse(res, 500, { error: "Ground Truth write failed" });
      }

      return jsonResponse(res, 200, { ok: true, layout: body });
    } catch (error) {
      console.error("[ground-truth] PUT exception", { intersectionId, message: error instanceof Error ? error.message : String(error) });
      return jsonResponse(res, 500, { error: "Ground Truth write failed" });
    }
  }

  if (req.method === "DELETE") {
    if (!isAuthorizedAdmin(req)) return jsonResponse(res, process.env.SIGNALNOW_ADMIN_TOKEN ? 401 : 503, { error: "Ground Truth admin authorization required" });
    if (!allowWrite(req)) return jsonResponse(res, 429, { error: "Ground Truth write rate limit exceeded" });
    if (!supabase) {
      console.error("[ground-truth] DELETE failed: Supabase environment is not configured", { intersectionId });
      return jsonResponse(res, 503, { error: "Ground Truth storage is unavailable" });
    }
    try {
      const { error } = await supabase
        .from("ground_truth")
        .delete()
        .eq("intersection_id", intersectionId);

      if (error) {
        logSupabaseError("DELETE", intersectionId, error);
        return jsonResponse(res, 500, { error: "Ground Truth delete failed" });
      }

      return jsonResponse(res, 200, { ok: true });
    } catch (error) {
      console.error("[ground-truth] DELETE exception", { intersectionId, message: error instanceof Error ? error.message : String(error) });
      return jsonResponse(res, 500, { error: "Ground Truth delete failed" });
    }
  }

  res.setHeader("Allow", "GET, PUT, DELETE");
  return jsonResponse(res, 405, { error: "Method not allowed" });
}
