# PT-Kit browser baseline · Phase 0B

This is a **test-only** checkpoint for the original static frontend. Run from a clean worktree. Never point a test at a live server, load a service `.env`, or run a production database startup. No web server, attached device or database is needed. Fixture values are synthetic, not measurements.

## Prepare once

Use Node 24, system Google Chrome at `/usr/bin/google-chrome` and a dedicated Python 3.12 environment outside the checkout. Set `QA` to a fresh absolute directory outside the repo. The receipt includes the exact `qa-freeze.txt` used on Forge. The following is the minimum setup for a new QA host:

```sh
: "${QA:?Choose a new external directory}"
umask 077
mkdir -p "$QA"
uv venv --python /usr/bin/python3 "$QA/venv"
uv pip install --python "$QA/venv/bin/python" -r requirements.txt pytest pytest-asyncio playwright
export PTKIT_QA_ASSETS="$QA/assets"
"$QA/venv/bin/python" tests/ptkit_fixtures.py --fetch
```

`--fetch` is separate from execution. It provisions only missing public JS, stylesheet and font dependencies by exact URL and SHA-256 from `tests/browser_assets.json`; it does not open the web app. No network repair during tests. If provider bytes drift, use the preserved QA cache or review new bytes and the manifest separately. A missing or invalid pinned file must fail the run.

## Run

Keep the cache path set. For each run choose a fresh `OUT` outside the checkout. Use a QA-only environment with no service variables or local credentials. Do not use optimized Python (`-O`) as that disables assertions.

```sh
: "${QA:?Missing QA path}" "${OUT:?Choose a new evidence directory}"
export PTKIT_QA_ASSETS="$QA/assets" PYTHONDONTWRITEBYTECODE=1
PY="$QA/venv/bin/python"
node --test --test-reporter=tap frontend_tests/*.test.js tests/js/*.test.js
node frontend_tests/priority1_integration.test.js
node tests/js/pt-stats.test.js
"$PY" -m pytest -p no:cacheprovider -q tests/test_phase1_device_readiness.py tests/test_protocol.py tests/test_mock_device_status.py tests/test_ptkit_fixtures.py
"$PY" -m pytest -p no:cacheprovider -q -o addopts='' tests/test_models.py
"$PY" tests/verify_device_freshness.py --out "$OUT/freshness"
"$PY" tests/verify_ptkit_v05.py --out "$OUT/pages"
```

Record each exit code, not only the last. The models module is separately selected because `pytest.ini` normally ignores it. The full unrelated simulator/firmware suite is not part of this gate. The TAP runner can insert a failing *file* entry after successful named cases when an unhandled rejection escapes a test. Compare test identities and direct script exits, not just totals.

## Browser checks

Both scripts run in offline Chrome contexts with service workers disabled and intercepted requests. Assets have explicit mappings; add individual mappings when new reviewed files are introduced. There is no filesystem or live HTTP fallback. The freshness suite has 13 scenarios at each of two sizes. The page suite also exercises the original dashboard, archive, and calibration UI with real local HTML/JS, Chart.js and static synthetic responses. A single locally intercepted 409 Start rejection and an archive 503 are intentional. No successful Start, Stop or calibration command is allowed in browser tests. Stop confirmation is opened and cancelled only. Archive downloads verify the frontend route and received test bytes, not backend CSV generation.

The page suite stores one JSON record per case with viewport, controls, geometry, request results, diagnostics and screenshot hashes. It reports **failure** after collecting the matrix if any first-screen or caption checks fail. A Playwright auto-scroll into view does not count as initial visibility. Review `summary.json` plus each `*-running.json` before interpreting a red result. At the original baseline, a mobile run can retain a desktop grid track, a desktop plot can be clipped by its scroll parent, and heating-rate captions can describe the wrong state. These are application findings, not permitted exceptions. Do not update expectations to bless them. A product change needs separate approval.
