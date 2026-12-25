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

Only call adapter methods after TIMEŒ COMMAND has authenticated and authorized the request. Pass `AuthenticatedScope` from trusted server-side session context; never construct it from client-submitted fields.

The storage implementation must:
- Enforce `businessId` in every read and write query.
- Use private storage and row-level security; deny anonymous access.
- Prevent updates/deletes by ordinary application roles unless a separately audited retention workflow requires them.
- Apply database uniqueness to `traceId` and appropriate business scope.
- Keep credentials and secrets out of observations and agent state.

## Operations

- `recordRun`: run a registered agent version, verify the trace can be replayed by HAUNTRACE, and persist the envelope.
- `getTrace`: retrieve a trace only within the authenticated business scope.
- `verify`: verify the stored hash chain.
- `replayRun`: replay using the exact registered agent version; fail closed if unavailable.
- `whatIfRun`: produce an in-memory counterfactual without persisting or changing the source trace.

The envelope records separate wall-clock `recordedAt` and simulated clock values inside the trace. Schema versions are explicit; unsupported versions fail closed.

## Trust limitations

A valid hash chain establishes internal consistency, not that the observations were true, that a trusted agent produced them, or that an external action occurred. TIMEŒ COMMAND should separately record approval and external-action receipts in its own authoritative business ledger, with references to the HAUNTRACE `traceId`.

The public Séance share-link format embeds the complete trace in a URL fragment and is not encrypted. Do not use public share links for business traces or traces containing personal, financial, or confidential data.

## Validation status

The adapter and focused tests are being introduced on a feature branch. They must pass repository typecheck, build, and test workflows, plus TIMEŒ-side integration and database/RLS acceptance tests, before production use. A hash-chain test is not a substitute for authorization, privacy, or side-effect boundary tests.
