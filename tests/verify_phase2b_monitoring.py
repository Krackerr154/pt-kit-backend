"""Offline Phase 2B browser verification for PT-Kit Live Monitor.

Exercises the RUNNING, STOPPING, ABORTED, and telemetry-loss/recovery flows
across 9 target viewports (Light on all 9 + Dark on 390x844 and 1440x900)
against deterministic local fixtures only. Never contacts any live instrument.
"""
import argparse
import asyncio
import copy
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets, static_response
    from .verify_ptkit_v05 import ARCHIVE, CONFIG, ORIGIN, SAMPLES, check_chart
    from .verify_running_view import settle
else:
    from ptkit_fixtures import load_assets, static_response
    from verify_ptkit_v05 import ARCHIVE, CONFIG, ORIGIN, SAMPLES, check_chart
    from verify_running_view import settle

ALL_RUNNING_SIZES = [
    (320, 568), (390, 844), (430, 932), (844, 390),
    (768, 1024), (1024, 768), (1280, 720), (1440, 900), (1920, 1080),
]
DARK_SIZES = {(390, 844), (1440, 900)}
RUNNING_SHOTS = {
    (1440, 900, 'light'), (1440, 900, 'dark'),
    (390, 844, 'light'), (390, 844, 'dark'),
    (320, 568, 'light'), (844, 390, 'light'),
}


class Phase2BFixtures:
    """Deny-by-default offline API fixture controller for Phase 2B monitoring checks."""

    def __init__(self, assets, *, age_seconds=0.25, connected=True, running=True, status_code=200):
        self.assets = assets
        self.age_seconds = age_seconds
        self.connected = connected
        self.running = running
        self.aborted = False
        self.empty_idle = False
        self.status_code = status_code
        self.samples = [dict(row, state_code=2) for row in SAMPLES]
        self.stop_status = 200
        self.stop_body = {'status': 'stopped'}
        self.calls = []
        self.blocked = []
        self.stop_posts = []

    def current_status_payload(self):
        if self.running:
            exp = dict(ARCHIVE, id=42, status='WAITING', cycles=2, duration=60,
                       sample_name='Fixture 42', max_temp=90)
            rows = copy.deepcopy(self.samples)
        elif self.aborted:
            exp = None
            rows = copy.deepcopy(self.samples)
        elif self.empty_idle:
            exp = None
            rows = []
        else:
            exp = None
            rows = [dict(SAMPLES[0], state_code=0, state_label='IDLE', cycle_num=0)]
        return {
            'active_experiment': exp,
            'recent_data': rows,
            'device': {
                'connected': self.connected,
                'age_seconds': self.age_seconds,
                'last_seen_at': 1767603600,
            },
        }

    def reply(self, method, url):
        if method == 'GET' and url in self.assets:
            return self.assets[url]
        if not url.startswith(ORIGIN + '/'):
            return None
        path = url[len(ORIGIN):]
        if method == 'POST' and path == '/api/stop_experiment':
            self.stop_posts.append({'url': path})
            if self.stop_status == 200 and self.stop_body.get('status') == 'stopped':
                self.running = False
                self.aborted = True
            return {'status': self.stop_status, 'json': self.stop_body}
        if method != 'GET':
            return None
        local = static_response(path)
        if local is not None:
            return local
        if path == '/api/current_status':
            if self.status_code != 200:
                return {'status': self.status_code, 'json': {'detail': 'Simulated backend outage'}}
            return {'status': 200, 'json': self.current_status_payload()}
        replies = {
            '/api/experiments': [ARCHIVE],
            '/api/archive/count': {'count': 1},
            '/api/get_config': CONFIG,
        }
        if path in replies:
            return {'status': 200, 'json': replies[path]}
        return None

    async def route(self, route):
        req = route.request
        rep = self.reply(req.method, req.url)
        if rep is None:
            self.blocked.append([req.method, req.url])
            await route.abort()
            return
        self.calls.append([req.method, req.url.removeprefix(ORIGIN), rep.get('status', 200)])
        await route.fulfill(**rep)


