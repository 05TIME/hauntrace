import type { TraceRecord, TraceStore } from "./index.js";

export interface SupabaseTraceStoreOptions {
  url: string;
  publishableKey: string;
  /** The caller's verified Supabase access token. Never pass a service-role key here. */
  accessToken: string;
  fetcher?: typeof fetch;
}

interface StoredTraceRow {
  trace_id: string;
  business_id: string;
  actor_id: string;
  agent_id: string;
  agent_version: string;
  command_id: string;
  task_id: string | null;
  schema_version: number;
  recorded_at: string;
  payload: unknown;
  payload_bytes: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireUuid(value: string, field: string): void {
  if (!UUID_RE.test(value)) throw new TypeError(`${field} must be a UUID`);
}

/**
 * Append-only PostgREST store for TIMEŒ CHAMBER.
 *
 * It uses the caller's publishable key + access token so Supabase RLS is
 * enforced as the signed-in user. It intentionally does not accept a
 * service-role/secret key and exposes no update/delete operation.
 */
export class SupabaseTraceStore implements TraceStore {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: SupabaseTraceStoreOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.fetcher = options.fetcher ?? fetch;
    if (!this.baseUrl || !options.publishableKey || !options.accessToken) {
      throw new TypeError("Supabase URL, publishable key and user access token are required");
    }
  }

  async insert(record: TraceRecord): Promise<void> {
    requireUuid(record.traceId, "traceId");
    requireUuid(record.businessId, "businessId");
    requireUuid(record.actorId, "actorId");
    const payload = JSON.parse(record.payload) as unknown;
    const payloadBytes = new TextEncoder().encode(record.payload).byteLength;
    if (payloadBytes < 1 || payloadBytes > 1_048_576) {
      throw new RangeError("Trace payload must be between 1 byte and 1 MiB");
    }

    const row = {
      trace_id: record.traceId,
      owner_id: record.actorId,
      actor_id: record.actorId,
      business_id: record.businessId,
      agent_id: record.agentId,
      agent_version: record.agentVersion,
      command_id: record.commandId,
      task_id: record.taskId ?? null,
      schema_version: record.schemaVersion,
      recorded_at: record.recordedAt,
      payload,
      payload_bytes: payloadBytes,
    };

    const response = await this.fetcher(`${this.baseUrl}/rest/v1/timeoe_execution_traces`, {
      method: "POST",
      headers: this.headers({ Prefer: "return=minimal" }),
      body: JSON.stringify(row),
    });
    if (!response.ok) {
      throw new Error(`Supabase trace insert failed (HTTP ${response.status})`);
    }
  }

  async get(businessId: string, traceId: string): Promise<TraceRecord | null> {
    requireUuid(businessId, "businessId");
    requireUuid(traceId, "traceId");
    const query = new URLSearchParams({
      select: "trace_id,business_id,actor_id,agent_id,agent_version,command_id,task_id,schema_version,recorded_at,payload,payload_bytes",
      business_id: `eq.${businessId}`,
      trace_id: `eq.${traceId}`,
      limit: "1",
    });
    const response = await this.fetcher(`${this.baseUrl}/rest/v1/timeoe_execution_traces?${query}`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!response.ok) {
      throw new Error(`Supabase trace lookup failed (HTTP ${response.status})`);
    }
    const rows = await response.json() as StoredTraceRow[];
    const row = rows[0];
    if (!row) return null;
    if (row.business_id !== businessId || row.trace_id !== traceId) return null;

    const payload = JSON.stringify(row.payload);
    if (typeof payload !== "string") throw new Error("Supabase returned an invalid trace payload");
    const recordedAt = new Date(row.recorded_at);
    if (!Number.isFinite(recordedAt.getTime())) throw new Error("Supabase returned an invalid recorded_at timestamp");

    return {
      traceId: row.trace_id,
      businessId: row.business_id,
      actorId: row.actor_id,
      agentId: row.agent_id,
      agentVersion: row.agent_version,
      commandId: row.command_id,
      ...(row.task_id === null ? {} : { taskId: row.task_id }),
      schemaVersion: row.schema_version,
      recordedAt: recordedAt.toISOString(),
      payload,
    };
  }

  private headers(extra: Record<string, string> = {}): HeadersInit {
    return {
      apikey: this.options.publishableKey,
      Authorization: `Bearer ${this.options.accessToken}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }
}
