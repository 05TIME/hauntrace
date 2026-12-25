# TIMEŒ COMMAND adapter boundary

This package is an integration boundary, not an independent command executor.

## Ownership

- TIMEŒ COMMAND authenticates the user, derives the business and actor scope, authorizes every operation, owns approvals, and performs all external side effects.
- HAUNTRACE creates deterministic traces, verifies hash chains, replays known agent versions, and runs read-only counterfactual simulations.
- The adapter has no capability to send messages, make bookings, charge payments, or mutate business state.

## Host integration

Construct `createTimeoeHauntraceAdapter` with:
1. A private `TraceStore` implementation.
2. An `AgentRegistry` that resolves exact, immutable agent versions.
3. Optional clock, ID generator, size limit, and input sanitizer.

For TIMEŒ CHAMBER, `SupabaseTraceStore` is available. It uses the caller's Supabase publishable key and verified user access token; it does not accept or expose a service-role key. It writes JSONB payloads to `public.timeoe_execution_traces` and reads only the requested business/trace pair.

Only call adapter methods after TIMEŒ COMMAND has authenticated and authorized the request. Pass `AuthenticatedScope` from trusted server-side session context; never construct it from client-submitted fields.

The TIMEŒ CHAMBER migration `20261225210744_timeoe_hauntrace_execution_traces` creates an append-only table with RLS enabled, no `anon` grants, and only `SELECT`/`INSERT` for `authenticated`. Its current RLS policy is owner-scoped (`owner_id = auth.uid()` and `actor_id = auth.uid()`); it does not yet grant shared business-member access. The CHAMBER project currently has no `businesses` or `memberships` tables, so until that authorization model is added, use the authenticated owner's UUID as the tenant/business scope for personal chambers.

The storage implementation must:
- Enforce `businessId` in every read and write query.
- Use the caller's verified access token so RLS is enforced; never put a service-role key in a client or browser.
- Deny anonymous access and avoid update/delete operations for immutable traces.
- Apply database uniqueness to `traceId` within the tenant scope.
- Keep credentials and secrets out of observations and agent state.

## Operations

- `recordRun`: run a registered agent version, verify the trace can be replayed by HAUNTRACE, and persist the envelope.
- `getTrace`: retrieve a trace only within the authenticated business scope.
- `verify`: verify the stored hash chain.
- `replayRun`: replay using the exact registered agent version; fail closed if unavailable.
- `whatIfRun`: produce an in-memory counterfactual without persisting or changing the source trace.

The envelope records separate wall-clock `recordedAt` and simulated clock values inside the trace. Schema versions are explicit; unsupported versions fail closed. Recording rejects traces above 1 MiB or 1,000 observations, and validates JSON-safe trace data before persistence. Retrieval cross-checks envelope metadata against the database row. Counterfactual simulation refuses traces whose hash chain fails verification.

## Trust limitations

A valid hash chain establishes internal consistency, not that the observations were true, that a trusted agent produced them, or that an external action occurred. TIMEŒ COMMAND should separately record approval and external-action receipts in its own authoritative business ledger, with references to the HAUNTRACE `traceId`.

The public Séance share-link format embeds the complete trace in a URL fragment and is not encrypted. Do not use public share links for business traces or traces containing personal, financial, or confidential data.

## Validation status

The adapter and focused tests are being introduced on a feature branch. They must pass repository typecheck, build, and test workflows, plus TIMEŒ-side integration and database/RLS acceptance tests, before production use. A hash-chain test is not a substitute for authorization, privacy, or side-effect boundary tests.
