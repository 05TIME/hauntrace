import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { AdapterError, createTimeoeHauntraceAdapter, type AuthenticatedScope } from "./index.js";
import { chamberTimelineAgent, type ChamberEventObservation } from "./chamber-agent.js";
import { SupabaseTraceStore } from "./supabase-store.js";

const supabaseUrl = process.env.SUPABASE_URL ?? "";
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
const serviceToken = process.env.TIMEOE_HAUNTRACE_SERVICE_TOKEN ?? "";
const port = Number(process.env.PORT ?? 8080);

if (!supabaseUrl || !publishableKey || !serviceToken) {
  throw new Error("SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and TIMEOE_HAUNTRACE_SERVICE_TOKEN are required");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const registry = { get: (id: string, version: string) =>
  id === chamberTimelineAgent.name && version === chamberTimelineAgent.version ? chamberTimelineAgent : null
};

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

function sameSecret(received: string | undefined): boolean {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(serviceToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function accessToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const [scheme, token] = header.split(" ", 2);
  return scheme?.toLowerCase() === "bearer" && token ? token : null;
}

async function authenticatedUser(token: string): Promise<string | null> {
  try {
    const response = await fetch(supabaseUrl.replace(/\/+$/, "") + "/auth/v1/user", {
      method: "GET",
      headers: { apikey: publishableKey, Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!response.ok) return null;
    const user = await response.json() as { id?: unknown };
    return typeof user.id === "string" && UUID_RE.test(user.id) ? user.id : null;
  } catch {
    return null;
  }
}

async function bodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > 1_048_576) throw new AdapterError("Request body exceeds 1 MiB", "BODY_TOO_LARGE");
    chunks.push(bytes);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new AdapterError("Request body must be valid JSON", "INVALID_JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AdapterError("Request body must be a JSON object", "INVALID_INPUT");
  }
  return parsed as Record<string, unknown>;
}

function requireText(value: unknown, label: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new AdapterError(`Invalid ${label}`, "INVALID_INPUT");
  }
  return value.trim();
}

function sanitizeObservations(value: unknown): ChamberEventObservation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 1_000) {
    throw new AdapterError("observations must contain between 1 and 1,000 events", "INVALID_INPUT");
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new AdapterError(`Observation ${index} must be an object`, "INVALID_INPUT");
    }
    const item = raw as Record<string, unknown>;
    const eventId = typeof item.eventId === "string" && item.eventId.trim()
      ? requireText(item.eventId, "eventId")
      : `event-${index + 1}`;
    const eventType = typeof item.eventType === "string" && item.eventType.trim()
      ? requireText(item.eventType, "eventType", 80)
      : "unspecified";
    const timestamp = item.timestamp === null || item.timestamp === undefined || item.timestamp === ""
      ? null
      : requireText(item.timestamp, "timestamp", 64);
    // Whitelist only low-detail temporal fields; arbitrary event payloads are discarded.
    return { eventId, eventType, timestamp };
  });
}

function scopeFor(businessId: string, actorId: string): AuthenticatedScope {
  return {
    businessId,
    actorId,
    permissions: new Set(["trace:write", "trace:read", "trace:replay", "trace:what-if"] as const),
  };
}

function adapterFor(token: string) {
  return createTimeoeHauntraceAdapter({
    store: new SupabaseTraceStore({ url: supabaseUrl, publishableKey, accessToken: token }),
    agents: registry,
    maxTraceBytes: 1_048_576,
  });
}

