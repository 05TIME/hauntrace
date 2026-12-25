/**
 * TIMEŒ COMMAND integration boundary for HAUNTRACE.
 *
 * This module is intentionally storage- and framework-agnostic. TIMEŒ COMMAND
 * must authenticate the caller and authorize the business before invoking it.
 * The authenticated scope is passed separately from request data; callers
 * cannot select or override their own businessId.
 *
 * This adapter records deterministic audit traces only. It never executes
 * external actions, sends messages, charges money, or changes business state.
 */
import { replay, run, verifyChain, whatIf } from "../../core/src/engine.js";
import { exportTrace, importTrace, TRACE_SCHEMA_VERSION } from "../../core/src/io.js";
import type { AgentDefinition, Trace } from "../../core/src/types.js";

export const TIMEOE_TRACE_ENVELOPE_VERSION = 1 as const;
export const DEFAULT_MAX_TRACE_BYTES = 1_048_576;
export const DEFAULT_MAX_TRACE_STEPS = 1_000;

export interface AuthenticatedScope {
  /** Derived by TIMEŒ COMMAND from its authenticated session, never request JSON. */
  businessId: string;
  actorId: string;
  permissions: ReadonlySet<"trace:write" | "trace:read" | "trace:replay" | "trace:what-if">;
}

export interface TraceEnvelope<S, O, A> {
  envelopeVersion: typeof TIMEOE_TRACE_ENVELOPE_VERSION;
  schemaVersion: typeof TRACE_SCHEMA_VERSION;
  traceId: string;
  businessId: string;
  actorId: string;
  agentId: string;
  agentVersion: string;
  commandId: string;
  taskId?: string;
  recordedAt: string;
  trace: Trace<S, O, A>;
}

export interface TraceRecord {
  traceId: string;
  businessId: string;
  actorId: string;
  agentId: string;
  agentVersion: string;
  commandId: string;
  taskId?: string;
  schemaVersion: number;
  recordedAt: string;
  payload: string;
}

export interface TraceStore {
  /** Implement with private storage and business-scoped RLS. */
  insert(record: TraceRecord): Promise<void>;
  /** Must enforce businessId in the database query, not only after retrieval. */
  get(businessId: string, traceId: string): Promise<TraceRecord | null>;
}

export interface AgentRegistry {
  get(agentId: string, version: string): AgentDefinition<any, any, any> | null;
}

export interface AdapterOptions {
  store: TraceStore;
  agents: AgentRegistry;
  now?: () => Date;
  createId?: () => string;
  maxTraceBytes?: number;
  /** Redact or reject sensitive observation inputs before the agent runs. Ensure agent outputs are also non-sensitive. */
  sanitize?: (value: unknown) => unknown;
}

export interface RecordRunInput<O> {
  agentId: string;
  agentVersion: string;
  commandId: string;
  taskId?: string;
  observations: ReadonlyArray<O>;
  seed: number;
  startMs: number;
  stepMs: number;
}

export class AdapterError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "AdapterError";
  }
}

