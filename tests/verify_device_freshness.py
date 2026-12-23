"""Browser regression for dashboard freshness, using isolated API fixtures only.

Run with Playwright, system Google Chrome and the pinned QA cache:
  python tests/ptkit_fixtures.py --fetch  # one-time public dependency setup only
  python tests/verify_device_freshness.py --out /path/to/artifacts
No request is sent to a real PT-Kit backend or instrument.
"""
import argparse
import asyncio
import copy
import json
from pathlib import Path

from playwright.async_api import async_playwright

if __package__:
    from .ptkit_fixtures import load_assets, static_response
else:
    from ptkit_fixtures import load_assets, static_response

ORIGIN = "http://ptkit-freshness.test"
SAMPLE = {
    "ir_temp": 21.3, "tc_temp": 23.3, "current_lux": 6,
    "total_time": 0, "state_code": 0, "cycle_num": 0,
}


def payload(age, connected=True):
    return {
        "active_experiment": None,
        "device": {"connected": connected, "last_seen_at": 1794480803, "age_seconds": age},
        "recent_data": [copy.deepcopy(SAMPLE)],
    }


async def run(out):
    assets = load_assets()
    results = []
    out.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            executable_path="/usr/bin/google-chrome",
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        try:
            for width, height in [(1440, 900), (390, 844)]:
                context = await browser.new_context(
                    viewport={"width": width, "height": height}, offline=True, service_workers="block",
                )
                page = await context.new_page()
                errors = []
                writes = []
                unexpected_requests = []
                page.on("pageerror", lambda error, errors=errors: errors.append(str(error)))
                state = {"body": payload(2160000, False), "status": 200, "polls": 0}

                async def route(request_route, *, writes=writes, state=state,
                                unexpected_requests=unexpected_requests):
                    request = request_route.request
                    if request.method != "GET":
                        writes.append({"method": request.method, "url": request.url})
                        return await request_route.abort()
                    if request.url in assets:
                        return await request_route.fulfill(**assets[request.url])
                    if not request.url.startswith(ORIGIN + "/"):
                        unexpected_requests.append(request.url)
                        return await request_route.abort()
                    path = request.url.removeprefix(ORIGIN)
                    asset = static_response(path)
                    if asset is not None:
                        return await request_route.fulfill(**asset)
                    if path == "/api/current_status":
                        state["polls"] += 1
                        return await request_route.fulfill(
                            json=state["body"], status=state["status"],
                        )
                    if path == "/api/get_config":
                        return await request_route.fulfill(json={})
                    if path == "/api/archive/count":
                        return await request_route.fulfill(json={"count": 0})
                    if path == "/api/experiments":
                        return await request_route.fulfill(json=[])
                    unexpected_requests.append(path)
                    return await request_route.abort()

                await context.route("**/*", route)
                await page.add_init_script("""window.__falseReady=[];
                    addEventListener('DOMContentLoaded',()=>{
                      new MutationObserver(()=>{
                        const connection=document.querySelector('#connStatus')?.textContent||'';
                        if(connection.includes('ESP32 connected'))window.__falseReady.push(connection);
                      }).observe(document.querySelector('#connStatus'),{childList:true,subtree:true});
                    });""")

                async def check(name, expected, age=None, *, page=page, width=width):
                    await page.wait_for_function("""({expected,age}) => {
                        const c=document.querySelector('#connStatus');
                        const freshness=document.querySelector('#sampleFreshness')?.textContent;
                        return c && c.textContent.includes('ESP32 '+expected)
                          && (age===null || freshness==='Sample: '+Math.floor(age)+'s ago');
                    }""", arg={"expected": expected, "age": age})
                    data = await page.evaluate("""() => ({
                        connection:document.querySelector('#connStatus').textContent,
                        freshness:document.querySelector('#sampleFreshness').textContent,
                        ready:document.querySelector('#phaseReady').textContent,
                        desktopLocked:document.querySelector('#reviewStartBtn').disabled,
                        mobileLocked:document.querySelector('#mobileReviewBtn').disabled,
                        sensor:document.querySelector('#healthIR').textContent,
                        backend:document.querySelector('#backendStatus').textContent,
                        falseReady:window.__falseReady,
                        width:innerWidth
                    })""")
                    assert data["connection"] == f"ESP32 {expected}", (name, data)
                    assert await page.locator('#connStatus').get_attribute('data-status') == expected
                    locked = expected != "connected"
                    assert data["desktopLocked"] is locked, (name, data)
                    assert data["mobileLocked"] is locked, (name, data)
                    assert data["width"] == width
                    if age is not None:
                        assert data["freshness"] == f"Sample: {int(age)}s ago", (name, data)
                    if locked:
                        assert data["sensor"] != "Live", (name, data)
                    results.append({"width": width, "scenario": name, **data})
                    (out / "browser-freshness.json").write_text(json.dumps(results, indent=2))
                    return data

                async def update(body, status=200, *, page=page, state=state):
                    state.update(body=body, status=status)
                    async with page.expect_response(
                        lambda response: response.url == ORIGIN + '/api/current_status'
                        and response.status == status, timeout=5000,
                    ) as received:
                        await page.evaluate("updateStatus()")
                    response = await received.value
                    assert await response.json() == body
                    # Some consecutive cases share connection text and age. Wait
                    # for the application's distinguishable post-render field.
                    if status != 200:
                        await page.wait_for_function(
                            "document.querySelector('#backendStatus').textContent === 'Backend offline'"
                        )
                    elif not body['recent_data']:
                        await page.wait_for_function(
                            "document.querySelector('#sampleFreshness').textContent === 'Sample: waiting'"
                        )
                    elif body.get('device', {}).get('age_seconds') is None:
                        await page.wait_for_function(
                            "document.querySelector('#sampleFreshness').textContent === 'Sample: unknown'"
                        )

                await page.goto(ORIGIN + "/", wait_until="networkidle")
                data = await check("cached-offline-first-load", "disconnected", 2160000)
                assert data["falseReady"] == [], data
                await page.reload(wait_until="networkidle")
                data = await check("cached-offline-reload", "disconnected", 2160000)
                assert data["falseReady"] == [], data

                await update(payload(0.25))
                await check("fresh-packets", "connected", 0)
                # Sensor values remain identical while the virtual server reports
                # new packets. The old signature-based clock fails this case.
                await page.wait_for_timeout(12000)
                await check("identical-fresh-values-after-12s", "connected", 0)

                await update(payload(5))
                await check("stale", "stale", 5)
                await update(payload(12, False))
                await check("offline", "disconnected", 12)
                await update(payload(0.3))
                await check("recovered", "connected", 0)
                await update(payload(0.1, False))
                data = await check("disconnect-flag-authoritative", "disconnected", 0)
                assert data["backend"] == "Backend online"
                await update({"active_experiment": None, "recent_data": [SAMPLE]})
                data = await check("missing-metadata", "disconnected")
                assert data["freshness"] == "Sample: unknown", data
                await update(payload(None))
                data = await check("unknown-age", "disconnected")
                assert data["freshness"] == "Sample: unknown", data
                await update(payload(120, False))
                await check("known-age-before-backend-failure", "disconnected", 120)
                await update({}, 503)
                data = await check("backend-failure-retains-known-age", "disconnected", 120)
                assert data["backend"] == "Backend offline", data

                await update({"active_experiment": None, "device": {
                    "connected": False, "last_seen_at": None, "age_seconds": None,
                }, "recent_data": []})
                data = await check("empty-buffer", "disconnected")
                assert data["freshness"] == "Sample: waiting", data
                assert errors == [], errors
                assert writes == [], writes
                assert unexpected_requests == [], unexpected_requests
                await context.close()
        finally:
            await browser.close()
    out.mkdir(parents=True, exist_ok=True)
    (out / "browser-freshness.json").write_text(json.dumps(results, indent=2))
    expected_count = 26
    assert len(results) == expected_count, len(results)
    print(json.dumps({"passed": len(results), "expected": expected_count,
                      "runtime_errors": 0, "instrument_requests": 0,
                      "report": str(out / "browser-freshness.json")}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    asyncio.run(run(parser.parse_args().out))
