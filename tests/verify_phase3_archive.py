"""Offline Phase 3 browser verification for PT-Kit Data Archive (/history).

Exercises split-view & portrait layouts across 9 target viewports (Light on all 9
+ Dark on 390x844 and 1440x900), honest loading/empty/filtered-empty/error+retry
states, XSS safety, delayed out-of-order detail response protection, all core and
injected archive-advanced.js views with Light/Dark theme toggling, 2-vs-3-cycle
Welch boundaries, and actual CSV download verification (both raw server CSV and
client-generated analysis/comparison/report summaries) against deterministic local
fixtures only. Never contacts any live instrument.
"""
import argparse
import asyncio
import csv
import io
import json
import math
import re
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets, static_response
    from .verify_ptkit_v05 import ORIGIN, check_chart
    from .verify_running_view import settle
else:
    from ptkit_fixtures import load_assets, static_response
    from verify_ptkit_v05 import ORIGIN, check_chart
    from verify_running_view import settle

ALL_VIEWPORTS = [
    (320, 568), (390, 844), (430, 932), (844, 390),
    (768, 1024), (1024, 768), (1280, 720), (1440, 900), (1920, 1080),
]
DARK_VIEWPORTS = {(390, 844), (1440, 900)}
PROHIBITED_PATHS = {
    '/api/current_status',
    '/api/archive/count',
    '/api/check_command',
    '/api/insert_data',
}