function requirePermission(scope: AuthenticatedScope, permission: AuthenticatedScope["permissions"] extends ReadonlySet<infer P> ? P : never): void {
  if (!scope.businessId || !scope.actorId) throw new AdapterError("Authenticated business and actor scope required", "UNAUTHENTICATED");
  if (!scope.permissions.has(permission)) throw new AdapterError("Permission denied", "FORBIDDEN");
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function assertSafeIdentifier(value: string, label: string): void {
  if (!value || value.length > 128 || /[\u0000-\u001f]/.test(value)) {
    throw new AdapterError(`Invalid ${label}`, "INVALID_INPUT");
  }
}

export function createTimeoeHauntraceAdapter(options: AdapterOptions) {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const maxBytes = options.maxTraceBytes ?? DEFAULT_MAX_TRACE_BYTES;

  async function recordRun<S, O, A>(
    scope: AuthenticatedScope,
    input: RecordRunInput<O>,
  ): Promise<TraceEnvelope<S, O, A>> {
    requirePermission(scope, "trace:write");
    assertSafeIdentifier(input.agentId, "agentId");
    assertSafeIdentifier(input.agentVersion, "agentVersion");
    assertSafeIdentifier(input.commandId, "commandId");
    if (input.taskId !== undefined) assertSafeIdentifier(input.taskId, "taskId");
    if (input.observations.length === 0) throw new AdapterError("At least one observation is required", "INVALID_INPUT");
    if (input.observations.length > DEFAULT_MAX_TRACE_STEPS) throw new AdapterError("Trace exceeds configured step limit", "TOO_MANY_STEPS");
    for (const n of [input.seed, input.startMs, input.stepMs]) {
      if (!Number.isFinite(n)) throw new AdapterError("Run options must be finite numbers", "INVALID_INPUT");
    }

    const agent = options.agents.get(input.agentId, input.agentVersion) as AgentDefinition<S, O, A> | null;
    if (!agent) throw new AdapterError("Unknown agent version; refusing to run", "UNKNOWN_AGENT_VERSION");

    const sanitize = options.sanitize ?? ((v: unknown) => v);
    const observations = input.observations.map((o) => sanitize(structuredClone(o)) as O);
    const trace = run(agent, observations, { seed: input.seed, startMs: input.startMs, stepMs: input.stepMs });
    const chainCheck = verifyChain(trace as Trace<unknown, unknown, unknown>);
    if (!chainCheck.ok) throw new AdapterError("Generated trace failed hash-chain verification", "TRACE_VERIFICATION_FAILED");
    const replayCheck = replay(agent, trace);
    if (!replayCheck.ok) throw new AdapterError("Generated trace failed deterministic replay", "TRACE_REPLAY_FAILED");
    const recordedAt = now().toISOString();
    const traceId = createId();
    const envelope: TraceEnvelope<S, O, A> = {
      envelopeVersion: TIMEOE_TRACE_ENVELOPE_VERSION,
      schemaVersion: TRACE_SCHEMA_VERSION,
      traceId,
      businessId: scope.businessId,
      actorId: scope.actorId,
      agentId: input.agentId,
      agentVersion: input.agentVersion,
      commandId: input.commandId,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      recordedAt,
      trace,
    };
    try { exportTrace(trace); }
    catch { throw new AdapterError("Trace contains values that cannot be safely serialized", "INVALID_TRACE"); }
    const payload = JSON.stringify(envelope);
    if (byteLength(payload) > maxBytes) throw new AdapterError("Trace exceeds configured storage limit", "TRACE_TOO_LARGE");

    await options.store.insert({
      traceId, businessId: scope.businessId, actorId: scope.actorId, agentId: input.agentId,
      agentVersion: input.agentVersion, commandId: input.commandId,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      schemaVersion: TRACE_SCHEMA_VERSION, recordedAt, payload,
    });
    return envelope;
  }

  async function getTrace<S, O, A>(scope: AuthenticatedScope, traceId: string): Promise<TraceEnvelope<S, O, A>> {
    requirePermission(scope, "trace:read");
    assertSafeIdentifier(traceId, "traceId");
    const record = await options.store.get(scope.businessId, traceId);
    if (!record) throw new AdapterError("Trace not found", "NOT_FOUND");
    if (record.businessId !== scope.businessId) throw new AdapterError("Trace not found", "NOT_FOUND");
    if (byteLength(record.payload) > maxBytes) throw new AdapterError("Stored trace exceeds configured limit", "TRACE_TOO_LARGE");

    let parsed: unknown;
    try { parsed = JSON.parse(record.payload); }
    catch { throw new AdapterError("Stored trace is invalid JSON", "INVALID_TRACE"); }
    if (!parsed || typeof parsed !== "object") throw new AdapterError("Invalid trace envelope", "INVALID_TRACE");
    const envelope = parsed as TraceEnvelope<S, O, A>;
    if (envelope.envelopeVersion !== TIMEOE_TRACE_ENVELOPE_VERSION ||
        envelope.schemaVersion !== TRACE_SCHEMA_VERSION ||
        envelope.businessId !== scope.businessId ||
        envelope.traceId !== traceId ||
        envelope.actorId !== record.actorId ||
        envelope.agentId !== record.agentId ||
        envelope.agentVersion !== record.agentVersion ||
        envelope.commandId !== record.commandId ||
        (envelope.taskId ?? null) !== (record.taskId ?? null) ||
        envelope.recordedAt !== record.recordedAt ||
        envelope.schemaVersion !== record.schemaVersion) {
      throw new AdapterError("Unsupported or inconsistent trace envelope", "INVALID_TRACE");
    }
    // Reuse HAUNTRACE's strict schema parser; unknown schema versions fail closed.
    try { importTrace<S, O, A>(JSON.stringify({ schemaVersion: envelope.schemaVersion, trace: envelope.trace })); }
    catch { throw new AdapterError("Trace schema validation failed", "INVALID_TRACE"); }
    return envelope;
  }

  async function verify(scope: AuthenticatedScope, traceId: string) {
    requirePermission(scope, "trace:read");
    const envelope = await getTrace(scope, traceId);
    return verifyChain(envelope.trace as Trace<unknown, unknown, unknown>);
  }

  async function replayRun(scope: AuthenticatedScope, traceId: string) {
    requirePermission(scope, "trace:replay");
    const envelope = await getTrace(scope, traceId);
    const agent = options.agents.get(envelope.agentId, envelope.agentVersion);
    if (!agent) throw new AdapterError("Agent version unavailable; refusing replay", "UNKNOWN_AGENT_VERSION");
    return replay(agent, envelope.trace);
  }

  async function whatIfRun(
    scope: AuthenticatedScope,
    traceId: string,
    patch: (observation: unknown, step: number) => unknown,
  ) {
    requirePermission(scope, "trace:what-if");
    const envelope = await getTrace(scope, traceId);
    const agent = options.agents.get(envelope.agentId, envelope.agentVersion);
    if (!agent) throw new AdapterError("Agent version unavailable; refusing simulation", "UNKNOWN_AGENT_VERSION");
    const integrity = verifyChain(envelope.trace as Trace<unknown, unknown, unknown>);
    if (!integrity.ok) throw new AdapterError("Stored trace failed integrity verification", "TRACE_VERIFICATION_FAILED");
    const originalHash = envelope.trace.headHash;
    const result = whatIf(agent, envelope.trace, patch);
    if (envelope.trace.headHash !== originalHash) throw new AdapterError("Counterfactual mutated source trace", "INVARIANT_VIOLATION");
    return result;
  }

  return { recordRun, getTrace, verify, replayRun, whatIfRun };
}

export { exportTrace };