async function authorize(req: IncomingMessage): Promise<{ token: string; userId: string } | null> {
  if (!sameSecret(typeof req.headers["x-timeoe-service-token"] === "string" ? req.headers["x-timeoe-service-token"] : undefined)) {
    return null;
  }
  const token = accessToken(req);
  if (!token) return null;
  const userId = await authenticatedUser(token);
  return userId ? { token, userId } : null;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    json(res, 200, { service: "HAUNTRACE TIMEOE adapter", status: "ok" });
    return;
  }

  try {
    const auth = await authorize(req);
    if (!auth) {
      json(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/runs") {
      const body = await bodyJson(req);
      const businessId = requireText(body.businessId, "businessId");
      const commandId = requireText(body.commandId, "commandId");
      const taskId = body.taskId === undefined || body.taskId === null ? undefined : requireText(body.taskId, "taskId");
      if (!UUID_RE.test(businessId)) throw new AdapterError("businessId must be a UUID", "INVALID_INPUT");
      const observations = sanitizeObservations(body.observations);
      const seed = typeof body.seed === "number" ? body.seed : 0;
      const startMs = typeof body.startMs === "number" ? body.startMs : 0;
      const stepMs = typeof body.stepMs === "number" ? body.stepMs : 1;
      const envelope = await adapterFor(auth.token).recordRun(scopeFor(businessId, auth.userId), {
        agentId: chamberTimelineAgent.name,
        agentVersion: chamberTimelineAgent.version,
        commandId,
        ...(taskId === undefined ? {} : { taskId }),
        observations,
        seed,
        startMs,
        stepMs,
      });
      json(res, 201, envelope);
      return;
    }

    const traceMatch = url.pathname.match(/^\/v1\/traces\/([0-9a-f-]{36})$/i);
    if (req.method === "GET" && traceMatch) {
      const traceId = traceMatch[1]!;
      const businessId = url.searchParams.get("businessId") ?? "";
      if (!UUID_RE.test(businessId) || !UUID_RE.test(traceId)) {
        throw new AdapterError("businessId and traceId must be UUIDs", "INVALID_INPUT");
      }
      const adapter = adapterFor(auth.token);
      const scope = scopeFor(businessId, auth.userId);
      const envelope = await adapter.getTrace(scope, traceId);
      const verification = await adapter.verify(scope, traceId);
      json(res, 200, { envelope, verification });
      return;
    }

    const replayMatch = url.pathname.match(/^\/v1\/traces\/([0-9a-f-]{36})\/replay$/i);
    if (req.method === "POST" && replayMatch) {
      const body = await bodyJson(req);
      const businessId = requireText(body.businessId, "businessId");
      const traceId = replayMatch[1]!;
      if (!UUID_RE.test(businessId) || !UUID_RE.test(traceId)) {
        throw new AdapterError("businessId and traceId must be UUIDs", "INVALID_INPUT");
      }
      const result = await adapterFor(auth.token).replayRun(scopeFor(businessId, auth.userId), traceId);
      json(res, 200, result);
      return;
    }

    const whatIfMatch = url.pathname.match(/^\/v1\/traces\/([0-9a-f-]{36})\/what-if$/i);
    if (req.method === "POST" && whatIfMatch) {
      const body = await bodyJson(req);
      const businessId = requireText(body.businessId, "businessId");
      const traceId = whatIfMatch[1]!;
      if (!UUID_RE.test(businessId) || !UUID_RE.test(traceId)) {
        throw new AdapterError("businessId and traceId must be UUIDs", "INVALID_INPUT");
      }
      if (!Array.isArray(body.patches) || body.patches.length > 1_000) {
        throw new AdapterError("patches must be an array with at most 1,000 items", "INVALID_INPUT");
      }
      const patches = new Map<string, { timestamp?: string | null }>();
      for (const raw of body.patches) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new AdapterError("Each what-if patch must be an object", "INVALID_INPUT");
        }
        const patch = raw as Record<string, unknown>;
        const eventId = requireText(patch.eventId, "patch eventId");
        if (!("timestamp" in patch)) {
          throw new AdapterError("Each patch must specify timestamp (string or null)", "INVALID_INPUT");
        }
        patches.set(eventId, {
          timestamp: patch.timestamp === null ? null : requireText(patch.timestamp, "patch timestamp", 64),
        });
      }
      const result = await adapterFor(auth.token).whatIfRun(
        scopeFor(businessId, auth.userId),
        traceId,
        (rawObservation) => {
          const observation = rawObservation as ChamberEventObservation;
          const patch = patches.get(observation.eventId);
          return patch ? { ...observation, timestamp: patch.timestamp ?? null } : observation;
        },
      );
      json(res, 200, result);
      return;
    }

    json(res, 404, { error: "not found" });
  } catch (error) {
    if (error instanceof AdapterError) {
      const status = error.code === "NOT_FOUND" ? 404 :
        error.code === "FORBIDDEN" ? 403 :
        error.code === "UNAUTHENTICATED" ? 401 :
        error.code === "TRACE_TOO_LARGE" || error.code === "BODY_TOO_LARGE" ? 413 : 400;
      json(res, status, { error: error.message, code: error.code });
      return;
    }
    // Do not return database/provider details or trace payloads to callers.
    json(res, 500, { error: "internal error" });
  }
});

server.listen(port, "0.0.0.0");
