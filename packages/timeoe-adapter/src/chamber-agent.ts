import type { AgentDefinition } from "../../core/src/types.js";

export interface ChamberEventObservation {
  eventId: string;
  eventType: string;
  timestamp: string | null;
}

export interface ChamberTimelineState {
  totalEvents: number;
  datedEvents: number;
  undatedEvents: number;
  invalidTimestampEvents: number;
  earliestTimestampMs: number | null;
  latestTimestampMs: number | null;
}

export interface ChamberTimelineAction {
  status: "TIMESTAMPED" | "UNDATED" | "INVALID_TIMESTAMP";
  eventId: string;
  eventType: string;
  timestampMs: number | null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

function timestampMs(value: string | null): number | null {
  if (value === null) return null;
  if (!ISO_DATE_RE.test(value)) return Number.NaN;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year!, month! - 1, day!);
  calendarDate.setUTCHours(0, 0, 0, 0);
  if (calendarDate.getUTCFullYear() !== year || calendarDate.getUTCMonth() !== month! - 1 || calendarDate.getUTCDate() !== day) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Conservative, descriptive-only timeline agent for TIMEŒ CHAMBER.
 * It counts dated/undated events and computes observed timestamp bounds.
 * It does not infer causation, predict outcomes, or change source records.
 */
export const chamberTimelineAgent: AgentDefinition<
  ChamberTimelineState,
  ChamberEventObservation,
  ChamberTimelineAction
> = {
  name: "timeoe-chamber-history",
  version: "1.0.0",
  initialState: {
    totalEvents: 0,
    datedEvents: 0,
    undatedEvents: 0,
    invalidTimestampEvents: 0,
    earliestTimestampMs: null,
    latestTimestampMs: null,
  },
  rules: [
    {
      id: "invalid-timestamp",
      description: "Flag a supplied timestamp that is not a valid ISO date or date-time",
      evaluate: ({ obs }) => {
        const ms = timestampMs(obs.timestamp);
        return ms !== null && !Number.isFinite(ms)
          ? { action: { status: "INVALID_TIMESTAMP", eventId: obs.eventId, eventType: obs.eventType, timestampMs: null }, reason: "Timestamp is not a valid ISO date or date-time." }
          : null;
      },
    },
    {
      id: "valid-timestamp",
      description: "Count an event with a valid ISO timestamp",
      evaluate: ({ obs }) => {
        const ms = timestampMs(obs.timestamp);
        return ms !== null && Number.isFinite(ms)
          ? { action: { status: "TIMESTAMPED", eventId: obs.eventId, eventType: obs.eventType, timestampMs: ms }, reason: "Event has a valid ISO timestamp." }
          : null;
      },
    },
  ],
  fallback: ({ obs }) => ({
    action: { status: "UNDATED", eventId: obs.eventId, eventType: obs.eventType, timestampMs: null },
    reason: "Event has no timestamp; it is counted without temporal ordering.",
  }),
  reduce: (state, _obs, action) => {
    const next: ChamberTimelineState = { ...state, totalEvents: state.totalEvents + 1 };
    if (action.status === "UNDATED") next.undatedEvents += 1;
    if (action.status === "INVALID_TIMESTAMP") next.invalidTimestampEvents += 1;
    if (action.status === "TIMESTAMPED" && action.timestampMs !== null) {
      next.datedEvents += 1;
      next.earliestTimestampMs = next.earliestTimestampMs === null
        ? action.timestampMs
        : Math.min(next.earliestTimestampMs, action.timestampMs);
      next.latestTimestampMs = next.latestTimestampMs === null
        ? action.timestampMs
        : Math.max(next.latestTimestampMs, action.timestampMs);
    }
    return next;
  },
};
