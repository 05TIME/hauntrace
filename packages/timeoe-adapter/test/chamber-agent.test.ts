import { describe, expect, it } from "vitest";
import { replay, run, verifyChain } from "../../core/src/engine.js";
import { chamberTimelineAgent } from "../src/chamber-agent.js";

describe("TIMEŒ CHAMBER historical timeline agent", () => {
  it("counts valid, undated and invalid timestamps without making causal claims", () => {
    const trace = run(chamberTimelineAgent, [
      { eventId: "e1", eventType: "booking", timestamp: "2026-01-02T10:00:00Z" },
      { eventId: "e2", eventType: "maintenance", timestamp: null },
      { eventId: "e3", eventType: "payment", timestamp: "not-a-date" },
      { eventId: "e4", eventType: "check-in", timestamp: "2026-01-01" },
    ], { seed: 1, startMs: 0, stepMs: 1 });

    expect(trace.ghosts.at(-1)?.stateAfter).toMatchObject({
      totalEvents: 4,
      datedEvents: 2,
      undatedEvents: 1,
      invalidTimestampEvents: 1,
      earliestTimestampMs: Date.parse("2026-01-01"),
      latestTimestampMs: Date.parse("2026-01-02T10:00:00Z"),
    });
    expect(verifyChain(trace).ok).toBe(true);
    expect(replay(chamberTimelineAgent, trace).ok).toBe(true);
  });
});