RUNNING_PROBE = '''async () => {
  const read = selector => new Promise(resolve => {
    const el = document.querySelector(selector);
    if (!el) return resolve(null);
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      const { x, y, width, height, right, bottom } = entry.boundingClientRect;
      const hit = (u, v) => {
        const target = document.elementFromPoint(x + width * u, y + height * v);
        return !!target && (target === el || el.contains(target));
      };
      resolve({
        x, y, width, height, right, bottom,
        ratio: entry.intersectionRatio,
        clear: hit(0.5, 0.5) && hit(0.5, 0.08) && hit(0.5, 0.92),
        overflow: el.scrollWidth - el.clientWidth,
      });
    });
    observer.observe(el);
  });
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const [plot, stop] = await Promise.all([read('#liveChart'), read('#stopBtn')]);
  const statBox = id => {
    const el = document.getElementById(id)?.closest('.stat-box');
    return rect(el);
  };
  const clipped = [...document.querySelectorAll('.stat-box, .stat-val, .stat-meta, #chartToolbar, #runOverview')]
    .filter(el => el.offsetWidth && el.scrollWidth > el.clientWidth + 1)
    .map(el => el.id || el.className);
  const root = document.documentElement;
  return {
    width: innerWidth,
    height: innerHeight,
    scrollY,
    overX: root.scrollWidth - innerWidth,
    overY: root.scrollHeight - innerHeight,
    plot,
    stop,
    clipped,
    kpis: {
      ir: statBox('valIR'),
      tc: statBox('valTC'),
      lux: statBox('valLux'),
      rateIR: statBox('rateIR'),
      rateTC: statBox('rateTC'),
    },
    leftCol: rect(document.querySelector('.left-col')),
    rightCol: rect(document.querySelector('.right-col')),
  };
}'''


async def open_context(browser, trace, width, height, theme):
    ctx = await browser.new_context(
        viewport={'width': width, 'height': height},
        color_scheme=theme,
        locale='en-US',
        timezone_id='UTC',
        reduced_motion='reduce',
        offline=True,
        service_workers='block',
        is_mobile=width <= 900,
        has_touch=width <= 900,
    )
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(6500)
    page_errors = []
    console_errors = []
    page.on('pageerror', lambda err: page_errors.append(str(err)))
    page.on('console', lambda msg: console_errors.append(msg.text) if msg.type == 'error' else None)
    await page.goto(ORIGIN + '/')
    await expect(page.locator('html')).to_have_attribute('data-theme', theme)
    await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
    await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
    await expect(page.locator('#valTime')).to_have_text('00:12')
    await check_chart(page, '#liveChart', len(SAMPLES))
    await settle(page)
    return ctx, page, page_errors, console_errors


async def check_zoom_survival(page, trace, tag):
    """Trigger a real Ctrl+wheel zoom on #liveChart and verify the zoomed x-domain survives a live poll."""
    before = await page.evaluate('''() => ({
      min: chart.scales.x.min,
      max: chart.scales.x.max,
      count: chart.data.datasets[0].data.length,
    })''')
    before_span = before['max'] - before['min']
    assert before_span > 4, (tag, 'expected full sample span before zoom', before)

    box = await page.locator('#liveChart').bounding_box()
    assert box and box['width'] > 0 and box['height'] > 0, (tag, box)
    cx = box['x'] + box['width'] / 2
    cy = box['y'] + box['height'] / 2
    await page.mouse.move(cx, cy)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -180)
    await page.mouse.wheel(0, -180)
    await page.keyboard.up('Control')

    await page.wait_for_function(
        'span => chartZoomActive === true && (chart.scales.x.max - chart.scales.x.min) < span - 0.5',
        arg=before_span,
    )
    assert await page.evaluate(
        'document.getElementById("resetZoomButton").disabled === false '
        '&& document.getElementById("resetZoomButton").dataset.zoomed === "true"'
    ), (tag, 'resetZoomButton should be enabled after zoom')
    zoomed = await page.evaluate('''() => ({
      min: chart.scales.x.min,
      max: chart.scales.x.max,
      active: chartZoomActive,
    })''')

    # Append a fresh live sample and trigger a status poll
    next_t = len(trace.samples)
    async with page.expect_response(
        lambda r: r.url == ORIGIN + '/api/current_status' and r.status == 200, timeout=5000,
    ):
        trace.samples.append({
            'total_time': next_t, 'phase_time': next_t, 'cycle_num': 1,
            'state_label': 'HEATING', 'state_code': 2,
            'ir_temp': 24 + next_t / 2, 'tc_temp': 23 + next_t / 4,
            'current_lux': 1200 + next_t, 'mode': ARCHIVE['mode'],
        })
        await page.evaluate('updateStatus(true)')
    await page.wait_for_function(
        'expected => chart.data.datasets[0].data.length === expected',
        arg=len(trace.samples),
    )
    await settle(page)

    after = await page.evaluate('''() => ({
      min: chart.scales.x.min,
      max: chart.scales.x.max,
      active: chartZoomActive,
      count: chart.data.datasets[0].data.length,
    })''')
    assert after['active'] is True, (tag, 'chartZoomActive reset across live poll', after)
    assert abs(after['min'] - zoomed['min']) < 0.05 and abs(after['max'] - zoomed['max']) < 0.05, (
        tag, 'zoomed x-axis domain shifted across live poll', zoomed, after,
    )
    return {'before': before, 'zoomed': zoomed, 'after_poll': after}


