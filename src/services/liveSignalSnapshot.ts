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
  const isFresh = receivedAt !== null && Number.isFinite(receivedAt) && staleAt !== null && now < staleAt;
  const validSignal = Boolean(signal && receivedAt !== null && Number.isFinite(receivedAt));
  const endAt = signal?.remainingSeconds !== undefined && Number.isFinite(signal.remainingSeconds) && signal.remainingSeconds >= 0 && receivedAt !== null
    ? receivedAt + signal.remainingSeconds * 1000
    : null;
  const remainingExpired = endAt !== null && now >= endAt;
  const status: LiveSignalStatus = !validSignal ? "unavailable" : isFresh && !remainingExpired ? "live" : "stale";

  return {
    mode: input.mode,
    status,
    intersectionName: input.intersectionName?.trim() || null,
    arrow: signal ? signal.movement : null,
    phaseColor: signal ? phaseColor(signal.state) : "unknown",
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
