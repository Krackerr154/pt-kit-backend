"""Offline Phase 4 browser verification for PT-Kit Lux Calibration.

Exercises BOTH /static/calibration.html and the / dashboard guided calibration
dialog in real Chromium with a deny-by-default offline route policy:
  - Full v07 viewport matrix (Light on 9 viewports + Dark on 390x844 & 1440x900)
  - 1440x900 960px bench + 16px gap + 424px reference panel geometry & SVG/theme parity
  - Full 4-step calibration flow on /static/calibration.html (exact POST counts, 0 extra Save POST)
  - Stale prior-session rejection, missing-vs-zero lux, 409, 500 non-JSON, timeout reconciliation
  - Empty config, stale/disconnected/active-experiment gating with viewable config, reconnect recovery
  - Dashboard / guided calibration dialog end-to-end on desktop (1440x900) and mobile bottom sheet (390x844)
  - Captures 10 clean top-scrolled full-window screenshots into --out

Zero live instrument requests; asserts ZERO calls to /api/check_command or /api/insert_data.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets, static_response
    from .verify_ptkit_v05 import ORIGIN
else:
    from ptkit_fixtures import load_assets, static_response
    from verify_ptkit_v05 import ORIGIN

ALL_VIEWPORTS = [
    (320, 568),
    (390, 844),
    (430, 932),
    (844, 390),
    (768, 1024),
    (1024, 768),
    (1280, 720),
    (1440, 900),
    (1920, 1080),
]
DARK_VIEWPORTS = {(390, 844), (1440, 900)}
PROHIBITED_PATHS = {'/api/check_command', '/api/insert_data'}

STORED_CONFIG_DEFAULT = {
    'max_hardware_lux': '55000',
    'lux_attenuation_factor': '4.125',
    'cal_bare_lux': '26400',
    'cal_taped_lux': '6400',
    'cal_timestamp': '1767603600',
}

TIMER_INIT_SCRIPT = """() => {
  window.__p4Timers = { active: new Map(), created: [], cleared: [] };
  const origSet = window.setInterval.bind(window);
  const origClear = window.clearInterval.bind(window);
  window.setInterval = (fn, ms, ...args) => {
    const id = origSet(fn, ms, ...args);
    window.__p4Timers.active.set(id, ms);
    window.__p4Timers.created.push({ id, ms, name: fn && fn.name ? fn.name : '' });
    return id;
  };
  window.clearInterval = (id) => {
    window.__p4Timers.active.delete(id);
    window.__p4Timers.cleared.push(id);
    return origClear(id);
  };
  window.__p4ActiveCount = (ms) => {
    let n = 0;
    for (const v of window.__p4Timers.active.values()) {
      if (ms === undefined || v === ms) n++;
    }
    return n;
  };
}"""


def make_status_payload(*, connected=True, age_seconds=0.4, lux=1200, active_experiment=None, state_code=0):
    sample = {
        'total_time': 12,
        'phase_time': 12,
        'cycle_num': 1 if active_experiment else 0,
        'state_code': 2 if active_experiment else state_code,
        'state_label': 'HEATING' if active_experiment else 'IDLE',
        'ir_temp': 25.4,
        'tc_temp': 24.8,
        'current_lux': lux,
    }
    return {
        'active_experiment': active_experiment,
        'recent_data': [sample],
        'device': {
            'connected': connected,
            'last_seen_at': 1767603600,
            'age_seconds': age_seconds,
        },
    }


class Phase4Fixtures:
    """Deterministic deny-by-default offline fixture transport."""

    def __init__(self, assets, *, config=None, status_payload=None):
        self.assets = assets
        self.calls = []
        self.blocked = []
        self.config = dict(STORED_CONFIG_DEFAULT) if config is None else dict(config)
        self.status_payload = status_payload if status_payload is not None else make_status_payload()
        self.cal_post_handler = None
        self.cal_status_handler = None
        self.status_handler = None
        self.allow_aborted_fulfill = False

    def post_calls(self):
        return [c for c in self.calls if c[0] == 'POST']

    def assert_clean_network(self, label):
        assert not self.blocked, f'{label}: blocked requests: {self.blocked}'
        for method, path, _ in self.calls:
            base = urlsplit(path).path
            assert base not in PROHIBITED_PATHS, f'{label}: prohibited path called: {method} {path}'

    async def route(self, route):
        req = route.request
        method = req.method.upper()
        url = req.url

        if method == 'GET' and url in self.assets:
            self.calls.append([method, url, 200])
            await route.fulfill(**self.assets[url])
            return

        if not url.startswith(ORIGIN + '/'):
            self.blocked.append([method, url])
            await route.abort()
            return

        rel = url[len(ORIGIN):]
        parsed = urlsplit(rel)
        path = parsed.path

        if path in PROHIBITED_PATHS:
            self.blocked.append([method, rel])
            await route.abort()
            return

        if method == 'GET':
            local = static_response(path)
            if local is not None:
                self.calls.append([method, rel, 200])
                await route.fulfill(**local)
                return

            if path == '/api/archive/count':
                self.calls.append([method, rel, 200])
                await route.fulfill(json={'count': 2})
                return

            if path == '/api/experiments':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=[])
                return

            if path == '/api/get_config':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=self.config)
                return

            if path == '/api/current_status':
                reply = self.status_handler(rel) if self.status_handler else {'json': self.status_payload}
                if asyncio.iscoroutine(reply):
                    reply = await reply
                self.calls.append([method, rel, reply.get('status', 200)])
                await route.fulfill(**reply)
                return

            if path == '/api/calibration_status':
                if self.cal_status_handler:
                    reply = self.cal_status_handler(rel)
                    if asyncio.iscoroutine(reply):
                        reply = await reply
                else:
                    reply = {'json': {'state': {'phase': 'idle', 'bare_lux': None, 'taped_lux': None, 'factor': None}, 'config': self.config}}
                self.calls.append([method, rel, reply.get('status', 200)])
                await route.fulfill(**reply)
                return

        if method == 'POST' and path == '/api/calibrate_tape':
            phase = parse_qs(parsed.query).get('phase', [''])[0]
            if self.cal_post_handler:
                reply = self.cal_post_handler(phase, rel)
                if asyncio.iscoroutine(reply):
                    reply = await reply
            else:
                reply = {'json': {'status': 'calibrating', 'phase': phase}}
            self.calls.append([method, rel, reply.get('status', 200)])
            try:
                await route.fulfill(**reply)
            except Exception:
                if not self.allow_aborted_fulfill:
                    raise
            return

        self.blocked.append([method, rel])
        await route.abort()


async def open_page(browser, trace, width, height, *, theme='light', init_script=None):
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
    page.set_default_timeout(7000)
    if init_script:
        await page.add_init_script(f'({init_script})();')
    page_errors = []
    console_errors = []
    page.on('pageerror', lambda err: page_errors.append(str(err)))
    page.on('console', lambda msg: console_errors.append(msg.text) if msg.type == 'error' else None)
    return ctx, page, page_errors, console_errors


async def settle_frames(page):
    await page.evaluate('document.fonts.ready')
    await page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))')


async def save_shot(page, out, filename):
    await page.evaluate('window.scrollTo(0, 0)')
    await settle_frames(page)
    data = await page.screenshot(path=out / filename, animations='disabled')
    return {'file': filename, 'sha256': hashlib.sha256(data).hexdigest()}


async def inspect_layout(page):
    return await page.evaluate("""() => {
      const box = sel => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
      };
      const controls = [...document.querySelectorAll('a[href], button')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility === 'visible';
      }).map(e => {
        const r = e.getBoundingClientRect();
        return { id: e.id || e.getAttribute('href') || e.textContent.trim().slice(0, 24), w: r.width, h: r.height };
      });
      const inputs = [...document.querySelectorAll('input, select, textarea')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility === 'visible';
      }).map(e => ({ id: e.id || e.name, fontSize: parseFloat(getComputedStyle(e).fontSize) }));
      const svg = document.querySelector('#opticalBenchSvg');
      const svgRect = svg ? svg.getBoundingClientRect() : null;
      const svgStroke = svg ? getComputedStyle(svg.querySelector('.sch-housing')).stroke : '';
      const svgTextFill = svg ? getComputedStyle(svg.querySelector('.sch-title')).fill : '';
      const track = box('.cal-progress-track');
      const fill = box('#calProgressFill');
      return {
        width: innerWidth,
        height: innerHeight,
        overX: document.documentElement.scrollWidth - innerWidth,
        theme: document.documentElement.dataset.theme,
        bench: box('#calBench'),
        ref: box('#calReferencePanel'),
        thumb: box('#calActiveThumb'),
        step1: box('#calStepItem1'),
        step2: box('#calStepItem2'),
        step3: box('#calStepItem3'),
        step4: box('#calStepItem4'),
        progressTrack: track,
        progressFill: fill,
        svg: svgRect ? { width: svgRect.width, height: svgRect.height, stroke: svgStroke, textFill: svgTextFill } : null,
        controls,
        inputs,
      };
    }""")


# ---------------------------------------------------------------------------
# 1. Full v07 viewport matrix on /static/calibration.html (9 Light + 2 Dark)
# ---------------------------------------------------------------------------
async def verify_viewport_matrix(browser, assets, out, shots):
    results = []
    matrix = [(w, h, 'light') for w, h in ALL_VIEWPORTS] + [
        (w, h, 'dark') for w, h in ALL_VIEWPORTS if (w, h) in DARK_VIEWPORTS
    ]
    capture_map = {
        (1440, 900, 'light'): '1440x900-calib-light.png',
        (390, 844, 'light'): '390x844-calib-light.png',
        (390, 844, 'dark'): '390x844-calib-dark.png',
        (844, 390, 'light'): '844x390-calib-light.png',
        (320, 568, 'light'): '320x568-calib-light.png',
    }

    for w, h, theme in matrix:
        label = f'{w}x{h}-calib-{theme}'
        trace = Phase4Fixtures(assets)
        ctx, page, page_errors, console_errors = await open_page(browser, trace, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/static/calibration.html')
            await expect(page.locator('html')).to_have_attribute('data-theme', theme)
            await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
            await expect(page.locator('#btnBare')).to_be_enabled()
            await expect(page.locator('#refFactor')).to_have_text('4.125×')
            await expect(page.locator('#refMaxLux')).to_have_text('55000 lx')
            await expect(page.locator('#opticalBenchSvg')).to_be_visible()
            await settle_frames(page)

            m = await inspect_layout(page)
            assert m['overX'] == 0, f'{label}: horizontal overflow {m["overX"]}'
            assert not page_errors and not console_errors, f'{label}: errors {page_errors} {console_errors}'
            trace.assert_clean_network(label)
            assert len(trace.post_calls()) == 0, f'{label}: passive load must send 0 POSTs'

            # Touch targets >= 44px on mobile (<= 900px) & inputs >= 16px
            if w <= 900:
                for c in m['controls']:
                    assert c['h'] >= 44 - 0.5, f'{label}: mobile control too short: {c}'
                for inp in m['inputs']:
                    assert inp['fontSize'] >= 16 - 0.1, f'{label}: mobile input font < 16px: {inp}'

            # SVG rendered cleanly
            assert m['svg'] and m['svg']['width'] > 200 and m['svg']['height'] > 50, f'{label}: bad SVG box {m["svg"]}'
            assert m['svg']['stroke'] and m['svg']['stroke'] != 'none', f'{label}: invisible SVG stroke'
            assert m['svg']['textFill'] and m['svg']['textFill'] != 'none', f'{label}: invisible SVG text'

            # Responsive split vs stacked assertions
            if w == 1440 and h == 900:
                bw = m['bench']['width']
                rw = m['ref']['width']
                gap = m['ref']['x'] - (m['bench']['x'] + bw)
                assert 940 <= bw <= 980, f'{label}: bench width {bw} outside 940..980'
                assert 404 <= rw <= 444, f'{label}: ref panel width {rw} outside 404..444'
                assert 12 <= gap <= 20, f'{label}: split gap {gap} outside 12..20'
                assert abs(m['thumb']['x'] - m['step1']['x']) <= 6, f'{label}: thumb misaligned on step 1'
                fill_ratio = m['progressFill']['width'] / m['progressTrack']['width']
                assert 0.22 <= fill_ratio <= 0.28, f'{label}: step 1 progress fill ratio {fill_ratio}'

                # Verify live theme toggle repaints optical-tape SVG cleanly
                before_fill = m['svg']['textFill']
                await page.locator('#themeToggle').click()
                await expect(page.locator('html')).to_have_attribute('data-theme', 'dark' if theme == 'light' else 'light')
                await settle_frames(page)
                toggled = await inspect_layout(page)
                assert toggled['svg']['textFill'] != before_fill, f'{label}: SVG text token did not update across theme toggle'
                assert toggled['overX'] == 0, f'{label}: overflow after theme toggle'
                await page.locator('#themeToggle').click()
                await expect(page.locator('html')).to_have_attribute('data-theme', theme)
                await settle_frames(page)
            elif w >= 800:
                assert m['ref']['x'] > m['bench']['x'] + m['bench']['width'] - 1, f'{label}: expected side-by-side split'
            else:
                assert m['ref']['y'] >= m['bench']['y'] + m['bench']['height'] - 2, f'{label}: expected stacked mobile layout'

            if (w, h, theme) in capture_map:
                shots.append(await save_shot(page, out, capture_map[(w, h, theme)]))

            results.append({'case': label, 'overX': m['overX'], 'benchW': round(m['bench']['width'], 1), 'refW': round(m['ref']['width'], 1)})
            print('PASS', label, f"bench={m['bench']['width']:.1f} ref={m['ref']['width']:.1f}", flush=True)
        finally:
            await ctx.close()
    return results


# ---------------------------------------------------------------------------
# 2. Full simulated 4-step success on /static/calibration.html
# ---------------------------------------------------------------------------
async def verify_full_4step_calibration(browser, assets, out, shots):
    label = 'calib-4step-success'
    trace = Phase4Fixtures(assets, config={
        'max_hardware_lux': '42000',
        'lux_attenuation_factor': '3.200',
        'cal_bare_lux': '21000',
        'cal_taped_lux': '6562',
        'cal_timestamp': '1767500000',
    })
    phase_poll_counts = {'bare': 0, 'tape': 0, 'full': 0}
    active_phase = {'name': None}

    def on_post(phase, _rel):
        active_phase['name'] = phase
        phase_poll_counts[phase] = 0
        return {'json': {'status': 'calibrating', 'phase': phase}}

    def on_cal_status(_rel):
        p = active_phase['name']
        if p == 'bare':
            phase_poll_counts['bare'] += 1
            if phase_poll_counts['bare'] == 1:
                return {'json': {'state': {'phase': 'bare_running', 'bare_lux': None}, 'config': trace.config}}
            return {'json': {'state': {'phase': 'bare_done', 'bare_lux': 24800}, 'config': trace.config}}
        if p == 'tape':
            phase_poll_counts['tape'] += 1
            if phase_poll_counts['tape'] == 1:
                return {'json': {'state': {'phase': 'tape_running', 'taped_lux': None, 'factor': None}, 'config': trace.config}}
            return {'json': {'state': {'phase': 'tape_done', 'taped_lux': 6200, 'factor': 4.0}, 'config': trace.config}}
        if p == 'full':
            phase_poll_counts['full'] += 1
            if phase_poll_counts['full'] == 1:
                return {'json': {'state': {'phase': 'full_running'}, 'config': trace.config}}
            new_conf = {
                'cal_bare_lux': '24800',
                'cal_taped_lux': '6200',
                'lux_attenuation_factor': '4.000',
                'max_hardware_lux': '74400',
                'cal_timestamp': '1767690000',
            }
            trace.config = new_conf
            return {'json': {'state': {'phase': 'done', 'bare_lux': 24800, 'taped_lux': 6200, 'factor': 4.0}, 'config': new_conf}}
        return {'json': {'state': {'phase': 'idle'}, 'config': trace.config}}

    trace.cal_post_handler = on_post
    trace.cal_status_handler = on_cal_status

    ctx, page, page_errors, console_errors = await open_page(browser, trace, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await expect(page.locator('#phase1')).to_contain_text('50% PWM')
        body_text = await page.locator('body').inner_text()
        assert '25%' not in body_text, 'v04 25% PWM label must never appear'

        m1 = await inspect_layout(page)
        thumb_x1 = m1['thumb']['x']
        fill_w1 = m1['progressFill']['width']

        # Step 1 -> Step 2 (Bare)
        await page.locator('#btnBare').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '2')
        await expect(page.locator('#phase2')).to_contain_text('50% PWM')
        await expect(page.locator('#step2BareRef')).to_have_text('24800 lx')
        await expect(page.locator('#schematicTapeLayer')).to_have_attribute('data-present', 'true')
        await expect(page.locator('#schematicPwmBadge')).to_have_text('50% PWM')
        await expect(page.locator('#btnTape')).to_be_enabled()
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await settle_frames(page)

        m2 = await inspect_layout(page)
        assert m2['thumb']['x'] > thumb_x1 + 50, f'CalActiveThumb did not glide Step 1->2: {thumb_x1} -> {m2["thumb"]["x"]}'
        assert m2['progressFill']['width'] > fill_w1 * 1.5, 'progress fill did not advance Step 1->2'

        # Capture Step 2 Taped in Dark theme for visual audit
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        shots.append(await save_shot(page, out, '1440x900-calib-dark.png'))
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'light')

        # Step 2 -> Step 3 (Taped)
        await page.locator('#btnTape').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '3')
        await expect(page.locator('#previewFactor')).to_have_text('4.000')
        await expect(page.locator('#schematicPwmBadge')).to_have_text('100% PWM')
        await expect(page.locator('#btnFull')).to_be_enabled()
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await settle_frames(page)

        m3 = await inspect_layout(page)
        assert m3['thumb']['x'] > m2['thumb']['x'] + 50, 'CalActiveThumb did not glide Step 2->3'
        assert m3['progressFill']['width'] > m2['progressFill']['width'] * 1.3, 'progress fill did not advance Step 2->3'

        # Step 3 -> Step 4 (Full Power -> Saved server config)
        await page.locator('#btnFull').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '4')
        await expect(page.locator('#phaseResults')).to_be_visible()
        await expect(page.locator('#resBare')).to_have_text('24800 lx')
        await expect(page.locator('#resTaped')).to_have_text('6200 lx')
        await expect(page.locator('#resFactor')).to_have_text('4.000×')
        await expect(page.locator('#resMax')).to_have_text('74400 lx')
        await expect(page.locator('#resTimestamp')).not_to_have_text('Not calibrated')
        await expect(page.locator('#refMaxLux')).to_have_text('74400 lx')
        await expect(page.locator('#refFactor')).to_have_text('4.000×')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await settle_frames(page)

        m4 = await inspect_layout(page)
        assert m4['thumb']['x'] > m3['thumb']['x'] + 50, 'CalActiveThumb did not glide Step 3->4'
        assert m4['progressFill']['width'] > m3['progressFill']['width'] * 1.2, 'progress fill did not advance Step 3->4'

        shots.append(await save_shot(page, out, '1440x900-calib-saved-light.png'))

        assert not page_errors and not console_errors, f'{label}: errors {page_errors} {console_errors}'
        trace.assert_clean_network(label)
        post_paths = [c[1] for c in trace.post_calls()]
        assert post_paths == [
            '/api/calibrate_tape?phase=bare',
            '/api/calibrate_tape?phase=tape',
            '/api/calibrate_tape?phase=full',
        ], f'{label}: unexpected POST sequence {post_paths}'
        print('PASS', label, f'posts={len(post_paths)}', flush=True)
        return {'case': label, 'posts': post_paths}
    finally:
        await ctx.close()


# ---------------------------------------------------------------------------
# 3. Stale prior-session, missing-vs-zero lux, 409, 500 non-JSON, timeout reconciliation
# ---------------------------------------------------------------------------
async def verify_stale_missing_and_errors(browser, assets):
    label = 'calib-stale-missing-errors'
    trace = Phase4Fixtures(assets, status_payload=make_status_payload(lux=None))
    cal_queue = [
        {'json': {'state': {'phase': 'bare_done', 'bare_lux': 19999}, 'config': trace.config}},  # stale before running
        {'json': {'state': {'phase': 'bare_running', 'bare_lux': None}, 'config': trace.config}},
        {'json': {'state': {'phase': 'bare_done', 'bare_lux': None}, 'config': trace.config}},  # missing lux -> rejected
        {'json': {'state': {'phase': 'bare_done', 'bare_lux': 24100}, 'config': trace.config}},  # valid -> advances
    ]

    def next_cal_status(_rel):
        if cal_queue:
            return cal_queue.pop(0)
        return {'json': {'state': {'phase': 'idle'}, 'config': trace.config}}

    trace.cal_status_handler = next_cal_status

    ctx, page, page_errors, console_errors = await open_page(browser, trace, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        # Missing lux MUST render '-- lx', NEVER '0 lx'
        await expect(page.locator('#luxVal')).to_have_text('-- lx')

        # Genuine numeric 0 MUST render '0 lx'
        trace.status_payload = make_status_payload(lux=0)
        await page.evaluate('refreshLux(false)')
        await expect(page.locator('#luxVal')).to_have_text('0 lx')

        # Start bare -> wait until POST accepted and initial stale bare_done consumed
        await page.locator('#btnBare').click()
        await expect(page.locator('#calPhaseBadge')).to_have_attribute('data-state', 'measuring')
        await page.wait_for_function('() => calStatusAppliedSeq >= 1')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        # Poll 2 (bare_running) -> Poll 3 (bare_done with null lux) -> Poll 4 (valid 24100)
        await page.evaluate('pollCalStatus()')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        await page.evaluate('pollCalStatus()')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        await page.evaluate('pollCalStatus()')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '2')
        await expect(page.locator('#step2BareRef')).to_have_text('24100 lx')
        assert len(trace.post_calls()) == 1, 'bare step must send strictly 1 POST'

        # Reset back to Step 1 and test 409 conflict, 500 non-JSON HTML, and timeout reconciliation
        await page.locator('#btnResetStep2').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        await expect(page.locator('#btnBare')).to_be_enabled()

        # 409 conflict
        trace.cal_post_handler = lambda p, _r: {'status': 409, 'json': {'detail': 'ESP32 busy (fixture)'}}
        await page.locator('#btnBare').click()
        await expect(page.locator('#calGateNotice')).to_be_visible()
        await expect(page.locator('#calGateNoticeText')).to_contain_text('409')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        await expect(page.locator('#btnBare')).to_be_enabled()
        assert len(trace.post_calls()) == 2

        # 500 non-JSON HTML body -> zero uncaught pageerror
        trace.cal_post_handler = lambda p, _r: {
            'status': 500,
            'content_type': 'text/html',
            'body': '<html><body><h1>500 Internal Server Error</h1></body></html>',
        }
        await page.locator('#btnBare').click()
        await expect(page.locator('#calGateNoticeText')).to_contain_text('500')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '1')
        await expect(page.locator('#btnBare')).to_be_enabled()
        assert not page_errors, f'{label}: 500 non-JSON triggered uncaught pageerror: {page_errors}'
        assert len(trace.post_calls()) == 3

        # Timeout triggers read-only reconciliation with ZERO automatic POST resubmission
        await page.evaluate('CAL_REQUEST_TIMEOUT_MS = 200;')
        cal_status_before = sum(1 for c in trace.calls if c[1] == '/api/calibration_status')

        async def slow_post(_phase, _rel):
            await asyncio.sleep(0.8)
            return {'json': {'status': 'calibrating', 'phase': 'bare'}}

        trace.allow_aborted_fulfill = True
        trace.cal_post_handler = slow_post
        trace.cal_status_handler = lambda _r: {'json': {'state': {'phase': 'idle'}, 'config': trace.config}}
        await page.locator('#btnBare').click()
        await expect(page.locator('#calGateNoticeText')).to_contain_text('No automatic retry')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await asyncio.sleep(0.9)
        trace.allow_aborted_fulfill = False
        assert len(trace.post_calls()) == 4, f'{label}: timeout must NOT auto-resubmit POST (got {len(trace.post_calls())})'
        cal_status_after = sum(1 for c in trace.calls if c[1] == '/api/calibration_status')
        assert cal_status_after >= cal_status_before + 1, f'{label}: timeout must call read-only GET /api/calibration_status'

        # Only expected 409/500 resource console logs allowed; zero page errors
        assert not page_errors, f'{label}: page errors {page_errors}'
        for msg in console_errors:
            assert ('409' in msg or '500' in msg) and 'Failed to load resource' in msg, f'{label}: unexpected console error: {msg}'
        trace.assert_clean_network(label)
        print('PASS', label, f'posts={len(trace.post_calls())}', flush=True)
        return {'case': label, 'posts': len(trace.post_calls())}
    finally:
        await ctx.close()


# ---------------------------------------------------------------------------
# 4. Empty config + disconnected/stale/active-run gating + reconnect recovery
# ---------------------------------------------------------------------------
async def verify_gating_empty_and_reconnect(browser, assets, out, shots):
    label = 'calib-gating-empty-reconnect'
    # Part A: Disconnected direct navigation keeps stored config viewable; active run locks; reconnect unlocks
    trace = Phase4Fixtures(
        assets,
        status_payload=make_status_payload(connected=False, age_seconds=12.0, lux=1200),
    )
    ctx, page, page_errors, console_errors = await open_page(browser, trace, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 disconnected')
        await expect(page.locator('#btnBare')).to_be_disabled()
        await expect(page.locator('#calGateNotice')).to_be_visible()
        await expect(page.locator('#refOfflineNote')).to_be_visible()
        await expect(page.locator('#refFactor')).to_have_text('4.125×')
        await expect(page.locator('#refMaxLux')).to_have_text('55000 lx')
        await expect(page.locator('#lastCalibrated')).to_contain_text('Last calibrated:')
        shots.append(await save_shot(page, out, '1440x900-calib-blocked-light.png'))

        # Active experiment with fresh device still blocks measurement start
        trace.status_payload = make_status_payload(
            connected=True, age_seconds=0.3, lux=1400,
            active_experiment={'id': 77, 'status': 'WAITING', 'mode': 'NORMAL_CYCLIC'},
        )
        await page.evaluate('refreshLux(false)')
        await expect(page.locator('#btnBare')).to_be_disabled()
        await expect(page.locator('#calGateNoticeText')).to_contain_text('experiment is currently active')

        # Reconnect fresh + idle -> unlocks cleanly
        trace.status_payload = make_status_payload(connected=True, age_seconds=0.5, lux=1500, active_experiment=None)
        await page.evaluate('refreshLux(false)')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await expect(page.locator('#calGateNotice')).to_be_hidden()

        assert not page_errors and not console_errors, f'{label}A: errors {page_errors} {console_errors}'
        trace.assert_clean_network(label + 'A')
        assert len(trace.post_calls()) == 0
    finally:
        await ctx.close()

    # Part B: Empty GET /api/get_config shows clean uncalibrated state
    trace_empty = Phase4Fixtures(assets, config={})
    ctx, page, page_errors, console_errors = await open_page(browser, trace_empty, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#lastCalibrated')).to_have_text('Not yet calibrated.')
        await expect(page.locator('#refCalStatus')).to_have_text('Uncalibrated')
        await expect(page.locator('#refFactor')).to_have_text('—')
        await expect(page.locator('#refMaxLux')).to_have_text('—')
        await expect(page.locator('#refEmptyNote')).to_be_visible()
        assert not page_errors and not console_errors, f'{label}B: errors {page_errors} {console_errors}'
        trace_empty.assert_clean_network(label + 'B')
        assert len(trace_empty.post_calls()) == 0
    finally:
        await ctx.close()

    print('PASS', label, flush=True)
    return {'case': label}


# ---------------------------------------------------------------------------
# 5. Dashboard guided calibration dialog (/) end-to-end (1440x900 + 390x844)
# ---------------------------------------------------------------------------
async def verify_dashboard_wizard(browser, assets, out, shots):
    label = 'dashboard-wizard-e2e'
    trace = Phase4Fixtures(assets, config={
        'max_hardware_lux': '48000',
        'lux_attenuation_factor': '3.500',
        'cal_timestamp': '1767500000',
    })

    # Desktop 1440x900 Light: full live-gating + error + close/reopen timer hygiene + 4-step success
    ctx, page, page_errors, console_errors = await open_page(
        browser, trace, 1440, 900, theme='light', init_script=TIMER_INIT_SCRIPT,
    )
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await page.locator('#calUtilityLink').click()
        await expect(page.locator('#calWizardModal')).to_be_visible()
        await settle_frames(page)

        # Desktop centered dialog geometry check
        dlg = await page.evaluate("""() => {
          const m = document.querySelector('#calWizardModal .modal').getBoundingClientRect();
          return { x: m.x, y: m.y, w: m.width, h: m.height, overX: document.documentElement.scrollWidth - innerWidth };
        }""")
        assert dlg['overX'] == 0, f'{label}: desktop wizard overflow {dlg["overX"]}'
        assert dlg['x'] > 200 and dlg['y'] > 40 and dlg['w'] <= 520, f'{label}: desktop wizard not centered dialog: {dlg}'
        shots.append(await save_shot(page, out, '1440x900-wizard-light.png'))

        # Advance to Zero Point step
        await page.locator('#calWizNext').click()
        await expect(page.locator('#calStep-zero')).to_be_visible()
        await expect(page.locator('#calMeasureZero')).to_be_enabled()

        # Live stale -> disconnected -> fresh while wizard is ALREADY OPEN
        trace.status_payload = make_status_payload(connected=True, age_seconds=4.5, lux=1200)
        await page.evaluate('updateStatus(true)')
        await expect(page.locator('#calMeasureZero')).to_be_disabled()
        await expect(page.locator('#calWizGateNotice')).to_be_visible()
        await expect(page.locator('#calWizLux')).to_have_text('-- lx')

        trace.status_payload = make_status_payload(connected=False, age_seconds=12.0, lux=1200)
        await page.evaluate('updateStatus(true)')
        await expect(page.locator('#calMeasureZero')).to_be_disabled()
        await expect(page.locator('#calWizGateNotice')).to_contain_text('disconnected')

        trace.status_payload = make_status_payload(connected=True, age_seconds=0.4, lux=1600)
        await page.evaluate('updateStatus(true)')
        await expect(page.locator('#calMeasureZero')).to_be_enabled()
        await expect(page.locator('#calWizGateNotice')).to_be_hidden()
        await expect(page.locator('#calWizLux')).to_have_text('1600 lx')

        # 409 conflict rejection
        trace.cal_post_handler = lambda p, _r: {'status': 409, 'json': {'detail': 'Device busy'}}
        await page.locator('#calMeasureZero').click()
        await expect(page.locator('#calWizGateNotice')).to_contain_text('409')
        await expect(page.locator('#calMeasureZero')).to_be_enabled()
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 0

        # 500 non-JSON HTML rejection
        trace.cal_post_handler = lambda p, _r: {'status': 500, 'content_type': 'text/html', 'body': '<html>500 Error</html>'}
        await page.locator('#calMeasureZero').click()
        await expect(page.locator('#calWizGateNotice')).to_contain_text('500')
        await expect(page.locator('#calMeasureZero')).to_be_enabled()
        assert not page_errors, f'{label}: 500 HTML caused pageerror: {page_errors}'

        # Close-while-pending + delayed late response + reopen zero duplicate timers + honest wording
        release_late = asyncio.Event()

        async def pending_cal_status(_rel):
            await release_late.wait()
            return {'json': {'state': {'phase': 'bare_done', 'bare_lux': 99999}, 'config': trace.config}}

        trace.cal_post_handler = lambda p, _r: {'json': {'status': 'calibrating', 'phase': p}}
        trace.cal_status_handler = pending_cal_status
        await page.locator('#calMeasureZero').click()
        await expect(page.locator('#calWizPendingNote')).to_be_visible()
        await expect(page.locator('#calWizPendingNote')).to_contain_text('does not cancel hardware activity')
        await expect(page.locator('#calWizStatusZero')).to_contain_text('Measuring')
        await page.wait_for_function('() => window.__p4ActiveCount(1500) === 1')

        await page.locator('#calWizCancel').click()
        await expect(page.locator('#calWizardModal')).to_be_hidden()
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 0, 'closing dialog must stop 1500ms poll timer'
        await expect(page.locator('#sysLog')).to_contain_text('does not cancel hardware activity')

        # Release late response from closed session -> reopen must ignore it and show honest notice
        release_late.set()
        await asyncio.sleep(0.1)
        await page.locator('#calUtilityLink').click()
        await expect(page.locator('#calWizardModal')).to_be_visible()
        await expect(page.locator('#calWizCloseNotice')).to_be_visible()
        await expect(page.locator('#calWizCloseNotice')).to_contain_text('does not cancel hardware activity')
        assert await page.evaluate('calWizardState.bareLux === null'), 'late response from closed session leaked'
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 0

        # Full 4-step walkthrough: Preparation -> Zero Point -> Reference -> Confirmation
        posts_before_walk = len(trace.post_calls())
        wiz_phase = {'name': None, 'polls': 0}

        def walk_post(phase, _rel):
            wiz_phase['name'] = phase
            wiz_phase['polls'] = 0
            return {'json': {'status': 'calibrating', 'phase': phase}}

        def walk_status(_rel):
            p = wiz_phase['name']
            wiz_phase['polls'] += 1
            if p == 'bare':
                if wiz_phase['polls'] == 1:
                    return {'json': {'state': {'phase': 'bare_running', 'bare_lux': None}, 'config': trace.config}}
                return {'json': {'state': {'phase': 'bare_done', 'bare_lux': 25000}, 'config': trace.config}}
            if p == 'tape':
                if wiz_phase['polls'] == 1:
                    return {'json': {'state': {'phase': 'tape_running', 'taped_lux': None, 'factor': None}, 'config': trace.config}}
                return {'json': {'state': {'phase': 'tape_done', 'taped_lux': 5000, 'factor': 5.0}, 'config': trace.config}}
            if p == 'full':
                if wiz_phase['polls'] == 1:
                    return {'json': {'state': {'phase': 'full_running'}, 'config': trace.config}}
                new_conf = {'max_hardware_lux': '70000', 'lux_attenuation_factor': '5.00', 'cal_timestamp': '1767695000'}
                trace.config = new_conf
                return {'json': {'state': {'phase': 'done', 'bare_lux': 25000, 'taped_lux': 5000, 'factor': 5.0}, 'config': new_conf}}
            return {'json': {'state': {'phase': 'idle'}, 'config': trace.config}}

        trace.cal_post_handler = walk_post
        trace.cal_status_handler = walk_status

        await page.locator('#calWizNext').click()  # Prepare -> Zero
        await page.locator('#calMeasureZero').click()
        await expect(page.locator('#calWizStatusZero')).to_contain_text('Measuring')
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 1, 'duplicate poll timer detected after reopen'
        await expect(page.locator('#calWizStatusZero')).to_contain_text('25000 lx')
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 0
        await expect(page.locator('#calWizNext')).to_be_enabled()

        await page.locator('#calWizNext').click()  # Zero -> Reference
        await expect(page.locator('#calMeasureFull')).to_be_disabled()
        await page.locator('#calMeasureTape').click()
        await expect(page.locator('#calMeasureFull')).to_be_enabled()
        await page.locator('#calMeasureFull').click()
        await expect(page.locator('#calWizStatusRef')).to_contain_text('70000 lx')
        assert await page.evaluate('window.__p4ActiveCount(1500)') == 0
        await expect(page.locator('#calWizNext')).to_be_enabled()

        await page.locator('#calWizNext').click()  # Reference -> Confirmation
        await expect(page.locator('#calStep-confirm')).to_be_visible()
        await expect(page.locator('#calWizSummary')).to_contain_text('25000 lx')
        await expect(page.locator('#calWizSummary')).to_contain_text('5000 lx')
        await expect(page.locator('#calWizSummary')).to_contain_text('5.00 ×')
        await expect(page.locator('#calWizSummary')).to_contain_text('70000 lx')
        await expect(page.locator('#calWizSaved')).to_contain_text('Saved by the instrument on')
        await expect(page.locator('#calWizNext')).to_have_text('Finish')

        await page.locator('#calWizNext').click()
        await expect(page.locator('#calWizardModal')).to_be_hidden()

        walk_posts = [c[1] for c in trace.post_calls()[posts_before_walk:]]
        assert walk_posts == [
            '/api/calibrate_tape?phase=bare',
            '/api/calibrate_tape?phase=tape',
            '/api/calibrate_tape?phase=full',
        ], f'{label}: unexpected walk POSTs {walk_posts}'
        assert not page_errors, f'{label}: desktop page errors {page_errors}'
        for msg in console_errors:
            assert ('409' in msg or '500' in msg) and 'Failed to load resource' in msg, f'{label}: unexpected console error {msg}'
        trace.assert_clean_network(label + '-desktop')
    finally:
        await ctx.close()

    # Mobile 390x844 Dark: slide-up bottom sheet geometry + touch targets
    trace_m = Phase4Fixtures(assets)
    ctx, page, page_errors, console_errors = await open_page(browser, trace_m, 390, 844, theme='dark')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await page.locator('#utilitiesMenuBtn').click()
        await expect(page.locator('#calUtilityMenuLink')).to_be_visible()
        await page.locator('#calUtilityMenuLink').click()
        await expect(page.locator('#calWizardModal')).to_be_visible()
        await settle_frames(page)

        sheet = await page.evaluate("""() => {
          const m = document.querySelector('#calWizardModal .modal').getBoundingClientRect();
          const handle = document.querySelector('#calWizardModal .modal-handle').getBoundingClientRect();
          const btns = [...document.querySelectorAll('#calWizardModal button')].filter(b => b.getBoundingClientRect().height > 0)
            .map(b => ({ id: b.id, h: b.getBoundingClientRect().height }));
          return { x: m.x, y: m.y, w: m.width, h: m.height, bottom: m.bottom, handleW: handle.width, handleH: handle.height,
            overX: document.documentElement.scrollWidth - innerWidth, btns };
        }""")
        assert sheet['overX'] == 0, f'{label}-mobile: overflow {sheet["overX"]}'
        assert sheet['w'] >= 388, f'{label}-mobile: bottom sheet not full width: {sheet}'
        assert abs(sheet['bottom'] - 844) <= 2, f'{label}-mobile: bottom sheet not bottom-anchored: {sheet}'
        assert sheet['handleW'] >= 30 and sheet['handleH'] >= 4, f'{label}-mobile: missing sheet grabber handle: {sheet}'
        for b in sheet['btns']:
            assert b['h'] >= 44 - 0.5, f'{label}-mobile: button height < 44px: {b}'

        shots.append(await save_shot(page, out, '390x844-wizard-dark.png'))
        assert not page_errors and not console_errors, f'{label}-mobile: errors {page_errors} {console_errors}'
        trace_m.assert_clean_network(label + '-mobile')
        assert len(trace_m.post_calls()) == 0
    finally:
        await ctx.close()

    print('PASS', label, flush=True)
    return {'case': label}


async def run(out):
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()
    shots = []
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-dev-shm-usage', '--disable-background-networking',
                  '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            vp_results = await verify_viewport_matrix(browser, assets, out, shots)
            step_result = await verify_full_4step_calibration(browser, assets, out, shots)
            err_result = await verify_stale_missing_and_errors(browser, assets)
            gate_result = await verify_gating_empty_and_reconnect(browser, assets, out, shots)
            wiz_result = await verify_dashboard_wizard(browser, assets, out, shots)
        finally:
            await browser.close()

    expected_shots = {
        '1440x900-calib-light.png',
        '1440x900-calib-dark.png',
        '1440x900-calib-saved-light.png',
        '1440x900-calib-blocked-light.png',
        '1440x900-wizard-light.png',
        '390x844-calib-light.png',
        '390x844-calib-dark.png',
        '390x844-wizard-dark.png',
        '844x390-calib-light.png',
        '320x568-calib-light.png',
    }
    captured = {s['file'] for s in shots}
    assert captured == expected_shots, f'Screenshot mismatch: missing={expected_shots - captured}, extra={captured - expected_shots}'

    summary = {
        'passed_checks': len(vp_results) + 4,
        'viewports': vp_results,
        'scenarios': [step_result, err_result, gate_result, wiz_result],
        'screenshots': shots,
    }
    (out / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')
    print(f'ALL PHASE 4 BROWSER CHECKS PASS ({summary["passed_checks"]}/{summary["passed_checks"]}, {len(shots)} screenshots)', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(run(parser.parse_args().out))