async def check_running_viewport(browser, assets, out, width, height, theme):
    tag = f'{width}x{height}-running-{theme}'
    trace = Phase2BFixtures(assets)
    ctx, page, page_errors, console_errors = await open_context(browser, trace, width, height, theme)
    try:
        info = await page.evaluate(RUNNING_PROBE)
        assert info['overX'] == 0 and info['overY'] == 0, (tag, 'page overflow', info)
        assert not info['clipped'], (tag, 'clipped elements', info['clipped'])
        assert info['plot'] and info['plot']['ratio'] >= 0.999 and info['plot']['clear'], (tag, info['plot'])
        assert info['plot']['height'] >= 160, (tag, info['plot'])
        assert info['stop'] and info['stop']['ratio'] >= 0.999 and info['stop']['clear'], (tag, info['stop'])
        assert info['stop']['height'] >= 44 and info['stop']['overflow'] <= 1, (tag, info['stop'])
        await expect(page.locator('#stickyStop')).to_be_hidden()

        kpis = info['kpis']
        assert all(kpis.values()), (tag, kpis)
        if width <= 900:
            # 3-up compact KPI strip: IR, TC, Lux share row 1; Heating Rates share row 2 below
            ir, tc, lux = kpis['ir'], kpis['tc'], kpis['lux']
            r_ir, r_tc = kpis['rateIR'], kpis['rateTC']
            assert abs(ir['y'] - tc['y']) <= 2 and abs(ir['y'] - lux['y']) <= 2, (tag, 'row 1 KPIs misaligned', kpis)
            assert ir['x'] < tc['x'] < lux['x'], (tag, 'row 1 KPI order wrong', kpis)
            assert lux['right'] <= width + 1 and ir['x'] >= -1, (tag, kpis)
            assert r_ir['y'] >= ir['bottom'] - 2 and abs(r_ir['y'] - r_tc['y']) <= 2, (tag, 'row 2 rates misaligned', kpis)
            assert r_ir['x'] < r_tc['x'], (tag, kpis)
            if height >= 700:
                for kpi_name, kpi in (('ir', ir), ('tc', tc), ('lux', lux)):
                    assert kpi['y'] >= -1 and kpi['bottom'] <= info['stop']['y'] + 1, (
                        tag, f'portrait KPI {kpi_name} must be visible above #stopBtn without scrolling', kpi, info['stop'],
                    )
        else:
            # Desktop split view: monitor left, control/summary right
            assert info['leftCol']['right'] <= info['rightCol']['x'] + 2, (tag, info['leftCol'], info['rightCol'])

        if (width, height, theme) in RUNNING_SHOTS:
            await page.screenshot(path=out / f'{tag}.png', animations='disabled')

        zoom_info = await check_zoom_survival(page, trace, tag)
        assert not page_errors, (tag, page_errors)
        assert not console_errors, (tag, console_errors)
        assert not trace.blocked, (tag, trace.blocked)
        assert all(m == 'GET' for m, _, _ in trace.calls), (tag, trace.calls)
        print('PASS', tag, f'plot={int(info["plot"]["width"])}x{int(info["plot"]["height"])}', flush=True)
        return {'layout': info, 'zoom': zoom_info}
    finally:
        await ctx.close()


