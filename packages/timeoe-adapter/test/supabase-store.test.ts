import { describe, expect, it } from "vitest";
import { SupabaseTraceStore } from "../src/supabase-store.js";
import type { TraceRecord } from "../src/index.js";

const record: TraceRecord = {
  traceId: "123e4567-e89b-42d3-a456-426614174000",
  businessId: "123e4567-e89b-42d3-a456-426614174001",
  actorId: "123e4567-e89b-42d3-a456-426614174002",
  agentId: "timeoe-chamber-history",
  agentVersion: "1.0.0",
  commandId: "run-123",
  schemaVersion: 1,
  recordedAt: "2026-12-25T21:00:00.000Z",
  payload: JSON.stringify({ envelopeVersion: 1, traceId: "123e4567-e89b-42d3-a456-426614174000" }),
};

describe("SupabaseTraceStore", () => {
  it("inserts through the caller JWT and maps the owner to the actor", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    const store = new SupabaseTraceStore({
      url: "https://example.supabase.co/",
      publishableKey: "sb_publishable_test",
      accessToken: "user-access-token",
      fetcher: async (url, init) => {
        requestUrl = String(url);
        requestInit = init;
        return new Response(null, { status: 201 });
      },
    });

    await store.insert(record);

    expect(requestUrl).toBe("https://example.supabase.co/rest/v1/timeoe_execution_traces");
    expect(requestInit?.method).toBe("POST");
    expect((requestInit?.headers as Record<string, string>).Authorization).toBe("Bearer user-access-token");
    expect((requestInit?.headers as Record<string, string>).apikey).toBe("sb_publishable_test");
    const body = JSON.parse(String(requestInit?.body));
    expect(body.owner_id).toBe(record.actorId);
    expect(body.actor_id).toBe(record.actorId);
    expect(body.business_id).toBe(record.businessId);
    expect(body.payload.traceId).toBe(record.traceId);
    expect(body.payload_bytes).toBeGreaterThan(0);
  });

  it("retrieves only the requested business trace and maps JSONB back to JSON", async () => {
    let requestUrl = "";
    const row = {
      trace_id: record.traceId,
      business_id: record.businessId,
      actor_id: record.actorId,
      agent_id: record.agentId,
      agent_version: record.agentVersion,
      command_id: record.commandId,
      task_id: null,
      schema_version: record.schemaVersion,
      recorded_at: record.recordedAt,
      payload: JSON.parse(record.payload),
      payload_bytes: new TextEncoder().encode(record.payload).byteLength,
    };
    const store = new SupabaseTraceStore({
      url: "https://example.supabase.co",
      publishableKey: "sb_publishable_test",
      accessToken: "user-access-token",
      fetcher: async (url) => {
        requestUrl = String(url);
        return new Response(JSON.stringify([row]), { status: 200 });
      },
    });

    const result = await store.get(record.businessId, record.traceId);

    expect(requestUrl).toContain("business_id=eq.");
    expect(requestUrl).toContain("trace_id=eq.");
    expect(result).toMatchObject({
      traceId: record.traceId,
      businessId: record.businessId,
      actorId: record.actorId,
      agentId: record.agentId,
      commandId: record.commandId,
    });
    expect(JSON.parse(result!.payload)).toEqual(row.payload);
  });

  it("returns null for a missing row and rejects non-UUID tenant identifiers", async () => {
    const store = new SupabaseTraceStore({
      url: "https://example.supabase.co",
      publishableKey: "sb_publishable_test",
      accessToken: "user-access-token",
      fetcher: async () => new Response("[]", { status: 200 }),
    });
    await expect(store.get(record.businessId, record.traceId)).resolves.toBeNull();
    await expect(store.get("not-a-uuid", record.traceId)).rejects.toThrow("businessId must be a UUID");
  });

  it("rejects oversized payloads before making a network request", async () => {
    let called = false;
    const store = new SupabaseTraceStore({
      url: "https://example.supabase.co",
      publishableKey: "sb_publishable_test",
      accessToken: "user-access-token",
      fetcher: async () => {
        called = true;
        return new Response(null, { status: 201 });
      },
    });
    await expect(store.insert({ ...record, payload: JSON.stringify({ text: "x".repeat(1_048_600) }) }))
      .rejects.toThrow("Trace payload must be between 1 byte and 1 MiB");
    expect(called).toBe(false);
  });
});
