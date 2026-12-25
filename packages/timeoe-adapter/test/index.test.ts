import { describe, expect, it } from "vitest";
import { createTimeoeHauntraceAdapter, type TraceRecord } from "../src/index.js";
import type { AgentDefinition } from "../../core/src/types.js";

type State = { count: number };
type Observation = { value: number };
type Action = { kind: "increment" | "ignore" };

const agent: AgentDefinition<State, Observation, Action> = {
  name: "counter",
  version: "1",
  initialState: { count: 0 },
  rules: [{
    id: "positive",
    description: "increment for positive values",
    evaluate: ({ obs }) => obs.value > 0 ? { action: { kind: "increment" }, reason: "positive value" } : null,
  }],
  fallback: () => ({ action: { kind: "ignore" }, reason: "not positive" }),
  reduce: (state, _obs, action) => action.kind === "increment" ? { count: state.count + 1 } : state,
};

function fixture() {
  const records = new Map<string, TraceRecord>();
  const store = {
    async insert(record: TraceRecord) {
      const key = record.businessId + ":" + record.traceId;
      if (records.has(key)) throw new Error("duplicate trace");
      records.set(key, record);
    },
    async get(businessId: string, traceId: string) {
      return records.get(businessId + ":" + traceId) ?? null;
    },
  };
  const adapter = createTimeoeHauntraceAdapter({
    store,
    agents: { get: (id, version) => id === "counter" && version === "1" ? agent : null },
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    createId: () => "trace-1",
  });
  const scope = {
    businessId: "business-a",
    actorId: "actor-a",
    permissions: new Set(["trace:write", "trace:read", "trace:replay", "trace:what-if"] as const),
  };
  return { adapter, scope, records };
}

describe("TIMEOE COMMAND adapter", () => {
  it("records, retrieves, verifies and replays a deterministic trace", async () => {
    const { adapter, scope } = fixture();
    const saved = await adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 2 }, { value: -1 }],
      seed: 7, startMs: 100, stepMs: 10,
    });
    expect(saved.trace.ghosts).toHaveLength(2);
    expect((await adapter.verify(scope, saved.traceId)).ok).toBe(true);
    expect((await adapter.replayRun(scope, saved.traceId)).ok).toBe(true);
    expect((await adapter.getTrace(scope, saved.traceId)).businessId).toBe("business-a");
  });

  it("does not expose a trace across business scopes", async () => {
    const { adapter, scope } = fixture();
    const saved = await adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    });
    const other = { ...scope, businessId: "business-b" };
    await expect(adapter.getTrace(other, saved.traceId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("requires explicit permissions and fails closed on unknown agent versions", async () => {
    const { adapter, scope } = fixture();
    await expect(adapter.recordRun({ ...scope, permissions: new Set() }, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "2", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    })).rejects.toMatchObject({ code: "UNKNOWN_AGENT_VERSION" });
  });

  it("keeps what-if simulations read-only", async () => {
    const { adapter, scope } = fixture();
    const saved = await adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    });
    const before = saved.trace.headHash;
    const result = await adapter.whatIfRun(scope, saved.traceId, (obs) => ({ ...(obs as Observation), value: -5 }));
    expect(result.diffs).toHaveLength(1);
    expect((await adapter.getTrace(scope, saved.traceId)).trace.headHash).toBe(before);
  });

  it("rejects traces that exceed the configured size limit", async () => {
    const { adapter, scope, records } = fixture();
    const tiny = createTimeoeHauntraceAdapter({
      store: {
        insert: async (record) => { records.set(record.businessId + ":" + record.traceId, record); },
        get: async (businessId, traceId) => records.get(businessId + ":" + traceId) ?? null,
      },
      agents: { get: () => agent },
      createId: () => "too-large",
      maxTraceBytes: 32,
    });
    await expect(tiny.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    })).rejects.toMatchObject({ code: "TRACE_TOO_LARGE" });
  });
});


describe("TIMEOE COMMAND adapter integrity", () => {
  it("detects a tampered stored trace and refuses counterfactual simulation", async () => {
    const { adapter, scope, records } = fixture();
    const saved = await adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    });
    const key = scope.businessId + ":" + saved.traceId;
    const stored = records.get(key)!;
    const payload = JSON.parse(stored.payload);
    payload.trace.ghosts[0].obs.value = 999;
    records.set(key, { ...stored, payload: JSON.stringify(payload) });

    expect((await adapter.verify(scope, saved.traceId)).ok).toBe(false);
    await expect(adapter.whatIfRun(scope, saved.traceId, (obs) => obs))
      .rejects.toMatchObject({ code: "TRACE_VERIFICATION_FAILED" });
  });

  it("rejects stored envelope metadata that disagrees with the database row", async () => {
    const { adapter, scope, records } = fixture();
    const saved = await adapter.recordRun(scope, {
      agentId: "counter", agentVersion: "1", commandId: "cmd-1",
      observations: [{ value: 1 }], seed: 1, startMs: 0, stepMs: 1,
    });
    const key = scope.businessId + ":" + saved.traceId;
    const stored = records.get(key)!;
    records.set(key, { ...stored, agentId: "different-agent" });

    await expect(adapter.getTrace(scope, saved.traceId))
      .rejects.toMatchObject({ code: "INVALID_TRACE" });
  });
});
