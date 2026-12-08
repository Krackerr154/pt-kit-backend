# Fix #1: server-authoritative telemetry freshness

## Approved scope

Correct only the dashboard's ESP32 connection/readiness and sensor freshness. Preserve all UI layout, experiment configuration, statistics, firmware, database schema and server-side command guards. Existing unrelated compose modifications and backup files remain untouched.

## Root cause and intended behavior

The dashboard currently timestamps the first locally observed sample signature as fresh. Cached telemetry can therefore display Live/READY for several seconds after every reload, even when `/api/current_status.device` reports disconnected. Unchanged sensor values can also falsely appear stale.

Use the API's receipt-based device metadata as the authority. Retain the actual reported sample age for sensor labels and connection gating, including on the first response and when telemetry values repeat. Missing/invalid freshness metadata must not unlock hardware controls. Backend failures must lock controls without resetting known sample age. Keep the local virtual-device test server aligned with the same status contract if needed for regression coverage.

## One implementation phase

1. Add a regression test for the exact cached-data false-ready path; run it against current code and record the expected failure.
2. Make the smallest freshness/state-wiring change. Add tests for steady fresh readings, stale/disconnected transitions, unknown metadata, reload and network failure as implementation evolves.
3. Run existing frontend regression tests and relevant backend guard tests. Exercise the actual dashboard with isolated API fixtures, plus unmodified public API read-back.
4. Independently review the diff, commit only this fix, and push the existing branch.
5. Deploy only the web container after tests pass; the user has explicitly approved that recreation. Keep database/adminer/firmware unchanged. Verify the running image, exact public asset, runtime status, and database counts.

## Acceptance criteria

- A disconnected/stale cached buffer cannot produce connected/READY/Live after reload.
- Sample age reflects the server's age, not time since opening the page.
- Fresh packets with identical values remain fresh.
- Missing/invalid metadata and backend failure fail closed.
- Desktop and mobile review controls share the same readiness decision.
- Existing server-side hardware rejection remains intact; no real instrument commands are sent during testing.
- No layout changes, no experiment records created/deleted, no container or volume pruning.

## Risks and rollback

Recreating the web container briefly interrupts requests and resets its in-memory cache. No active experiment was reported at preflight. Retain the old image ID/tag and prior source commit for rollback; do not delete it. Check live activity again immediately before deployment and stop for a decision if a run has begun.
