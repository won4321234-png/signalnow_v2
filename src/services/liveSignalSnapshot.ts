import type { TrafficSignal, ViewMode } from "@/types/traffic";

export type LiveSignalStatus = "live" | "stale" | "unavailable";
export type SignalPhaseColor = "green" | "yellow" | "red" | "unknown";

export interface LiveSignalSnapshot {
  mode: ViewMode;
  status: LiveSignalStatus;
  intersectionName: string | null;
  arrow: string | null;
  phaseColor: SignalPhaseColor;
  /** Absolute Unix epoch milliseconds. Null when the provider supplied no valid remaining time. */
  endAt: number | null;
  /** Absolute Unix epoch milliseconds after which this observation must not be presented as live. */
  staleAt: number | null;
  isEstimated: boolean;
}

export interface CompactLiveSignalSnapshot {
  arrow: string | null;
  phaseColor: SignalPhaseColor;
  endAt: number | null;
}

export interface ExpandedLiveSignalSnapshot {
  intersectionName: string | null;
  disclaimer: "실제 신호등을 우선 확인하세요. 주행 중 조작하지 마세요.";
}

const DEFAULT_STALE_AFTER_MS = 15_000;
const MAX_HOLD_AFTER_STALE_MS = 6_000;
const ZERO_TRANSITION_HOLD_MS = 2_500;
const PROVIDER_TRANSPORT_DELAY_SECONDS = 3;

export function sanitizeRemainingSeconds(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value < 250 ? value : undefined;
}

export function adjustProviderRemainingSeconds(value: number | undefined): number | undefined {
  const safe = sanitizeRemainingSeconds(value);
  return safe === undefined ? undefined : safe >= 4 ? Math.max(0, safe - PROVIDER_TRANSPORT_DELAY_SECONDS) : safe;
}

/** Keep the active countdown's original end timestamp when a same-phase packet differs by at most 2 seconds. */
export function shouldPreserveSignalCountdown(
  previous: TrafficSignal[],
  incoming: TrafficSignal[],
  previousReceivedAt: number | undefined,
  incomingReceivedAt: number,
): boolean {
  if (previousReceivedAt === undefined || !Number.isFinite(previousReceivedAt) || !Number.isFinite(incomingReceivedAt)) return false;
  const key = (signal: TrafficSignal) => `${signal.direction}:${signal.movement}`;
  const oldSignals = previous.filter((signal) => signal.movement === "Straight" || signal.movement === "Left Turn");
  const newSignals = incoming.filter((signal) => signal.movement === "Straight" || signal.movement === "Left Turn");
  if (oldSignals.length === 0 || oldSignals.length !== newSignals.length) return false;
  const oldByKey = new Map(oldSignals.map((signal) => [key(signal), signal]));
  for (const next of newSignals) {
    const old = oldByKey.get(key(next));
    if (!old || old.state !== next.state) return false;
    const oldSeconds = adjustProviderRemainingSeconds(sanitizeRemainingSeconds(old.remainingSeconds));
    const newSeconds = adjustProviderRemainingSeconds(sanitizeRemainingSeconds(next.remainingSeconds));
    if (oldSeconds === undefined || newSeconds === undefined) return false;
    const oldEnd = previousReceivedAt + oldSeconds * 1000;
    const newEnd = incomingReceivedAt + newSeconds * 1000;
    if (Math.abs(newEnd - oldEnd) > 2000) return false;
  }
  return true;
}

function phaseColor(state: TrafficSignal["state"]): SignalPhaseColor {
  if (state === "protected-Movement-Allowed") return "green";
  if (state === "protected-clearance") return "yellow";
  if (state === "stop-And-Remain") return "red";
  return "unknown";
}

/** Pure conversion: never invents a phase or countdown when provider data is absent. */
export function createLiveSignalSnapshot(input: {
  mode: ViewMode;
  intersectionName?: string | null;
  signal?: TrafficSignal | null;
  receivedAt: number | null;
  now?: number;
  staleAfterMs?: number;
  isEstimated?: boolean;
}): LiveSignalSnapshot {
  const now = input.now ?? Date.now();
  const signal = input.signal ?? null;
  const receivedAt = input.receivedAt;
  const staleAt = receivedAt === null ? null : receivedAt + (input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS);
  const validSeconds = sanitizeRemainingSeconds(signal?.remainingSeconds);
  const adjustedSeconds = adjustProviderRemainingSeconds(validSeconds);
  const isFresh = receivedAt !== null && Number.isFinite(receivedAt) && staleAt !== null && now < staleAt;
  const withinHold = staleAt !== null && now < staleAt + MAX_HOLD_AFTER_STALE_MS;
  const validSignal = Boolean(signal && receivedAt !== null && Number.isFinite(receivedAt));
  const endAt = adjustedSeconds !== undefined && receivedAt !== null ? receivedAt + adjustedSeconds * 1000 : null;
  const remainingExpired = endAt !== null && now >= endAt;
  const withinZeroTransitionHold = endAt !== null && remainingExpired && now < endAt + ZERO_TRANSITION_HOLD_MS;
  const status: LiveSignalStatus = !validSignal ? "unavailable" : (isFresh || withinHold) && (!remainingExpired || withinZeroTransitionHold) ? "live" : "stale";

  return {
    mode: input.mode,
    status,
    intersectionName: input.intersectionName?.trim() || null,
    arrow: signal && adjustedSeconds !== undefined ? signal.movement : null,
    phaseColor: signal && adjustedSeconds !== undefined ? phaseColor(signal.state) : "unknown",
    endAt: status === "live" ? endAt : null,
    staleAt,
    isEstimated: input.isEstimated === true,
  };
}

export function toCompactLiveSignalSnapshot(snapshot: LiveSignalSnapshot): CompactLiveSignalSnapshot {
  return {
    arrow: snapshot.status === "live" ? snapshot.arrow : null,
    phaseColor: snapshot.status === "live" ? snapshot.phaseColor : "unknown",
    endAt: snapshot.status === "live" ? snapshot.endAt : null,
  };
}

export function toExpandedLiveSignalSnapshot(snapshot: LiveSignalSnapshot): ExpandedLiveSignalSnapshot {
  return {
    intersectionName: snapshot.intersectionName,
    disclaimer: "실제 신호등을 우선 확인하세요. 주행 중 조작하지 마세요.",
  };
}