async def check_stop_and_aborted_flow(browser, assets, out, width, height):
    tag = f'{width}x{height}-stop-aborted'
    is_sheet = width <= 600
    trace = Phase2BFixtures(assets)
    ctx, page, page_errors, console_errors = await open_context(browser, trace, width, height, 'light')
    try:
        # 1. Open Stop overlay and verify geometry (bottom sheet <=600px vs centered dialog >600px)
        await page.locator('#stopBtn').click()
        await expect(page.locator('#stopModal')).to_be_visible()
        await expect(page.locator('#confirmStop')).to_be_focused()
        await settle(page)

        modal_info = await page.evaluate('''() => {
          const modal = document.querySelector('#stopModal .modal');
          const handle = document.querySelector('#stopModal .modal-handle');
          const m = modal.getBoundingClientRect();
          const h = handle ? handle.getBoundingClientRect() : null;
          const hStyle = handle ? getComputedStyle(handle) : null;
          return {
            modal: { x: m.x, y: m.y, width: m.width, height: m.height, right: m.right, bottom: m.bottom },
            handle: h ? { width: h.width, height: h.height, display: hStyle.display } : null,
            vw: innerWidth,
            vh: innerHeight,
          };
        }''')
        m = modal_info['modal']
        h = modal_info['handle']
        assert h is not None, (tag, 'missing .modal-handle inside #stopModal')
        if is_sheet:
            assert h['display'] != 'none' and h['width'] >= 30 and h['height'] >= 3, (tag, 'sheet handle not visible', modal_info)
            assert abs(m['bottom'] - height) <= 2 and m['width'] >= width - 4, (tag, 'bottom sheet not pinned', modal_info)
            await page.screenshot(path=out / f'{width}x{height}-stop-sheet.png', animations='disabled')
        else:
            assert h['display'] == 'none' or h['height'] == 0, (tag, 'handle should be hidden on desktop', modal_info)
            assert m['y'] > 80 and m['bottom'] < height - 80, (tag, 'desktop dialog not vertically centered', modal_info)
            assert abs((m['x'] + m['right']) / 2 - width / 2) <= 20, (tag, 'desktop dialog not horizontally centered', modal_info)
            await page.screenshot(path=out / f'{width}x{height}-stop-dialog.png', animations='disabled')

        # 2. Escape cancels cleanly -> 0 POSTs, focus restored to #stopBtn
        await page.keyboard.press('Escape')
        await expect(page.locator('#stopModal')).to_be_hidden()
        await expect(page.locator('#stopBtn')).to_be_focused()
        assert len(trace.stop_posts) == 0

        # 3. Cancel button cancels cleanly -> 0 POSTs, focus restored to #stopBtn
        await page.locator('#stopBtn').click()
        await expect(page.locator('#stopModal')).to_be_visible()
        await page.locator('#cancelStop').click()
        await expect(page.locator('#stopModal')).to_be_hidden()
        await expect(page.locator('#stopBtn')).to_be_focused()
        assert len(trace.stop_posts) == 0

        # 4. Confirm Stop -> exactly 1 POST /api/stop_experiment, transitions to ABORTED
        await page.locator('#stopBtn').click()
        await expect(page.locator('#stopModal')).to_be_visible()
        async with page.expect_response(
            lambda r: r.url == ORIGIN + '/api/stop_experiment' and r.request.method == 'POST',
            timeout=5000,
        ):
            await page.evaluate('''() => {
              const btn = document.getElementById('confirmStop');
              btn.click();
              btn.click();
            }''')

        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'ABORTED')
        await expect(page.locator('#stopModal')).to_be_hidden()
        await expect(page.locator('#finishedPanel')).to_be_visible()
        await expect(page.locator('#terminalResultBanner')).to_have_attribute('data-outcome', 'ABORTED')
        await expect(page.locator('#downloadLink')).to_be_visible()
        assert await page.locator('#downloadLink').get_attribute('href') == '/api/export/42'
        assert len(trace.stop_posts) == 1, (tag, trace.stop_posts)

        # Frozen chart remains visible, unobstructed, and painted in ABORTED
        await expect(page.locator('#chartOverlay')).to_be_hidden()
        await expect(page.locator('#liveChart')).to_be_visible()
        await check_chart(page, '#liveChart', len(SAMPLES))
        await settle(page)

        # Verify ABORTED viewport fit, stepper non-clipping, and in-viewport frozen chart
        aborted_layout = await page.evaluate('''async () => {
          const rect = el => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
          };
          const chartRatio = await new Promise(resolve => {
            const el = document.querySelector('#liveChart');
            const obs = new IntersectionObserver(([entry]) => {
              obs.disconnect();
              const r = entry.boundingClientRect;
              resolve({
                x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom,
                ratio: entry.intersectionRatio,
              });
            });
            obs.observe(el);
          });
          const stepper = document.querySelector('#phaseStepper');
          const stepperItems = [...document.querySelectorAll('#phaseStepper li')].map(rect);
          const root = document.documentElement;
          return {
            width: innerWidth,
            height: innerHeight,
            overX: root.scrollWidth - innerWidth,
            overY: root.scrollHeight - innerHeight,
            chart: chartRatio,
            stepper: stepper ? {
              ...rect(stepper),
              scrollWidth: stepper.scrollWidth,
              clientWidth: stepper.clientWidth,
              maxItemRight: stepperItems.length ? Math.max(...stepperItems.map(i => i.right)) : 0,
            } : null,
            resultCards: rect(document.querySelector('#resultSummaryCards')),
          };
        }''')
        assert aborted_layout['overX'] == 0, (tag, 'horizontal overflow in ABORTED', aborted_layout)
        stepper = aborted_layout['stepper']
        assert stepper and stepper['scrollWidth'] <= stepper['clientWidth'] + 1, (
            tag, 'phase-stepper clips horizontally in ABORTED', stepper,
        )
        assert stepper['right'] <= width + 1 and stepper['maxItemRight'] <= width + 1, (
            tag, 'phase-stepper extends past viewport in ABORTED', stepper,
        )
        chart_box = aborted_layout['chart']
        if width > 900:
            assert aborted_layout['overY'] == 0, (tag, 'desktop ABORTED overflows viewport vertically', aborted_layout)
            assert chart_box['ratio'] >= 0.999, (tag, 'desktop ABORTED chart clipped', chart_box)
            assert aborted_layout['resultCards'] and aborted_layout['resultCards']['bottom'] <= height + 1, (
                tag, 'desktop ABORTED #resultSummaryCards clipped below viewport', aborted_layout['resultCards'],
            )
        else:
            visible_chart_h = min(chart_box['bottom'], height) - max(chart_box['y'], 0)
            assert chart_box['ratio'] >= 0.6 and visible_chart_h >= 100, (
                tag, 'mobile ABORTED frozen #liveChart not visibly painted in viewport', chart_box,
            )

        # Honest stop wording: must not falsely claim physical lamp shutdown from server response
        aborted_text = await page.evaluate('''() => [
          document.getElementById('runActionNotice')?.textContent || '',
          document.getElementById('chartOverlay')?.textContent || '',
          document.getElementById('finishedPanel')?.textContent || '',
          document.getElementById('sysLog')?.textContent || '',
        ].join(' ')''')
        assert 'lamp is off' not in aborted_text.lower(), (tag, 'false physical lamp-off claim', aborted_text)

        await page.screenshot(path=out / f'{width}x{height}-aborted-light.png', animations='disabled')

        # 5. NEW EXPERIMENT resets cleanly to IDLE
        trace.aborted = False
        trace.empty_idle = True
        await page.locator('#newExperimentBtn').click()
        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'IDLE')
        await expect(page.locator('#finishedPanel')).to_be_hidden()
        await expect(page.locator('#setupForm')).to_be_visible()
        assert await page.evaluate('scientificSeries.samples.length === 0')

        assert not page_errors, (tag, page_errors)
        assert not console_errors, (tag, console_errors)
        assert not trace.blocked, (tag, trace.blocked)
        print('PASS', tag, flush=True)
        return modal_info
    finally:
        await ctx.close()