# ---------------------------------------------------------------------------
# Pure-Python reference statistics (matching unchanged app/static/pt-stats.js)
# ---------------------------------------------------------------------------
def _betacf(x, a, b):
    max_iter = 200
    eps = 3e-12
    fpmin = 1e-30
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < fpmin:
        d = fpmin
    d = 1.0 / d
    h = d
    for m in range(1, max_iter + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < eps:
            break
    return h


def _betainc(x, a, b):
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    bt = math.exp(
        math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
        + a * math.log(x) + b * math.log(1.0 - x)
    )
    if x < (a + 1.0) / (a + b + 2.0):
        return bt * _betacf(x, a, b) / a
    return 1.0 - bt * _betacf(1.0 - x, b, a) / b


def student_t_cdf(t, df):
    if t == 0.0:
        return 0.5
    x = df / (df + t * t)
    tail = 0.5 * _betainc(x, df / 2.0, 0.5)
    return tail if t < 0 else 1.0 - tail


def student_t_inv(p, df):
    if p == 0.5:
        return 0.0
    sign = -1.0 if p < 0.5 else 1.0
    target = 1.0 - p if p < 0.5 else p
    lo, hi = 0.0, 1.0
    while student_t_cdf(hi, df) < target and hi < 1e7:
        hi *= 2.0
    for _ in range(80):
        mid = (lo + hi) / 2.0
        if student_t_cdf(mid, df) < target:
            lo = mid
        else:
            hi = mid
    return sign * (lo + hi) / 2.0


def _is_heating(row):
    s = str(row.get('state_label') or '').upper()
    return s == 'HEATING' or ('HEAT' in s and 'PRE' not in s)


def ref_slope_stats(rows, key_temp):
    cycles = {}
    for row in rows:
        cycles.setdefault(row['cycle_num'], []).append(row)
    slopes = []
    for c_rows in cycles.values():
        heating = [r for r in c_rows if _is_heating(r)]
        if len(heating) > 2:
            start_t = c_rows[0]['total_time']
            n = len(heating)
            xs = [r['total_time'] - start_t for r in heating]
            ys = [float(r[key_temp]) for r in heating]
            sx = sum(xs)
            sy = sum(ys)
            sxy = sum(x * y for x, y in zip(xs, ys))
            sxx = sum(x * x for x in xs)
            slopes.append((n * sxy - sx * sy) / (n * sxx - sx * sx))
    n = len(slopes)
    mean = sum(slopes) / n if n > 0 else 0.0
    var = sum((s - mean) ** 2 for s in slopes) / (n - 1) if n > 1 else 0.0
    sd = math.sqrt(var)
    ci95 = (sd / math.sqrt(n)) * student_t_inv(0.975, n - 1) if n >= 2 else None
    return {'n': n, 'mean': mean, 'sd': sd, 'slopes': slopes, 'ci95': ci95}


def ref_pooled_r2(rows, key_temp):
    cycles = {}
    for row in rows:
        cycles.setdefault(row['cycle_num'], []).append(row)
    pts = []
    for c_rows in cycles.values():
        start_t = c_rows[0]['total_time']
        for r in c_rows:
            if _is_heating(r):
                pts.append((r['total_time'] - start_t, float(r[key_temp])))
    n = len(pts)
    if n < 2:
        return 0.0
    sx = sum(x for x, _ in pts)
    sy = sum(y for _, y in pts)
    sxy = sum(x * y for x, y in pts)
    sxx = sum(x * x for x, _ in pts)
    syy = sum(y * y for _, y in pts)
    return ((n * sxy - sx * sy) ** 2) / ((n * sxx - sx * sx) * (n * syy - sy * sy))


def ref_welch(slopes_a, slopes_b):
    na, nb = len(slopes_a), len(slopes_b)
    if na < 2 or nb < 2:
        return None
    ma = sum(slopes_a) / na
    mb = sum(slopes_b) / nb
    va = sum((x - ma) ** 2 for x in slopes_a) / (na - 1)
    vb = sum((x - mb) ** 2 for x in slopes_b) / (nb - 1)
    sea, seb = va / na, vb / nb
    se = math.sqrt(sea + seb)
    if se == 0.0:
        return None
    t = (ma - mb) / se
    df = ((sea + seb) ** 2) / ((sea ** 2) / (na - 1) + (seb ** 2) / (nb - 1))
    p = 2.0 * student_t_cdf(-abs(t), df)
    return {'t': t, 'df': df, 'p': p}


# ---------------------------------------------------------------------------
# Deterministic multi-run synthetic fixtures (Runs 41, 42, 43, 44)
# ---------------------------------------------------------------------------
def build_run_rows(ir_slopes, tc_slopes, *, ir_base, tc_base, mode='NORMAL_CYCLIC',
                   lux_base=15000, n_heat=10, dt=1, hold_temp=None):
    rows = []
    t = 0
    for c_idx, (s_ir, s_tc) in enumerate(zip(ir_slopes, tc_slopes), start=1):
        for p_idx in range(2):
            rows.append({
                'total_time': t, 'phase_time': p_idx * dt, 'cycle_num': c_idx,
                'state_label': 'PRE_HEAT', 'ir_temp': round(ir_base, 4),
                'tc_temp': round(tc_base, 4), 'current_lux': 0, 'mode': mode,
                'control_temp': None, 'temp_setpoint': hold_temp,
                'temp_error': None, 'lamp_pwm': 0, 'hold_wall_elapsed_s': None,
                'hold_qualified_elapsed_s': None, 'qualified': None,
                'detected_plateau_temp': None,
            })
            t += dt
        heat_t0 = t
        for h_idx in range(n_heat):
            rel = t - heat_t0
            rows.append({
                'total_time': t, 'phase_time': rel, 'cycle_num': c_idx,
                'state_label': 'HEATING',
                'ir_temp': round(ir_base + s_ir * rel, 4),
                'tc_temp': round(tc_base + s_tc * rel, 4),
                'current_lux': lux_base + c_idx * 100 + h_idx * 10,
                'mode': mode, 'control_temp': None, 'temp_setpoint': hold_temp,
                'temp_error': None, 'lamp_pwm': 128, 'hold_wall_elapsed_s': None,
                'hold_qualified_elapsed_s': None, 'qualified': None,
                'detected_plateau_temp': None,
            })
            t += dt
        if hold_temp is not None:
            for k_idx in range(2):
                rows.append({
                    'total_time': t, 'phase_time': k_idx * dt, 'cycle_num': c_idx,
                    'state_label': 'ISO_HOLD',
                    'ir_temp': hold_temp, 'tc_temp': hold_temp,
                    'current_lux': int(lux_base * 0.6), 'mode': mode,
                    'control_temp': hold_temp, 'temp_setpoint': hold_temp,
                    'temp_error': 0.0, 'lamp_pwm': 90,
                    'hold_wall_elapsed_s': k_idx * dt,
                    'hold_qualified_elapsed_s': k_idx * dt, 'qualified': True,
                    'detected_plateau_temp': None,
                })
                t += dt
        for k_idx in range(2):
            rows.append({
                'total_time': t, 'phase_time': k_idx * dt, 'cycle_num': c_idx,
                'state_label': 'COOLING',
                'ir_temp': round(ir_base + 2.0, 4),
                'tc_temp': round(tc_base + 1.5, 4),
                'current_lux': 0, 'mode': mode, 'control_temp': None,
                'temp_setpoint': hold_temp, 'temp_error': None, 'lamp_pwm': 0,
                'hold_wall_elapsed_s': None, 'hold_qualified_elapsed_s': None,
                'qualified': None, 'detected_plateau_temp': None,
            })
            t += dt
        t += 4
    return rows


CORE_EXPERIMENTS = [
    {
        'id': 41, 'sample_name': 'AuNP-050mM', 'operator_name': 'Gerald',
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-08T09:00:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 15000,
    },
    {
        'id': 42, 'sample_name': 'Blank-Control', 'operator_name': 'Sinta',
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-07T10:30:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 15000,
    },
    {
        'id': 43, 'sample_name': 'Short-2Cycle', 'operator_name': 'Gerald',
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-06T11:15:00Z',
        'illumination_mode': 'MAX_OUTPUT', 'target_lux': None,
    },
    {
        'id': 44, 'sample_name': 'Quoted, "Sample"', 'operator_name': '<script>xss</script>',
        'mode': 'FIXED_TEMPERATURE', 'status': 'COMPLETED',
        'started_at': '2026-01-05T14:00:00Z',
        'illumination_mode': 'TEMPERATURE_CONTROLLED', 'target_lux': None,
        'target_temperature': 60.0,
    },
]

CORE_RUN_DATA = {
    41: build_run_rows([1.8, 2.0, 2.2], [1.1, 1.2, 1.3], ir_base=30.0, tc_base=29.0, lux_base=15000),
    42: build_run_rows([0.2, 0.3, 0.4], [0.15, 0.2, 0.25], ir_base=24.0, tc_base=23.5, lux_base=14800),
    43: build_run_rows([0.6, 0.8], [0.4, 0.5], ir_base=25.0, tc_base=24.0, lux_base=22000, n_heat=8),
    44: build_run_rows(
        [0.5, 0.6, 0.7], [0.3, 0.35, 0.4],
        ir_base=26.0, tc_base=25.0, mode='FIXED_TEMPERATURE', lux_base=12000, n_heat=8, hold_temp=60.0,
    ),
}

RAW_CSV_HEADERS = [
    'TotalTime', 'PhaseTime', 'Cycle', 'State', 'IR_Temp', 'TC_Temp', 'Lux',
    'Recorded At', 'Mode', 'ControlTemp', 'TempSetpoint', 'TempError', 'LampPWM',
    'HoldWallElapsedS', 'HoldQualifiedElapsedS', 'Qualified', 'DetectedPlateauTemp',
    'IlluminationMode', 'TargetLux',
]


def build_raw_server_csv(exp, rows):
    fields = (
        'total_time phase_time cycle_num state_label ir_temp tc_temp current_lux recorded_at '
        'mode control_temp temp_setpoint temp_error lamp_pwm hold_wall_elapsed_s '
        'hold_qualified_elapsed_s qualified detected_plateau_temp illumination_mode target_lux'
    ).split()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(RAW_CSV_HEADERS)
    for idx, row in enumerate(rows):
        record = {
            **exp, **row,
            'recorded_at': f'2026-01-05T09:{idx // 60:02d}:{idx % 60:02d}Z',
        }
        writer.writerow([record.get(k) for k in fields])
    return buf.getvalue()


class Phase3Fixtures:
    """Deny-by-default offline route controller for /history verification."""

    def __init__(self, assets, *, experiments=None, run_data=None, experiments_status=200):
        self.assets = assets
        self.experiments = list(CORE_EXPERIMENTS if experiments is None else experiments)
        self.run_data = dict(CORE_RUN_DATA if run_data is None else run_data)
        self.experiments_status = experiments_status
        self.calls = []
        self.blocked = []
        self.gates = {}        # path -> asyncio.Event to await before fulfilling
        self.gate_hits = {}    # path -> asyncio.Event set when request arrives

    def hold_path(self, path):
        release_evt = asyncio.Event()
        hit_evt = asyncio.Event()
        self.gates[path] = release_evt
        self.gate_hits[path] = hit_evt
        return hit_evt, release_evt

    def clear_gate(self, path):
        self.gates.pop(path, None)
        self.gate_hits.pop(path, None)

    def _reply(self, method, url):
        if method == 'GET' and url in self.assets:
            return self.assets[url]
        if not url.startswith(ORIGIN + '/'):
            return None
        path = url[len(ORIGIN):]
        if method != 'GET':
            return None
        if path in PROHIBITED_PATHS:
            return None
        local = static_response(path)
        if local is not None:
            return local
        if path == '/api/experiments':
            if self.experiments_status != 200:
                return {'status': self.experiments_status, 'json': {'detail': 'Simulated archive error'}}
            return {'status': 200, 'json': self.experiments}
        if path.startswith('/api/experiment/'):
            try:
                exp_id = int(path.rsplit('/', 1)[1])
            except ValueError:
                return None
            if exp_id in self.run_data:
                return {'status': 200, 'json': self.run_data[exp_id]}
        if path.startswith('/api/export/'):
            try:
                exp_id = int(path.rsplit('/', 1)[1])
            except ValueError:
                return None
            exp = next((e for e in self.experiments if e['id'] == exp_id), None)
            if exp and exp_id in self.run_data:
                fname = f"{exp['sample_name']}_{exp['operator_name']}.csv".replace(' ', '_')
                return {
                    'status': 200,
                    'body': build_raw_server_csv(exp, self.run_data[exp_id]),
                    'content_type': 'text/csv',
                    'headers': {'Content-Disposition': f'attachment; filename={fname}'},
                }
        return None

    async def route(self, route):
        req = route.request
        rep = self._reply(req.method, req.url)
        if rep is None:
            self.blocked.append([req.method, req.url])
            await route.abort()
            return
        path = req.url.removeprefix(ORIGIN)
        if path in self.gates:
            self.gate_hits[path].set()
            await self.gates[path].wait()
        self.calls.append([req.method, path, rep.get('status', 200)])
        await route.fulfill(**rep)


async def open_archive(browser, trace, width, height, theme='light', *, reduced_motion='reduce', expect_loaded=True):
    ctx = await browser.new_context(
        viewport={'width': width, 'height': height},
        color_scheme=theme,
        locale='en-US',
        timezone_id='UTC',
        reduced_motion=reduced_motion,
        offline=True,
        service_workers='block',
        is_mobile=width <= 900,
        has_touch=width <= 900,
        accept_downloads=True,
    )
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(7500)
    page_errors = []
    console_errors = []
    page.on('pageerror', lambda err: page_errors.append(str(err)))
    page.on('console', lambda msg: console_errors.append(msg.text) if msg.type == 'error' else None)
    await page.goto(ORIGIN + '/history')
    await expect(page.locator('html')).to_have_attribute('data-theme', theme)
    if expect_loaded:
        await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
        await expect(page.locator('#sampleList')).to_contain_text('AuNP-050mM')
    await settle(page)
    return ctx, page, page_errors, console_errors


def assert_clean_network(trace, tag, *, allow_error_status=None, console_errors=None, page_errors=None):
    assert not page_errors, (tag, 'page errors', page_errors)
    if console_errors is not None:
        if allow_error_status is None:
            assert not console_errors, (tag, 'console errors', console_errors)
        else:
            assert all(str(allow_error_status) in m and 'Failed to load resource' in m for m in console_errors), (
                tag, 'unexpected console errors', console_errors,
            )
    assert not trace.blocked, (tag, 'blocked requests', trace.blocked)
    for method, path, _ in trace.calls:
        assert method == 'GET', (tag, 'non-GET request', method, path)
        assert path not in PROHIBITED_PATHS, (tag, 'prohibited path called', path)


LAYOUT_PROBE = '''() => {
  const rect = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom,
      visible: !!(r.width && r.height && cs.display !== 'none' && cs.visibility !== 'hidden'),
    };
  };
  const root = document.documentElement;
  return {
    width: innerWidth,
    height: innerHeight,
    overX: root.scrollWidth - innerWidth,
    sidebar: rect('.archive-sidebar'),
    analysis: rect('.analysis-card'),
    sampleList: rect('#sampleList'),
    layoutView: document.querySelector('.archive-layout')?.getAttribute('data-mobile-view') || null,
    xssGlobal: typeof window.__xss !== 'undefined' ? window.__xss : null,
    injectedScripts: document.querySelectorAll('#sampleList script, #operatorSelect script').length,
    checkedCount: document.querySelectorAll('.chk:checked').length,
  };
}'''


async def capture_top_screenshot(page, dest):
    """Reset window scroll to top and settle frames before capturing a viewport screenshot."""
    await page.evaluate('window.scrollTo(0, 0)')
    await settle(page)
    await page.screenshot(path=dest, animations='disabled')


async def check_viewport(browser, assets, out, width, height, theme):
    tag = f'{width}x{height}-archive-{theme}'
    trace = Phase3Fixtures(assets)
    ctx, page, page_errors, console_errors = await open_archive(browser, trace, width, height, theme)
    try:
        # 1. No blanket /api/experiment/{id} pre-fetch & no auto-blank selection
        assert not any(p.startswith('/api/experiment/') for _, p, _ in trace.calls), (
            tag, 'must not pre-fetch experiment details on initial list load', trace.calls,
        )
        info = await page.evaluate(LAYOUT_PROBE)
        assert info['overX'] == 0, (tag, 'horizontal overflow on list load', info)
        assert info['checkedCount'] == 0, (tag, 'must not auto-select Blank-Control', info)
        assert info['xssGlobal'] is None and info['injectedScripts'] == 0, (tag, 'XSS leaked into DOM', info)
        await expect(page.locator('#sampleList')).to_contain_text('<script>xss</script>')
        await expect(page.locator('#sampleList')).to_contain_text('Quoted, "Sample"')

        if width >= 800:
            assert info['sidebar']['visible'] and info['analysis']['visible'], (tag, info)
            assert info['sidebar']['right'] <= info['analysis']['x'] + 2, (
                tag, 'split layout sidebar must sit left of inspector', info['sidebar'], info['analysis'],
            )
            if width == 1440:
                gap = info['analysis']['x'] - info['sidebar']['right']
                assert 372 <= info['sidebar']['width'] <= 412, (tag, '1440px rail should target ~392px', info['sidebar'])
                assert info['analysis']['width'] >= 940, (tag, '1440px inspector should target ~992px', info['analysis'])
                assert 12 <= gap <= 28, (tag, '1440px gap should target ~16px', gap)
        else:
            if (width, height, theme) == (390, 844, 'light'):
                await capture_top_screenshot(page, out / '390x844-list-light.png')
            elif (width, height, theme) == (320, 568, 'light'):
                await capture_top_screenshot(page, out / '320x568-list-light.png')

        # 2. Select Run 41 and open single-run analysis
        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('49.8 °C')
        await expect(page.locator('#analysisBtn')).to_be_enabled()
        await page.locator('#analysisBtn').click()
        await check_chart(page, '#analysisChart', len(CORE_RUN_DATA[41]))
        await expect(page.locator('#btnRate')).to_be_visible()
        await page.evaluate('window.scrollTo(0, 0)')
        await settle(page)

        assert await page.evaluate('chartInstance && chartInstance.options.animation === false'), (
            tag, 'drawChart must disable tween animation so peaks never render mid-tween',
        )

        detail_info = await page.evaluate(LAYOUT_PROBE)
        assert detail_info['overX'] == 0, (tag, 'horizontal overflow in analysis view', detail_info)
        if width < 800:
            assert detail_info['layoutView'] == 'detail', (tag, 'portrait should switch to detail view', detail_info)
            await expect(page.locator('#mobileBackBtn')).to_be_visible()
            if (width, height) == (390, 844):
                chart_rect = await page.evaluate('''() => {
                  const r = document.getElementById('analysisChart').getBoundingClientRect();
                  return { top: r.top, bottom: r.bottom, height: r.height };
                }''')
                assert chart_rect['top'] < 560 and chart_rect['height'] >= 180, (
                    tag, '390x844 detail chart must start comfortably above the fold', chart_rect,
                )

        if (width, height, theme) == (1440, 900, 'light'):
            await capture_top_screenshot(page, out / '1440x900-archive-light.png')
        elif (width, height, theme) == (1440, 900, 'dark'):
            await capture_top_screenshot(page, out / '1440x900-archive-dark.png')
        elif (width, height, theme) == (390, 844, 'light'):
            await capture_top_screenshot(page, out / '390x844-detail-light.png')
        elif (width, height, theme) == (390, 844, 'dark'):
            await capture_top_screenshot(page, out / '390x844-detail-dark.png')
        elif (width, height, theme) == (844, 390, 'light'):
            await capture_top_screenshot(page, out / '844x390-archive-light.png')

        assert_clean_network(trace, tag, console_errors=console_errors, page_errors=page_errors)
        print('PASS', tag, f"rail={int(info['sidebar']['width'])}px overX={detail_info['overX']}", flush=True)
        return {
            'sidebar_width': round(info['sidebar']['width'], 1),
            'inspector_width': round(info['analysis']['width'], 1),
            'overX': detail_info['overX'],
        }
    finally:
        await ctx.close()


async def check_portrait_state_retention(browser, assets):
    """Verify 390x844 portrait list -> detail -> back retains filter, search, selection, and scrollTop."""
    tag = '390x844-portrait-state-retention'
    extra_runs = list(CORE_EXPERIMENTS)
    extra_data = dict(CORE_RUN_DATA)
    for i in range(1, 16):
        eid = 200 + i
        extra_runs.append({
            'id': eid,
            'sample_name': f'AuNP-Batch-{i:02d}',
            'operator_name': 'Gerald',
            'mode': 'NORMAL_CYCLIC',
            'status': 'COMPLETED',
            'started_at': f'2026-01-{10 + (i % 15):02d}T08:00:00Z',
            'illumination_mode': 'TARGET_LUX',
            'target_lux': 15000,
        })
        extra_data[eid] = CORE_RUN_DATA[41]

    trace = Phase3Fixtures(assets, experiments=extra_runs, run_data=extra_data)
    ctx, page, page_errors, console_errors = await open_archive(browser, trace, 390, 844, 'light')
    try:
        await page.locator('#operatorSelect').select_option('Gerald')
        await page.locator('#searchBox').fill('AuNP')
        await settle(page)

        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await expect(page.locator('#analysisBtn')).to_be_enabled()

        # Scroll #sampleList AFTER checking the top row so Playwright's auto-scroll does not reset it
        scroll_metrics = await page.evaluate('''() => {
          const el = document.getElementById('sampleList');
          el.scrollTop = 120;
          return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
        }''')
        assert scroll_metrics['scrollHeight'] > scroll_metrics['clientHeight'], (tag, 'list did not overflow', scroll_metrics)
        saved_scroll = scroll_metrics['scrollTop']
        assert saved_scroll >= 40, (tag, 'scrollTop did not advance', scroll_metrics)

        await page.locator('#analysisBtn').click()
        await expect(page.locator('.archive-layout')).to_have_attribute('data-mobile-view', 'detail')
        await expect(page.locator('#mobileBackBtn')).to_be_visible()
        await check_chart(page, '#analysisChart', len(CORE_RUN_DATA[41]))

        await page.locator('#mobileBackBtn').click()
        await expect(page.locator('.archive-layout')).to_have_attribute('data-mobile-view', 'list')
        await settle(page)

        after = await page.evaluate('''() => ({
          op: document.getElementById('operatorSelect').value,
          search: document.getElementById('searchBox').value,
          checkedIds: [...document.querySelectorAll('.chk:checked')].map(c => c.value),
          scrollTop: document.getElementById('sampleList').scrollTop,
          overX: document.documentElement.scrollWidth - innerWidth,
        })''')
        assert after['op'] == 'Gerald', (tag, after)
        assert after['search'] == 'AuNP', (tag, after)
        assert after['checkedIds'] == ['41'], (tag, after)
        assert abs(after['scrollTop'] - saved_scroll) <= 6, (tag, saved_scroll, after)
        assert after['overX'] == 0, (tag, after)
        assert_clean_network(trace, tag, console_errors=console_errors, page_errors=page_errors)
        print('PASS', tag, f'scrollTop={saved_scroll}->{after["scrollTop"]}', flush=True)
    finally:
        await ctx.close()


async def check_honest_states_browser(browser, assets):
    """Verify empty archive, filtered-empty + clear, and 503 failure + retry recovery in Chromium."""
    # 1. Empty archive ([])
    tag_empty = '1440x900-empty-archive'
    t_empty = Phase3Fixtures(assets, experiments=[])
    ctx, page, pe, ce = await open_archive(browser, t_empty, 1440, 900, 'light', expect_loaded=False)
    try:
        await expect(page.locator('#archiveStatus')).to_have_text('Archive empty')
        await expect(page.locator('#archiveCount')).to_be_hidden()
        await expect(page.locator('#archiveEmptyState')).to_be_visible()
        await expect(page.locator('#compareBtn')).to_be_disabled()
        await expect(page.locator('#analysisBtn')).to_be_disabled()
        await expect(page.locator('#csvBtn')).to_be_disabled()
        assert_clean_network(t_empty, tag_empty, console_errors=ce, page_errors=pe)
        print('PASS', tag_empty, flush=True)
    finally:
        await ctx.close()

    # 2. Failure (503) + Retry recovery + Filtered-empty + Clear filters
    tag_err = '1440x900-error-retry-and-filtered-empty'
    t_err = Phase3Fixtures(assets, experiments_status=503)
    ctx, page, pe, ce = await open_archive(browser, t_err, 1440, 900, 'light', expect_loaded=False)
    try:
        await expect(page.locator('#archiveStatus')).to_have_text('Archive unavailable')
        await expect(page.locator('#archiveCount')).to_be_hidden()
        await expect(page.locator('#archiveErrorState')).to_be_visible()
        await expect(page.locator('#sampleList')).to_contain_text('Archive data could not be loaded')
        await expect(page.locator('#retryArchiveBtn')).to_be_visible()
        await expect(page.locator('#analysisBtn')).to_be_disabled()

        # Flip to 200 and click Retry
        t_err.experiments_status = 200
        await page.locator('#retryArchiveBtn').click()
        await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
        await expect(page.locator('#archiveCount')).to_have_text('4')
        await expect(page.locator('#sampleList')).to_contain_text('AuNP-050mM')

        # Filtered-empty + Clear filters
        await page.locator('#searchBox').fill('NO-MATCH-XYZ-999')
        await expect(page.locator('#archiveFilteredEmpty')).to_be_visible()
        await expect(page.locator('#clearFiltersBtn')).to_be_visible()
        await page.locator('#clearFiltersBtn').click()
        await expect(page.locator('#searchBox')).to_have_value('')
        await expect(page.locator('#operatorSelect')).to_have_value('all')
        await expect(page.locator('#sampleList')).to_contain_text('Blank-Control')

        assert_clean_network(t_err, tag_err, allow_error_status=503, console_errors=ce, page_errors=pe)
        print('PASS', tag_err, flush=True)
    finally:
        await ctx.close()


async def check_out_of_order_detail_browser(browser, assets):
    """Verify delayed /api/experiment/41 cannot overwrite fast /api/experiment/42 in real Chromium."""
    tag = '1440x900-stale-detail-guard'
    trace = Phase3Fixtures(assets)
    ctx, page, pe, ce = await open_archive(browser, trace, 1440, 900, 'light')
    try:
        # Part A: Out-of-order quick metrics
        hit_41, release_41 = trace.hold_path('/api/experiment/41')
        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await asyncio.wait_for(hit_41.wait(), timeout=3.0)

        # Immediately switch to Run 42 (fast, max temp 27.6 °C)
        await page.get_by_role('checkbox', name='Select AuNP-050mM').uncheck()
        await page.get_by_role('checkbox', name='Select Blank-Control').check()
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('27.6 °C')
        await expect(page.locator('#quickMetricsPanel')).to_have_attribute('data-exp-id', '42')

        # Now release slow Run 41 (max temp 49.8 °C) -> Run 42 must stay displayed
        release_41.set()
        trace.clear_gate('/api/experiment/41')
        await settle(page)
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('27.6 °C')
        await expect(page.locator('#quickMetricsPanel')).to_have_attribute('data-exp-id', '42')
        qm_text = await page.locator('#quickMetricsPanel').inner_text()
        assert '49.8' not in qm_text, (tag, 'stale Run 41 overwrote Run 42 quick metrics', qm_text)

        # Part B: Out-of-order loadExpAnalysis
        await page.get_by_role('checkbox', name='Select Blank-Control').uncheck()
        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('49.8 °C')

        hit_41_a, release_41_a = trace.hold_path('/api/experiment/41')
        await page.locator('#analysisBtn').click()
        await asyncio.wait_for(hit_41_a.wait(), timeout=3.0)

        # Switch to Run 42 and launch fast analysis
        await page.get_by_role('checkbox', name='Select AuNP-050mM').uncheck()
        await page.get_by_role('checkbox', name='Select Blank-Control').check()
        await page.locator('#analysisBtn').click()
        await expect(page.locator('#analysisWorkspace')).to_have_attribute('data-active-exp-ids', '42')
        await check_chart(page, '#analysisChart', len(CORE_RUN_DATA[42]))

        # Release delayed Run 41 analysis -> Run 42 chart & title must stay intact
        release_41_a.set()
        trace.clear_gate('/api/experiment/41')
        await settle(page)
        await expect(page.locator('#analysisWorkspace')).to_have_attribute('data-active-exp-ids', '42')
        title = await page.evaluate('chartInstance.options.plugins.title.text')
        assert title == 'Expanded: Blank-Control', (tag, 'stale Run 41 overwrote Run 42 analysis', title)

        assert_clean_network(trace, tag, console_errors=ce, page_errors=pe)
        print('PASS', tag, flush=True)
    finally:
        await ctx.close()


async def wait_theme_settled(page):
    """Wait for any active circular View Transition / WAAPI animation to complete."""
    await page.evaluate('''async () => {
      if (document.getAnimations) {
        await Promise.all(
          document.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))
        );
      }
    }''')
    await page.wait_for_function('!document.documentElement.classList.contains("pt-wipe-to-light")')
    await settle(page)


async def check_views_theme_welch_and_csvs(browser, assets, out):
    """Verify all views + Dark/Light toggle parity, 2-vs-3 Welch boundary, and actual CSV downloads."""
    tag = '1440x900-views-theme-welch-csv'
    trace = Phase3Fixtures(assets)
    ctx, page, pe, ce = await open_archive(browser, trace, 1440, 900, 'light', reduced_motion='no-preference')
    try:
        # 1. All core & injected views on Run 41 + circular theme toggle parity
        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await page.locator('#analysisBtn').click()
        await check_chart(page, '#analysisChart', len(CORE_RUN_DATA[41]))

        for btn_id in ('#btnExpanded', '#btnOverlay', '#btnAdvanced', '#btnRate', '#btnLux', '#btnSensor', '#btnBatch'):
            await page.locator(btn_id).click()
            await expect(page.locator(btn_id)).to_have_class(re.compile(r'\bactive\b'))
            if btn_id == '#btnBatch':
                await expect(page.locator('#batchStatsBox')).to_contain_text('experiments with usable slope data')
            await page.wait_for_function('''() => {
              const el = document.querySelector('#analysisChart');
              const c = Chart.getChart(el);
              if (!c || !el.width || !el.height || !c.data.datasets.length) return false;
              const { data } = el.getContext('2d').getImageData(0, 0, el.width, el.height);
              return data.some((v, i) => i % 4 === 3 && v > 0);
            }''')
            await settle(page)

        scatter_probe = '''() => {
          const el = document.getElementById('analysisChart');
          const c = chartInstance;
          const area = c.chartArea;
          const sx = el.width / (el.clientWidth || el.width);
          const sy = el.height / (el.clientHeight || el.height);
          const x0 = Math.max(0, Math.floor(area.left * sx));
          const y0 = Math.max(0, Math.floor(area.top * sy));
          const x1 = Math.min(el.width, Math.ceil(area.right * sx));
          const y1 = Math.min(el.height, Math.ceil(area.bottom * sy));
          const img = el.getContext('2d').getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data;
          let chromaticPixels = 0;
          let brightChromaticPixels = 0;
          for (let i = 0; i < img.length; i += 4) {
            const a = img[i + 3];
            if (a < 120) continue;
            const r = img[i], g = img[i + 1], b = img[i + 2];
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            if (mx - mn >= 40) {
              chromaticPixels += 1;
              if (mx >= 140) brightChromaticPixels += 1;
            }
          }
          const datasets = c.data.datasets.map((ds, idx) => {
            const meta = c.getDatasetMeta(idx);
            const pt0 = meta && meta.data && meta.data[0];
            return {
              label: ds.label,
              borderColor: ds.borderColor,
              pointBackgroundColor: ds.pointBackgroundColor,
              pointBorderColor: ds.pointBorderColor,
              metaPointCount: meta && meta.data ? meta.data.length : 0,
              renderedBg: pt0 && pt0.options ? pt0.options.backgroundColor : null,
              renderedBorder: pt0 && pt0.options ? pt0.options.borderColor : null,
            };
          });
          return { datasets, chromaticPixels, brightChromaticPixels };
        }'''

        # Toggle Light -> Dark on injected view (Heating Rate -> Dark screenshot!)
        await page.locator('#btnRate').click()
        await settle(page)
        rate_light_probe = await page.evaluate(scatter_probe)
        rate_light = rate_light_probe['datasets']
        assert len(rate_light) == 3, (tag, 'expected 3 heating-rate cycle datasets', rate_light)
        assert len({d['borderColor'] for d in rate_light}) == 3, (
            tag, 'Heating Rate cycles must have distinct borderColor swatches in Light mode', rate_light,
        )
        for ds in rate_light:
            assert ds['metaPointCount'] > 0, (tag, 'missing PointElements on Heating Rate', ds)
            assert ds['pointBackgroundColor'] == ds['borderColor'] and ds['pointBorderColor'] == ds['borderColor'], (
                tag, 'Heating Rate scatter dot color must match legend borderColor in Light mode', ds,
            )
            assert ds['renderedBg'] == ds['borderColor'] and ds['renderedBorder'] == ds['borderColor'], (
                tag, 'PointElement.options must match borderColor in Light mode', ds,
            )
        assert rate_light_probe['chromaticPixels'] >= 20, (
            tag, 'expected rendered chromatic scatter pixels inside chartArea (Light)', rate_light_probe,
        )

        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        await wait_theme_settled(page)
        dark_colors = await page.evaluate('''() => ({
          bodyBg: getComputedStyle(document.body).backgroundColor,
          titleColor: chartInstance.options.plugins.title.color,
          tickColor: chartInstance.options.scales.x.ticks.color,
          dqBg: getComputedStyle(document.getElementById('dataQualityBox')).backgroundColor,
          overX: document.documentElement.scrollWidth - innerWidth,
        })''')
        rate_dark_probe = await page.evaluate(scatter_probe)
        assert dark_colors['bodyBg'] == 'rgb(11, 16, 23)', (tag, dark_colors)
        assert dark_colors['titleColor'].upper() == '#F1F5F9', (tag, dark_colors)
        assert dark_colors['tickColor'].upper() == '#CBD5E1', (tag, dark_colors)
        assert dark_colors['overX'] == 0, (tag, dark_colors)
        rate_dark = rate_dark_probe['datasets']
        assert len(rate_dark) == 3 and len({d['borderColor'] for d in rate_dark}) == 3, (
            tag, 'Heating Rate cycles must have distinct borderColor swatches in Dark mode', rate_dark,
        )
        for ds in rate_dark:
            assert ds['metaPointCount'] > 0, (tag, 'missing PointElements on Heating Rate (Dark)', ds)
            assert ds['pointBackgroundColor'] == ds['borderColor'] and ds['pointBorderColor'] == ds['borderColor'], (
                tag, 'Heating Rate scatter dot color must match legend borderColor in Dark mode', ds,
            )
            assert ds['renderedBg'] == ds['borderColor'] and ds['renderedBorder'] == ds['borderColor'], (
                tag, 'PointElement.options must match borderColor in Dark mode', ds,
            )
        assert rate_dark_probe['brightChromaticPixels'] >= 20, (
            tag, 'expected bright colored scatter pixels inside chartArea (Dark, not black dots)', rate_dark_probe,
        )
        assert [d['borderColor'] for d in rate_dark] != [d['borderColor'] for d in rate_light], (
            tag, 'Heating Rate palette must repaint when toggling Light -> Dark', rate_light, rate_dark,
        )
        await capture_top_screenshot(page, out / '1440x900-injected-dark.png')

        # Also verify Batch Stats in Dark, then toggle back to Light
        await page.locator('#btnBatch').click()
        await expect(page.locator('#batchStatsBox')).to_contain_text('experiments with usable slope data')
        await settle(page)
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'light')
        await wait_theme_settled(page)
        light_bg = await page.evaluate('getComputedStyle(document.body).backgroundColor')
        assert light_bg == 'rgb(245, 247, 250)', (tag, light_bg)

        # 2. Raw server CSV download (/api/export/41) — verify exact bytes & parsed rows
        async with page.expect_download() as dl_raw:
            await page.locator('#csvBtn').click()
        raw_dl = await dl_raw.value
        raw_path = out / 'raw_export_41.csv'
        await raw_dl.save_as(raw_path)
        expected_raw = build_raw_server_csv(CORE_EXPERIMENTS[0], CORE_RUN_DATA[41])
        assert raw_path.read_bytes() == expected_raw.encode('utf-8'), (tag, 'raw server CSV byte mismatch')
        with raw_path.open(newline='', encoding='utf-8') as fh:
            raw_rows = list(csv.reader(fh))
        assert raw_rows[0] == RAW_CSV_HEADERS, (tag, raw_rows[0])
        assert len(raw_rows) == len(CORE_RUN_DATA[41]) + 1
        assert float(raw_rows[1][4]) == CORE_RUN_DATA[41][0]['ir_temp']
        assert float(raw_rows[-1][4]) == CORE_RUN_DATA[41][-1]['ir_temp']

        # 3. 2-vs-3 cycle Welch boundary: Run 41 + Run 42 (3 vs 3 -> Welch runs)
        await page.get_by_role('checkbox', name='Select Blank-Control').check()
        await expect(page.locator('#analysisBtn')).to_be_disabled()
        await expect(page.locator('#compareBtn')).to_be_enabled()
        sel_41_42 = await page.evaluate('getSelected().map(s => Number(s.id))')
        assert set(sel_41_42) == {41, 42}, (tag, sel_41_42)
        await page.locator('#compareBtn').click()
        await expect(page.locator('#compareStatsBox')).to_be_visible()
        await settle(page)

        exp_by_id = {e['id']: e for e in CORE_EXPERIMENTS}
        id_a, id_b = sel_41_42[0], sel_41_42[1]
        ref_a = ref_slope_stats(CORE_RUN_DATA[id_a], 'ir_temp')
        ref_b = ref_slope_stats(CORE_RUN_DATA[id_b], 'ir_temp')
        ref_w = ref_welch(ref_a['slopes'], ref_b['slopes'])

        cmp_text = await page.locator('#compareStatsBox').inner_text()
        assert "Welch's Two-Sided Two-Sample T-Test" in cmp_text, (tag, cmp_text)
        assert 'n1 = 3' in cmp_text and 'n2 = 3' in cmp_text, (tag, cmp_text)
        assert f"{ref_w['t']:.4f}" in cmp_text, (tag, ref_w, cmp_text)
        assert 'Two-sided p-value' in cmp_text and 'SIGNIFICANT (p < 0.05)' in cmp_text, (tag, cmp_text)
        await capture_top_screenshot(page, out / '1440x900-compare-light.png')

        # Download & parse client Comparison Summary CSV (3 vs 3)
        async with page.expect_download() as dl_cmp:
            await page.locator('#exportCompareCsvBtn').click()
        cmp_dl = await dl_cmp.value
        cmp_path = out / 'compare_summary_41_42.csv'
        await cmp_dl.save_as(cmp_path)
        with cmp_path.open(newline='', encoding='utf-8') as fh:
            cmp_rows = list(csv.reader(fh))
        assert cmp_rows[0] == [
            'experiment_id', 'sample_name', 'n_cycles',
            'ir_slope_mean_C_per_s', 'ir_slope_sd_C_per_s',
            'test_type', 'welch_t', 'welch_df', 'p_value_two_sided',
            'significant_at_0.05', 'note',
        ], (tag, cmp_rows[0])
        assert len(cmp_rows) == 3
        assert cmp_rows[1][0] == str(id_a) and cmp_rows[1][1] == exp_by_id[id_a]['sample_name'] and int(cmp_rows[1][2]) == 3
        assert abs(float(cmp_rows[1][3]) - ref_a['mean']) < 1e-9
        assert abs(float(cmp_rows[1][4]) - ref_a['sd']) < 1e-9
        assert cmp_rows[1][5] == 'welch_two_sided'
        assert abs(float(cmp_rows[1][6]) - ref_w['t']) < 1e-9
        assert abs(float(cmp_rows[1][7]) - ref_w['df']) < 1e-9
        assert abs(float(cmp_rows[1][8]) - ref_w['p']) < 1e-9
        assert cmp_rows[1][9] == 'yes'
        assert cmp_rows[2][0] == str(id_b) and cmp_rows[2][1] == exp_by_id[id_b]['sample_name'] and int(cmp_rows[2][2]) == 3
        assert abs(float(cmp_rows[2][3]) - ref_b['mean']) < 1e-9
        assert abs(float(cmp_rows[2][4]) - ref_b['sd']) < 1e-9

        # 4. Run 41 + Run 43 (3 vs 2 cycles -> Welch declined!)
        await page.get_by_role('checkbox', name='Select Blank-Control').uncheck()
        await page.get_by_role('checkbox', name='Select Short-2Cycle').check()
        sel_41_43 = await page.evaluate('getSelected().map(s => Number(s.id))')
        n1_exp = ref_slope_stats(CORE_RUN_DATA[sel_41_43[0]], 'ir_temp')['n']
        n2_exp = ref_slope_stats(CORE_RUN_DATA[sel_41_43[1]], 'ir_temp')['n']
        await page.locator('#compareBtn').click()
        await expect(page.locator('#compareStatsBox')).to_be_visible()
        await settle(page)
        declined_text = await page.locator('#compareStatsBox').inner_text()
        assert 'Not Computed' in declined_text, (tag, declined_text)
        assert 'at least 3 usable heating cycles per group' in declined_text, (tag, declined_text)
        assert f'n1 = {n1_exp}' in declined_text and f'n2 = {n2_exp}' in declined_text, (tag, declined_text)
        assert 'Two-sided p-value' not in declined_text, (tag, declined_text)

        # 5. Run 44 (Quoted, "Sample") + Run 43 -> CSV quoting + declined Welch CSV check
        await page.get_by_role('checkbox', name='Select AuNP-050mM').uncheck()
        await page.get_by_role('checkbox', name='Select Quoted, "Sample"').check()
        sel_44_43 = await page.evaluate('getSelected().map(s => Number(s.id))')
        await page.locator('#compareBtn').click()
        await expect(page.locator('#compareStatsBox')).to_be_visible()
        await settle(page)
        async with page.expect_download() as dl_cmp_dec:
            await page.locator('#exportCompareCsvBtn').click()
        cmp_dec_path = out / 'compare_summary_44_43.csv'
        await (await dl_cmp_dec.value).save_as(cmp_dec_path)
        raw_dec_text = cmp_dec_path.read_text(encoding='utf-8')
        assert '"Quoted, ""Sample"""' in raw_dec_text, (tag, 'missing RFC-4180 quoting', raw_dec_text)
        with cmp_dec_path.open(newline='', encoding='utf-8') as fh:
            dec_rows = list(csv.reader(fh))
        assert dec_rows[1][0] == str(sel_44_43[0]) and dec_rows[2][0] == str(sel_44_43[1])
        assert dec_rows[1][5] == 'welch_declined_min_3_cycles'
        assert dec_rows[1][6] == '' and dec_rows[1][7] == '' and dec_rows[1][8] == ''
        assert '3' in dec_rows[1][10]
        assert {dec_rows[1][1], dec_rows[2][1]} == {'Quoted, "Sample"', 'Short-2Cycle'}, (tag, dec_rows)

        # 6. Run 44 single-run Advanced view -> Analysis Summary CSV & Full Report CSV
        await page.get_by_role('checkbox', name='Select Short-2Cycle').uncheck()
        await page.locator('#analysisBtn').click()
        await expect(page.locator('#modeSummary')).to_be_visible()
        await expect(page.locator('#modeSummary')).to_contain_text('FIXED TEMPERATURE')
        await page.locator('#btnAdvanced').click()
        await expect(page.locator('#exportAnalysisCsvBtn')).to_be_visible()
        await expect(page.locator('#exportFullReportBtn')).to_be_visible()
        await settle(page)

        ref_44_ir = ref_slope_stats(CORE_RUN_DATA[44], 'ir_temp')
        ref_44_tc = ref_slope_stats(CORE_RUN_DATA[44], 'tc_temp')
        ref_44_r2_ir = ref_pooled_r2(CORE_RUN_DATA[44], 'ir_temp')
        ref_44_r2_tc = ref_pooled_r2(CORE_RUN_DATA[44], 'tc_temp')

        async with page.expect_download() as dl_ana:
            await page.locator('#exportAnalysisCsvBtn').click()
        ana_path = out / 'analysis_summary_44.csv'
        await (await dl_ana.value).save_as(ana_path)
        assert '"Quoted, ""Sample"""' in ana_path.read_text(encoding='utf-8')
        with ana_path.open(newline='', encoding='utf-8') as fh:
            ana_rows = list(csv.reader(fh))
        assert ana_rows[0] == [
            'experiment_id', 'sample_name', 'sensor', 'n_cycles',
            'cycle_slope_mean_C_per_s', 'cycle_slope_sd_C_per_s',
            'ci95_halfwidth_C_per_s', 'pooled_heating_r2_visual_only',
        ], (tag, ana_rows[0])
        assert len(ana_rows) == 3
        assert ana_rows[1][0] == '44' and ana_rows[1][1] == 'Quoted, "Sample"' and ana_rows[1][2] == 'IR'
        assert int(ana_rows[1][3]) == ref_44_ir['n']
        assert abs(float(ana_rows[1][4]) - ref_44_ir['mean']) < 1e-9
        assert abs(float(ana_rows[1][5]) - ref_44_ir['sd']) < 1e-9
        assert abs(float(ana_rows[1][6]) - ref_44_ir['ci95']) < 1e-6
        assert abs(float(ana_rows[1][7]) - ref_44_r2_ir) < 1e-9
        assert ana_rows[2][0] == '44' and ana_rows[2][1] == 'Quoted, "Sample"' and ana_rows[2][2] == 'TC'
        assert abs(float(ana_rows[2][4]) - ref_44_tc['mean']) < 1e-9
        assert abs(float(ana_rows[2][5]) - ref_44_tc['sd']) < 1e-9
        assert abs(float(ana_rows[2][6]) - ref_44_tc['ci95']) < 1e-6
        assert abs(float(ana_rows[2][7]) - ref_44_r2_tc) < 1e-9

        async with page.expect_download() as dl_rep:
            await page.locator('#exportFullReportBtn').click()
        rep_path = out / 'full_report_44.csv'
        await (await dl_rep.value).save_as(rep_path)
        assert '"Quoted, ""Sample"""' in rep_path.read_text(encoding='utf-8')
        with rep_path.open(newline='', encoding='utf-8') as fh:
            rep_rows = list(csv.reader(fh))
        assert rep_rows[0] == [
            'experiment_id', 'sample_name', 'sensor', 'n_cycles',
            'cycle_slope_mean_C_per_s', 'cycle_slope_sd_C_per_s', 'n_data_points', 'runtime_s',
        ], (tag, rep_rows[0])
        assert len(rep_rows) == 3
        expected_rt = round(CORE_RUN_DATA[44][-1]['total_time'] - CORE_RUN_DATA[44][0]['total_time'])
        assert rep_rows[1][0] == '44' and rep_rows[1][1] == 'Quoted, "Sample"' and rep_rows[1][2] == 'IR'
        assert int(rep_rows[1][6]) == len(CORE_RUN_DATA[44]) and int(rep_rows[1][7]) == expected_rt
        assert abs(float(rep_rows[1][4]) - ref_44_ir['mean']) < 1e-9
        assert rep_rows[2][2] == 'TC' and abs(float(rep_rows[2][4]) - ref_44_tc['mean']) < 1e-9

        assert_clean_network(trace, tag, console_errors=ce, page_errors=pe)
        print('PASS', tag, 'all 7 views + theme toggle + Welch boundary + 5 CSVs verified', flush=True)
    finally:
        await ctx.close()