async def check_freshness_boundaries_browser(browser, assets, width, height):
    """Verify exact freshness transitions (3.9s -> 4.0s -> 10.0s -> 503 outage -> 0.2s recovery) in Chromium."""
    tag = f'{width}x{height}-freshness-boundaries'
    trace = Phase2BFixtures(assets, age_seconds=3.9, connected=True, running=True)
    ctx, page, page_errors, console_errors = await open_context(browser, trace, width, height, 'light')
    try:
        async def poll_and_expect(age, connected, status_code, esp32_state, backend_text, notice_visible, notice_sub=None):
            async with page.expect_response(
                lambda r: r.url == ORIGIN + '/api/current_status' and r.status == status_code,
                timeout=5000,
            ):
                trace.age_seconds = age
                trace.connected = connected
                trace.status_code = status_code
                await page.evaluate('updateStatus(true)')
            await expect(page.locator('#connStatus')).to_have_text(f'ESP32 {esp32_state}')
            await expect(page.locator('#connStatus')).to_have_attribute('data-status', esp32_state)
            await expect(page.locator('#backendStatus')).to_have_text(backend_text)
            if notice_visible:
                await expect(page.locator('#telemetryNotice')).to_be_visible()
                if notice_sub:
                    await expect(page.locator('#telemetryNotice')).to_contain_text(notice_sub)
            else:
                await expect(page.locator('#telemetryNotice')).to_be_hidden()
            await expect(page.locator('#stopBtn')).to_be_visible()
            await expect(page.locator('#stopBtn')).to_be_enabled()

        # 3.9s -> connected
        await poll_and_expect(3.9, True, 200, 'connected', 'Backend online', False)
        # 4.0s -> stale notice
        await poll_and_expect(4.0, True, 200, 'stale', 'Backend online', True, 'TELEMETRY STALE')
        # 10.0s -> offline notice
        await poll_and_expect(10.0, True, 200, 'disconnected', 'Backend online', True, 'TELEMETRY OFFLINE')
        # 503 backend outage -> keeps #stopBtn enabled
        await poll_and_expect(10.0, True, 503, 'disconnected', 'Backend offline', True)
        # 0.2s recovery -> clears notice
        await poll_and_expect(0.2, True, 200, 'connected', 'Backend online', False)
        await expect(page.locator('#healthIR')).to_have_text('Live')

        assert not page_errors, (tag, page_errors)
        assert all('503' in m and 'Failed to load resource' in m for m in console_errors), (tag, console_errors)
        assert not trace.blocked, (tag, trace.blocked)
        assert len(trace.stop_posts) == 0
        print('PASS', tag, flush=True)
    finally:
        await ctx.close()