async def main(out):
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()
    results = {'viewports': {}}
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            for w, h in ALL_VIEWPORTS:
                results['viewports'][f'{w}x{h}-light'] = await check_viewport(browser, assets, out, w, h, 'light')
                if (w, h) in DARK_VIEWPORTS:
                    results['viewports'][f'{w}x{h}-dark'] = await check_viewport(browser, assets, out, w, h, 'dark')

            await check_portrait_state_retention(browser, assets)
            await check_honest_states_browser(browser, assets)
            await check_out_of_order_detail_browser(browser, assets)
            await check_views_theme_welch_and_csvs(browser, assets, out)
        finally:
            await browser.close()

    expected_shots = [
        '1440x900-archive-light.png',
        '1440x900-archive-dark.png',
        '1440x900-compare-light.png',
        '1440x900-injected-dark.png',
        '390x844-list-light.png',
        '390x844-detail-light.png',
        '390x844-detail-dark.png',
        '320x568-list-light.png',
        '844x390-archive-light.png',
    ]
    missing_shots = [name for name in expected_shots if not (out / name).is_file()]
    assert not missing_shots, f'Missing expected screenshots: {missing_shots}'

    expected_csvs = [
        'raw_export_41.csv',
        'compare_summary_41_42.csv',
        'compare_summary_44_43.csv',
        'analysis_summary_44.csv',
        'full_report_44.csv',
    ]
    missing_csvs = [name for name in expected_csvs if not (out / name).is_file()]
    assert not missing_csvs, f'Missing expected CSV artifacts: {missing_csvs}'

    (out / 'phase3-summary.json').write_text(json.dumps(results, indent=2), encoding='utf-8')
    print(
        f'PHASE 3 ARCHIVE BROWSER MATRIX PASS: {len(results["viewports"])} viewport/theme checks, '
        f'portrait retention + states + stale-detail + views/theme/Welch + {len(expected_csvs)} CSVs, '
        f'{len(expected_shots)} screenshots saved',
        flush=True,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(main(parser.parse_args().out))