async def main(out):
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()
    results = {'running': {}, 'stop_aborted': {}}
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            for w, h in ALL_RUNNING_SIZES:
                results['running'][f'{w}x{h}-light'] = await check_running_viewport(browser, assets, out, w, h, 'light')
                if (w, h) in DARK_SIZES:
                    results['running'][f'{w}x{h}-dark'] = await check_running_viewport(browser, assets, out, w, h, 'dark')

            for w, h in [(390, 844), (1440, 900)]:
                results['stop_aborted'][f'{w}x{h}'] = await check_stop_and_aborted_flow(browser, assets, out, w, h)
                await check_freshness_boundaries_browser(browser, assets, w, h)
        finally:
            await browser.close()

    expected_shots = [
        '1440x900-running-light.png',
        '1440x900-running-dark.png',
        '1440x900-stop-dialog.png',
        '1440x900-aborted-light.png',
        '390x844-running-light.png',
        '390x844-running-dark.png',
        '390x844-stop-sheet.png',
        '390x844-aborted-light.png',
        '320x568-running-light.png',
        '844x390-running-light.png',
    ]
    missing = [name for name in expected_shots if not (out / name).is_file()]
    assert not missing, f'Missing expected screenshots: {missing}'

    (out / 'phase2b-summary.json').write_text(json.dumps(results, indent=2))
    print(
        f'PHASE 2B BROWSER MATRIX PASS: {len(results["running"])} running viewport/theme checks, '
        f'{len(results["stop_aborted"])} stop/aborted/reset flows, 2 freshness boundary sweeps, '
        f'{len(expected_shots)} screenshots saved',
        flush=True,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(main(parser.parse_args().out))
