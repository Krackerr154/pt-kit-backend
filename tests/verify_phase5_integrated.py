"""Offline Phase 5 Integrated Verification & Stress Matrix across all 3 PT-Kit routes.

Exercises /, /history, and /static/calibration.html in headless Chromium with a
100% offline deny-by-default fixture transport (zero live hardware traffic, zero
/api/check_command or /api/insert_data calls):
  - Full 13-viewport v07 + stress matrix (Light on all 13 + Dark on 5 core/foldable/stress)
  - Runtime WCAG 2.1 computed contrast audit (>=4.5:1 text, >=3.0:1 large/graphical)
  - Painted Canvas Pixel Audit on liveChart, luxChart, analysisChart (incl. Dark scatter), calibChart
  - Stress & edge cases: long IDs & 48-char operator, empty data & 250ms slow polls,
    prefers-reduced-motion: reduce, keyboard-only navigation & modal focus isolation,
    125% root text zoom, simulated 390x480 mobile virtual keyboard, and strict mutation counts
  - Saves 10 top-scrolled screenshots and structured phase5-summary.json into --out
"""
import argparse
import asyncio
import copy
import hashlib
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets, static_response
else:
    from ptkit_fixtures import load_assets, static_response

ORIGIN = 'http://ptkit-phase5.test'

ALL_13_VIEWPORTS = [
    (320, 568),
    (360, 640),
    (390, 844),
    (412, 915),
    (430, 932),
    (844, 390),
    (712, 880),
    (768, 1024),
    (1024, 768),
    (1280, 720),
    (1366, 768),
    (1440, 900),
    (1920, 1080),
]

DARK_CORE_VIEWPORTS = {
    (390, 844),
    (712, 880),
    (412, 915),
    (1366, 768),
    (1440, 900),
}

CONTRAST_VIEWPORTS = {(1440, 900), (390, 844)}

PROHIBITED_PATHS = {'/api/check_command', '/api/insert_data'}
HISTORY_FORBIDDEN_PATHS = {'/api/current_status', '/api/archive/count', '/api/check_command', '/api/insert_data'}

LONG_SAMPLE_ID = 'AuNP-PEG5000-CoreShell-Batch2026-ReplicationRun-UltraLongID-0099'
LONG_SAMPLE_ID_B = 'AuNP-ControlBlank-Batch2026-ReplicationRun-UltraLongID-0100'
LONG_OPERATOR_NAME = 'Dr-Alexandrina-Bartholomew-Von-Hohenheim-LabLead'  # 48 chars

STORED_CONFIG = {
    'max_hardware_lux': '55000',
    'lux_attenuation_factor': '4.125',
    'cal_bare_lux': '26400',
    'cal_taped_lux': '6400',
    'cal_timestamp': '1767603600',
}


def build_cycle_rows(ir_slopes, tc_slopes, *, ir_base=26.0, tc_base=25.0, lux_base=18000, mode='NORMAL_CYCLIC'):
    rows = []
    t = 0
    for c_idx, (s_ir, s_tc) in enumerate(zip(ir_slopes, tc_slopes), start=1):
        for p in range(2):
            rows.append({
                'total_time': t, 'phase_time': p, 'cycle_num': c_idx,
                'state_code': 1, 'state_label': 'PRE_HEAT',
                'ir_temp': round(ir_base, 3), 'tc_temp': round(tc_base, 3),
                'current_lux': 0, 'mode': mode,
                'control_temp': None, 'temp_setpoint': None, 'temp_error': None,
                'lamp_pwm': 0, 'hold_wall_elapsed_s': None,
                'hold_qualified_elapsed_s': None, 'qualified': None,
                'detected_plateau_temp': None,
            })
            t += 1
        for h in range(8):
            rows.append({
                'total_time': t, 'phase_time': h, 'cycle_num': c_idx,
                'state_code': 2, 'state_label': 'HEATING',
                'ir_temp': round(ir_base + s_ir * h, 3),
                'tc_temp': round(tc_base + s_tc * h, 3),
                'current_lux': lux_base + c_idx * 150 + h * 40,
                'mode': mode,
                'control_temp': None, 'temp_setpoint': None, 'temp_error': None,
                'lamp_pwm': 150, 'hold_wall_elapsed_s': None,
                'hold_qualified_elapsed_s': None, 'qualified': None,
                'detected_plateau_temp': None,
            })
            t += 1
        for k in range(2):
            rows.append({
                'total_time': t, 'phase_time': k, 'cycle_num': c_idx,
                'state_code': 3, 'state_label': 'COOLING',
                'ir_temp': round(ir_base + 2.0, 3), 'tc_temp': round(tc_base + 1.5, 3),
                'current_lux': 0, 'mode': mode,
                'control_temp': None, 'temp_setpoint': None, 'temp_error': None,
                'lamp_pwm': 0, 'hold_wall_elapsed_s': None,
                'hold_qualified_elapsed_s': None, 'qualified': None,
                'detected_plateau_temp': None,
            })
            t += 1
        t += 3
    return rows


BASE_EXPERIMENTS = [
    {
        'id': 41, 'sample_name': 'AuNP-050mM', 'operator_name': 'Gerald',
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-08T09:00:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 18000,
    },
    {
        'id': 42, 'sample_name': 'Blank-Control', 'operator_name': 'Sinta',
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-07T10:30:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 18000,
    },
    {
        'id': 43, 'sample_name': 'Fixed-60C', 'operator_name': 'Gerald',
        'mode': 'FIXED_TEMPERATURE', 'status': 'COMPLETED',
        'started_at': '2026-01-06T11:15:00Z',
        'illumination_mode': 'TEMPERATURE_CONTROLLED', 'target_lux': None,
        'target_temperature': 60.0,
    },
]

BASE_RUN_DATA = {
    41: build_cycle_rows([1.8, 2.0, 2.2], [1.1, 1.2, 1.3], ir_base=28.0, tc_base=26.5, lux_base=18000),
    42: build_cycle_rows([0.3, 0.4, 0.5], [0.2, 0.25, 0.3], ir_base=24.0, tc_base=23.5, lux_base=17500),
    43: build_cycle_rows([0.7, 0.8, 0.9], [0.45, 0.5, 0.55], ir_base=25.0, tc_base=24.5, lux_base=14000, mode='FIXED_TEMPERATURE'),
}

LONG_EXPERIMENTS = [
    {
        'id': 901, 'sample_name': LONG_SAMPLE_ID, 'operator_name': LONG_OPERATOR_NAME,
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-09T09:00:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 38000,
    },
    {
        'id': 902, 'sample_name': LONG_SAMPLE_ID_B, 'operator_name': LONG_OPERATOR_NAME,
        'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED',
        'started_at': '2026-01-08T09:00:00Z',
        'illumination_mode': 'TARGET_LUX', 'target_lux': 38000,
    },
]
LONG_RUN_DATA = {
    901: BASE_RUN_DATA[41],
    902: BASE_RUN_DATA[42],
}

LIVE_SAMPLES = [
    {
        'total_time': i, 'phase_time': i, 'cycle_num': 1,
        'state_code': 2, 'state_label': 'HEATING',
        'ir_temp': round(26.0 + i * 1.4, 2),
        'tc_temp': round(24.5 + i * 0.85, 2),
        'current_lux': 18000 + i * 450,
        'mode': 'NORMAL_CYCLIC',
    }
    for i in range(15)
]


class Phase5Fixtures:
    """100% offline deny-by-default fixture controller for all 3 PT-Kit routes."""

    def __init__(
        self,
        assets,
        *,
        route_kind='monitor',
        running=False,
        empty_running_samples=False,
        sample_name='Fixture-Run',
        operator_name='Gerald',
        experiments=None,
        run_data=None,
        config=None,
        delay_ms=0,
        lux_series=None,
    ):
        self.assets = assets
        self.route_kind = route_kind
        self.running = running
        self.empty_running_samples = empty_running_samples
        self.sample_name = sample_name
        self.operator_name = operator_name
        self.experiments = copy.deepcopy(BASE_EXPERIMENTS if experiments is None else experiments)
        self.run_data = copy.deepcopy(BASE_RUN_DATA if run_data is None else run_data)
        self.config = copy.deepcopy(STORED_CONFIG if config is None else config)
        self.delay_ms = delay_ms
        self.lux_series = list(lux_series) if lux_series else [1200]
        self.lux_cursor = 0
        self.age_seconds = 0.3
        self.connected = True
        self.active_cal_phase = None
        self.cal_poll_counts = {'bare': 0, 'tape': 0, 'full': 0}

        self.calls = []
        self.blocked = []
        self.start_posts = []
        self.stop_posts = []
        self.cal_posts = []

    def current_status_payload(self):
        if self.running:
            exp = {
                'id': 501,
                'operator_name': self.operator_name,
                'sample_name': self.sample_name,
                'mode': 'NORMAL_CYCLIC',
                'status': 'WAITING',
                'cycles': 5,
                'duration': 60,
                'max_temp': 100.0,
                'illumination_mode': 'TARGET_LUX',
                'target_lux': 38000,
            }
            rows = [] if self.empty_running_samples else copy.deepcopy(LIVE_SAMPLES)
        else:
            exp = None
            lux_val = self.lux_series[min(self.lux_cursor, len(self.lux_series) - 1)]
            self.lux_cursor += 1
            rows = [{
                'total_time': self.lux_cursor,
                'phase_time': self.lux_cursor,
                'cycle_num': 0,
                'state_code': 0,
                'state_label': 'IDLE',
                'ir_temp': 25.4,
                'tc_temp': 24.8,
                'current_lux': lux_val,
            }]
        return {
            'active_experiment': exp,
            'recent_data': rows,
            'device': {
                'connected': self.connected,
                'last_seen_at': 1767603600,
                'age_seconds': self.age_seconds,
            },
        }

    def cal_status_payload(self):
        p = self.active_cal_phase
        if p == 'bare':
            self.cal_poll_counts['bare'] += 1
            if self.cal_poll_counts['bare'] == 1:
                return {'state': {'phase': 'bare_running', 'bare_lux': None}, 'config': self.config}
            return {'state': {'phase': 'bare_done', 'bare_lux': 24800}, 'config': self.config}
        if p == 'tape':
            self.cal_poll_counts['tape'] += 1
            if self.cal_poll_counts['tape'] == 1:
                return {'state': {'phase': 'tape_running', 'taped_lux': None, 'factor': None}, 'config': self.config}
            return {'state': {'phase': 'tape_done', 'taped_lux': 6200, 'factor': 4.0}, 'config': self.config}
        if p == 'full':
            self.cal_poll_counts['full'] += 1
            if self.cal_poll_counts['full'] == 1:
                return {'state': {'phase': 'full_running'}, 'config': self.config}
            self.config = {
                'cal_bare_lux': '24800',
                'cal_taped_lux': '6200',
                'lux_attenuation_factor': '4.000',
                'max_hardware_lux': '74400',
                'cal_timestamp': '1767690000',
            }
            return {'state': {'phase': 'done', 'bare_lux': 24800, 'taped_lux': 6200, 'factor': 4.0}, 'config': self.config}
        return {'state': {'phase': 'idle', 'bare_lux': None, 'taped_lux': None, 'factor': None}, 'config': self.config}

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

        if self.route_kind == 'archive' and path in HISTORY_FORBIDDEN_PATHS:
            self.blocked.append([method, rel])
            await route.abort()
            return

        if method == 'GET':
            local = static_response(path)
            if local is not None:
                self.calls.append([method, rel, 200])
                await route.fulfill(**local)
                return

            if self.delay_ms > 0 and path.startswith('/api/'):
                await asyncio.sleep(self.delay_ms / 1000.0)

            if path == '/api/current_status':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=self.current_status_payload())
                return

            if path == '/api/archive/count':
                self.calls.append([method, rel, 200])
                await route.fulfill(json={'count': len(self.experiments)})
                return

            if path == '/api/experiments':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=self.experiments)
                return

            if path == '/api/get_config':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=self.config)
                return

            if path == '/api/calibration_status':
                self.calls.append([method, rel, 200])
                await route.fulfill(json=self.cal_status_payload())
                return

            if path.startswith('/api/experiment/'):
                try:
                    eid = int(path.rsplit('/', 1)[1])
                except ValueError:
                    eid = None
                if eid in self.run_data:
                    self.calls.append([method, rel, 200])
                    await route.fulfill(json=self.run_data[eid])
                    return

        if method == 'POST' and path == '/api/start_experiment':
            body = json.loads(req.post_data or '{}')
            self.start_posts.append({'url': rel, 'method': method, 'body': body})
            self.running = True
            self.sample_name = body.get('sample_name', self.sample_name)
            self.operator_name = body.get('operator_name', self.operator_name)
            self.calls.append([method, rel, 200])
            await route.fulfill(json={'status': 'success', 'id': 501})
            return

        if method == 'POST' and path == '/api/stop_experiment':
            self.stop_posts.append({'url': rel, 'method': method, 'body': req.post_data or ''})
            self.running = False
            self.calls.append([method, rel, 200])
            await route.fulfill(json={'status': 'stopped'})
            return

        if method == 'POST' and path == '/api/calibrate_tape':
            phase = parse_qs(parsed.query).get('phase', [''])[0]
            self.active_cal_phase = phase
            self.cal_poll_counts[phase] = 0
            self.cal_posts.append({'url': rel, 'method': method, 'phase': phase})
            self.calls.append([method, rel, 200])
            await route.fulfill(json={'status': 'calibrating', 'phase': phase})
            return

        self.blocked.append([method, rel])
        await route.abort()

    def policy_errors(self, label, *, page_errors, console_errors):
        errs = []
        if page_errors:
            errs.append(f'{label}: page errors: {page_errors}')
        if console_errors:
            errs.append(f'{label}: console errors: {console_errors}')
        if self.blocked:
            errs.append(f'{label}: blocked requests: {self.blocked}')
        for method, rel, _ in self.calls:
            p = urlsplit(rel).path if rel.startswith('/') else rel
            if p in PROHIBITED_PATHS:
                errs.append(f'{label}: prohibited path called: {method} {rel}')
            if self.route_kind == 'archive' and p in HISTORY_FORBIDDEN_PATHS:
                errs.append(f'{label}: forbidden /history path called: {method} {rel}')
        return errs


# ---------------------------------------------------------------------------
# Browser probe scripts
# ---------------------------------------------------------------------------
CONTROLS_AND_LAYOUT_PROBE = r"""() => {
  const isVisible = el => {
    if (!el || el.closest('[hidden]') || el.closest('[inert]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const labelOf = el => (
    el.id || el.getAttribute('aria-label') || el.getAttribute('href') ||
    (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 32) || el.tagName.toLowerCase()
  );
  const planeOf = el => {
    if (el.closest('header.instrument-header')) return 'header';
    if (el.closest('.mobile-review-bar')) return 'mobile-review-bar';
    if (el.closest('.control-action-bar')) return 'control-action-bar';
    return 'flow';
  };

  const rawControls = [...document.querySelectorAll('header a[href], header button, main a.btn, main button, .control-card button, .mobile-review-bar button, .cal-bench button, .cal-bench a.btn, .archive-sidebar button')]
    .filter(el => isVisible(el) && !el.classList.contains('mode-help-btn') && !el.classList.contains('visually-hidden'));

  const boxes = rawControls.map(el => {
    const r = el.getBoundingClientRect();
    return {
      label: labelOf(el),
      plane: planeOf(el),
      tag: el.tagName.toLowerCase(),
      disabled: !!el.disabled,
      x: r.x, y: r.y, right: r.right, bottom: r.bottom,
      w: r.width, h: r.height,
    };
  });

  // Pairwise overlaps within the same stacking plane (avoids false positives where fixed/sticky chrome floats over scrolled flow content)
  const overlaps = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.plane !== b.plane) continue;
      const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      if (ox > 1.5 && oy > 1.5) {
        overlaps.push({ plane: a.plane, a: a.label, b: b.label, ox: +ox.toFixed(1), oy: +oy.toFixed(1) });
      }
    }
  }

  // Touch target size floor: >= 44px on mobile (<= 900px), >= 34px on desktop (> 900px)
  const minTargetH = innerWidth <= 900 ? 44 : 34;
  const smallTargets = boxes
    .filter(b => b.h < minTargetH - 0.5)
    .map(b => ({ label: b.label, w: +b.w.toFixed(1), h: +b.h.toFixed(1), min: minTargetH }));

  // Mobile input font-size floor (>= 16px on <= 900px)
  const inputs = [...document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea')]
    .filter(isVisible)
    .map(el => ({
      label: labelOf(el),
      fontSize: parseFloat(getComputedStyle(el).fontSize),
    }));
  const smallInputs = innerWidth <= 900
    ? inputs.filter(i => i.fontSize < 15.9)
    : [];

  return {
    width: innerWidth,
    height: innerHeight,
    overX: document.documentElement.scrollWidth - innerWidth,
    controlCount: boxes.length,
    overlaps,
    smallTargets,
    smallInputs,
  };
}"""

RUNNING_VISIBILITY_PROBE = r"""async () => {
  const inspect = sel => new Promise(resolve => {
    const el = document.querySelector(sel);
    if (!el) return resolve(null);
    const obs = new IntersectionObserver(([entry]) => {
      obs.disconnect();
      const { x, y, width, height, right, bottom } = entry.boundingClientRect;
      const hit = (u, v) => {
        const t = document.elementFromPoint(x + width * u, y + height * v);
        return !!t && (t === el || el.contains(t));
      };
      resolve({
        x: +x.toFixed(1), y: +y.toFixed(1), width: +width.toFixed(1), height: +height.toFixed(1),
        right: +right.toFixed(1), bottom: +bottom.toFixed(1),
        ratio: +entry.intersectionRatio.toFixed(3),
        clear: hit(0.5, 0.5) && hit(0.5, 0.1) && hit(0.5, 0.9),
      });
    });
    obs.observe(el);
  });
  const [plot, stop] = await Promise.all([inspect('#liveChart'), inspect('#stopBtn')]);
  return { plot, stop };
}"""

PLANNED_SVG_PROBE = r"""() => {
  const stage = document.getElementById('plannedProfileStage');
  const svg = document.querySelector('.planned-slide[aria-hidden="false"] svg');
  const active = svg ? svg.querySelector('.pp-active-trace') : null;
  if (!stage || !svg) return null;
  const sr = stage.getBoundingClientRect();
  const vr = svg.getBoundingClientRect();
  return {
    stageW: +sr.width.toFixed(1),
    stageH: +sr.height.toFixed(1),
    svgW: +vr.width.toFixed(1),
    svgH: +vr.height.toFixed(1),
    inBoundsX: vr.left >= -1 && vr.right <= innerWidth + 1,
    activePathLen: active ? (active.getAttribute('d') || '').length : 0,
  };
}"""

WCAG_RUNTIME_CONTRAST_PROBE = r"""() => {
  function parseColor(str) {
    if (!str || str === 'transparent' || str === 'none') return [0, 0, 0, 0];
    let m = str.match(/^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:\s*[,\/]\s*([0-9.]+%?))?\s*\)$/i);
    if (m) {
      let a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
      return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), a];
    }
    m = str.match(/^color\(srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\)$/i);
    if (m) {
      let a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
      return [parseFloat(m[1]) * 255, parseFloat(m[2]) * 255, parseFloat(m[3]) * 255, a];
    }
    return null;
  }

  function composite(fg, bg) {
    const a = fg[3];
    if (a >= 0.999) return [fg[0], fg[1], fg[2], 1];
    const outA = a + bg[3] * (1 - a);
    if (outA <= 0) return [0, 0, 0, 0];
    return [
      (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
      (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
      (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
      outA,
    ];
  }

  function lum(rgb) {
    const c = rgb.slice(0, 3).map(v => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  function ratio(c1, c2) {
    const l1 = lum(c1), l2 = lum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function effectiveBg(el, includeSelf) {
    const chain = [];
    let cur = includeSelf ? el : el.parentElement;
    while (cur && cur.nodeType === 1) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    chain.reverse();
    let acc = document.documentElement.dataset.theme === 'dark' ? [11, 16, 23, 1] : [245, 247, 250, 1];
    for (const node of chain) {
      const bg = parseColor(getComputedStyle(node).backgroundColor);
      if (bg && bg[3] > 0) acc = composite(bg, acc);
    }
    return acc;
  }

  function effectiveOpacity(el) {
    let op = 1;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      op *= parseFloat(getComputedStyle(cur).opacity || '1');
      cur = cur.parentElement;
    }
    return op;
  }

  function isVisible(el) {
    if (!el || el.closest('[hidden]') || el.closest('[inert]') || el.closest('.visually-hidden')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function isDisabled(el) {
    return !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('button:disabled, [aria-disabled="true"]'));
  }

  function hasDirectText(el) {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent.trim().length > 0) return true;
    }
    return false;
  }

  const labelOf = el => (
    el.id || (typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '') || el.tagName.toLowerCase()
  ) + ':' + (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);

  const textFailures = [];
  let minTextRatio = 999;
  let checkedText = 0;

  // Inspect EVERY visible rendered text-bearing HTML element (headings, body, pills, buttons, KPIs, labels, links, cells)
  const htmlCandidates = document.querySelectorAll('h1, h2, h3, h4, p, li, dt, dd, th, td, label, legend, small, strong, b, span, div, a, button, summary');
  for (const el of htmlCandidates) {
    if (!isVisible(el) || isDisabled(el) || !hasDirectText(el)) continue;
    if (el.closest('svg')) continue;
    const cs = getComputedStyle(el);
    const fgRaw = parseColor(cs.color);
    if (!fgRaw) continue;
    const bg = effectiveBg(el, true);
    const op = effectiveOpacity(el);
    const fg = composite([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * op], bg);
    const cr = ratio(fg, bg);
    const fontSize = parseFloat(cs.fontSize) || 14;
    const fontWeight = parseInt(cs.fontWeight, 10) || 400;
    const isLarge = fontSize >= 24 || (fontWeight >= 700 && fontSize >= 18.66);
    const required = isLarge ? 3.0 : 4.5;
    checkedText += 1;
    if (cr < minTextRatio) minTextRatio = cr;
    if (cr < required - 0.01) {
      textFailures.push({
        el: labelOf(el),
        cr: +cr.toFixed(2),
        required,
        color: cs.color,
        bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
        fontSize: +fontSize.toFixed(1),
        fontWeight,
      });
    }
  }

  // Non-text UI boundary check (WCAG 1.4.11): active controls need >= 3.0:1 via either fill OR border against outer surface
  const borderSelectors = [
    '#themeToggle', '.pt-step-btn', '.pt-flip-btn', '.csel-btn',
    '.btn-secondary', '.btn-exp', '.btn-reset', '.toggle-btn',
    'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])', 'select',
  ].join(',');

  const borderFailures = [];
  let minBoundaryRatio = 999;
  let checkedBoundaries = 0;

  for (const el of document.querySelectorAll(borderSelectors)) {
    if (!isVisible(el) || isDisabled(el)) continue;
    const cs = getComputedStyle(el);
    const outerBg = effectiveBg(el, false);
    const selfBgRaw = parseColor(cs.backgroundColor);
    const selfBg = selfBgRaw && selfBgRaw[3] > 0 ? composite(selfBgRaw, outerBg) : outerBg;
    const fillCr = ratio(selfBg, outerBg);
    const bw = parseFloat(cs.borderTopWidth) || 0;
    const bRaw = bw >= 1 ? parseColor(cs.borderTopColor) : null;
    const borderCr = (bRaw && bRaw[3] > 0) ? ratio(composite(bRaw, outerBg), outerBg) : 1.0;
    const bestCr = Math.max(fillCr, borderCr);
    checkedBoundaries += 1;
    if (bestCr < minBoundaryRatio) minBoundaryRatio = bestCr;
    if (bestCr < 3.0 - 0.01) {
      borderFailures.push({
        el: labelOf(el),
        bestCr: +bestCr.toFixed(2),
        fillCr: +fillCr.toFixed(2),
        borderCr: +borderCr.toFixed(2),
        borderColor: cs.borderTopColor,
      });
    }
  }

  return {
    theme: document.documentElement.dataset.theme,
    checkedText,
    minTextRatio: checkedText ? +minTextRatio.toFixed(2) : null,
    textFailures,
    checkedBoundaries,
    minBoundaryRatio: checkedBoundaries ? +minBoundaryRatio.toFixed(2) : null,
    borderFailures,
  };
}"""

CANVAS_PIXEL_AUDIT_PROBE = r"""(selector) => {
  const el = document.querySelector(selector);
  if (!el || !el.width || !el.height) return { ok: false, reason: 'missing or zero-sized canvas' };
  const chart = typeof Chart !== 'undefined' ? Chart.getChart(el) : null;
  if (!chart || !chart.chartArea) return { ok: false, reason: 'missing Chart.js instance' };
  const area = chart.chartArea;
  const sx = el.width / (el.clientWidth || el.width);
  const sy = el.height / (el.clientHeight || el.height);
  const x0 = Math.max(0, Math.floor(area.left * sx));
  const y0 = Math.max(0, Math.floor(area.top * sy));
  const x1 = Math.min(el.width, Math.ceil(area.right * sx));
  const y1 = Math.min(el.height, Math.ceil(area.bottom * sy));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const data = el.getContext('2d').getImageData(x0, y0, w, h).data;

  const buckets = new Map();
  let opaqueCount = 0;
  let chromaticPixels = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 80) continue;
    opaqueCount += 1;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    buckets.set(key, (buckets.get(key) || 0) + 1);
    if (Math.max(r, g, b) - Math.min(r, g, b) >= 28) chromaticPixels += 1;
  }

  const fullData = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
  const fullBuckets = new Set();
  for (let i = 0; i < fullData.length; i += 4) {
    if (fullData[i + 3] < 120) continue;
    fullBuckets.add(`${fullData[i] >> 4},${fullData[i + 1] >> 4},${fullData[i + 2] >> 4}`);
  }

  return {
    ok: true,
    canvasW: el.width,
    canvasH: el.height,
    areaOpaquePixels: opaqueCount,
    areaChromaticPixels: chromaticPixels,
    areaDistinctBuckets: buckets.size,
    fullDistinctBuckets: fullBuckets.size,
  };
}"""


async def settle(page):
    await page.evaluate('document.fonts.ready')
    await page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))')


async def save_top_shot(page, out, filename):
    await page.evaluate('window.scrollTo(0, 0)')
    await settle(page)
    raw = await page.screenshot(path=out / filename, animations='disabled')
    return {'file': filename, 'sha256': hashlib.sha256(raw).hexdigest()}


async def new_offline_page(browser, trace, width, height, *, theme='light', reduced_motion='reduce'):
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
    )
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(7500)
    page_errors = []
    console_errors = []
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
    return ctx, page, page_errors, console_errors


async def audit_canvas(page, selector, label, failures, *, min_opaque=40, min_chromatic=20, min_colors=2):
    await page.wait_for_function(
        '''(sel) => {
          const el = document.querySelector(sel);
          const c = el && typeof Chart !== 'undefined' ? Chart.getChart(el) : null;
          return !!(c && el.width > 0 && el.height > 0 && c.chartArea);
        }''',
        arg=selector,
    )
    await settle(page)
    res = await page.evaluate(CANVAS_PIXEL_AUDIT_PROBE, selector)
    if not res['ok']:
        failures.append(f'{label}: canvas audit failed: {res}')
    elif res['areaOpaquePixels'] < min_opaque or res['areaChromaticPixels'] < min_chromatic or res['fullDistinctBuckets'] < min_colors:
        failures.append(f'{label}: canvas pixel audit below threshold: {res}')
    return res


def check_layout(layout, label, failures):
    if layout['overX'] != 0:
        failures.append(f'{label}: horizontal overflow overX={layout["overX"]}')
    if layout['overlaps']:
        failures.append(f'{label}: overlapping primary controls: {layout["overlaps"]}')
    if layout['smallTargets']:
        failures.append(f'{label}: touch/desktop targets below size floor: {layout["smallTargets"]}')
    if layout['smallInputs']:
        failures.append(f'{label}: mobile inputs < 16px: {layout["smallInputs"]}')


def check_contrast(audit, label, failures):
    if audit['textFailures']:
        failures.append(f'{label}: WCAG text contrast failures ({len(audit["textFailures"])}): {audit["textFailures"][:8]}')
    if audit['borderFailures']:
        failures.append(f'{label}: WCAG 1.4.11 control boundary failures ({len(audit["borderFailures"])}): {audit["borderFailures"][:8]}')


# ---------------------------------------------------------------------------
# 1. Full 13-viewport matrix + Runtime WCAG Contrast + Painted Canvas Audit
# ---------------------------------------------------------------------------
async def run_viewport_matrix(browser, assets, out, summary, failures):
    matrix = [(w, h, 'light') for w, h in ALL_13_VIEWPORTS] + [
        (w, h, 'dark') for w, h in ALL_13_VIEWPORTS if (w, h) in DARK_CORE_VIEWPORTS
    ]
    summary['matrix'] = {'monitor_setup': {}, 'monitor_running': {}, 'archive': {}, 'calibration': {}}
    summary['contrast'] = {}
    summary['canvas_audit'] = {}

    for w, h, theme in matrix:
        vtag = f'{w}x{h}-{theme}'
        before_fail_count = len(failures)

        # --- Route 1A: / Monitor Setup ---
        t_setup = Phase5Fixtures(assets, route_kind='monitor', running=False)
        ctx, page, pe, ce = await new_offline_page(browser, t_setup, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/')
            await expect(page.locator('html')).to_have_attribute('data-theme', theme)
            await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
            await expect(page.locator('#plannedProfileStage')).to_be_visible()
            await settle(page)

            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay, f'setup-{vtag}', failures)
            svg = await page.evaluate(PLANNED_SVG_PROBE)
            if not (svg and svg['svgW'] >= 180 and svg['svgH'] >= 90 and svg['inBoundsX'] and svg['activePathLen'] > 10):
                failures.append(f'setup-{vtag}: Planned Profile SVG visibility failed: {svg}')
            if (w, h) in CONTRAST_VIEWPORTS:
                ca = await page.evaluate(WCAG_RUNTIME_CONTRAST_PROBE)
                check_contrast(ca, f'setup-{vtag}', failures)
                summary['contrast'][f'monitor-setup-{vtag}'] = {
                    'minTextRatio': ca['minTextRatio'], 'minBoundaryRatio': ca['minBoundaryRatio'],
                    'checkedText': ca['checkedText'], 'checkedBoundaries': ca['checkedBoundaries'],
                }
            if (w, h, theme) == (712, 880, 'light'):
                summary['screenshots'].append(await save_top_shot(page, out, '712x880-monitor-setup-light.png'))
            elif (w, h, theme) == (1366, 768, 'dark'):
                summary['screenshots'].append(await save_top_shot(page, out, '1366x768-monitor-setup-dark.png'))

            failures.extend(t_setup.policy_errors(f'setup-{vtag}', page_errors=pe, console_errors=ce))
            summary['matrix']['monitor_setup'][vtag] = {'overX': lay['overX'], 'svgW': svg['svgW'] if svg else 0, 'svgH': svg['svgH'] if svg else 0}
        finally:
            await ctx.close()

        # --- Route 1B: / Monitor Running ---
        t_run = Phase5Fixtures(assets, route_kind='monitor', running=True)
        ctx, page, pe, ce = await new_offline_page(browser, t_run, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/')
            await expect(page.locator('html')).to_have_attribute('data-theme', theme)
            await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
            await expect(page.locator('#valTime')).to_have_text('00:14')
            await settle(page)

            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay, f'running-{vtag}', failures)
            vis = await page.evaluate(RUNNING_VISIBILITY_PROBE)
            if not (vis['plot'] and vis['plot']['ratio'] >= 0.999 and vis['plot']['clear']):
                failures.append(f'running-{vtag}: main plot not 100% visible/clear: {vis["plot"]}')
            if not (vis['stop'] and vis['stop']['ratio'] >= 0.999 and vis['stop']['clear']):
                failures.append(f'running-{vtag}: Emergency Stop not 100% visible/clear: {vis["stop"]}')
            c_live = await audit_canvas(page, '#liveChart', f'running-liveChart-{vtag}', failures, min_colors=3)

            if (w, h) in CONTRAST_VIEWPORTS:
                ca = await page.evaluate(WCAG_RUNTIME_CONTRAST_PROBE)
                check_contrast(ca, f'running-{vtag}', failures)
                summary['contrast'][f'monitor-running-{vtag}'] = {
                    'minTextRatio': ca['minTextRatio'], 'minBoundaryRatio': ca['minBoundaryRatio'],
                    'checkedText': ca['checkedText'], 'checkedBoundaries': ca['checkedBoundaries'],
                }
                await page.locator('[data-view="both"]').click()
                await expect(page.locator('#luxChart')).to_be_visible()
                c_lux = await audit_canvas(page, '#luxChart', f'running-luxChart-{vtag}', failures, min_colors=2)
                summary['canvas_audit'][f'monitor-{vtag}'] = {'liveChart': c_live, 'luxChart': c_lux}
                await page.locator('[data-view="temperature"]').click()

            if (w, h, theme) == (712, 880, 'dark'):
                summary['screenshots'].append(await save_top_shot(page, out, '712x880-monitor-running-dark.png'))
            elif (w, h, theme) == (360, 640, 'light'):
                summary['screenshots'].append(await save_top_shot(page, out, '360x640-monitor-running-light.png'))

            failures.extend(t_run.policy_errors(f'running-{vtag}', page_errors=pe, console_errors=ce))
            summary['matrix']['monitor_running'][vtag] = {
                'overX': lay['overX'],
                'plotRatio': vis['plot']['ratio'] if vis['plot'] else 0,
                'stopRatio': vis['stop']['ratio'] if vis['stop'] else 0,
            }
        finally:
            await ctx.close()

        # --- Route 2: /history Data Archive ---
        t_arch = Phase5Fixtures(assets, route_kind='archive')
        ctx, page, pe, ce = await new_offline_page(browser, t_arch, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/history')
            await expect(page.locator('html')).to_have_attribute('data-theme', theme)
            await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
            await expect(page.locator('#sampleList')).to_contain_text('AuNP-050mM')
            await settle(page)

            lay_list = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay_list, f'archive-list-{vtag}', failures)
            if (w, h, theme) == (712, 880, 'light'):
                summary['screenshots'].append(await save_top_shot(page, out, '712x880-archive-light.png'))

            await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
            await expect(page.locator('#analysisBtn')).to_be_enabled()
            await page.locator('#analysisBtn').click()
            c_arch = await audit_canvas(page, '#analysisChart', f'archive-expanded-{vtag}', failures, min_colors=3)
            lay_detail = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay_detail, f'archive-detail-{vtag}', failures)

            if (w, h, theme) == (412, 915, 'dark'):
                summary['screenshots'].append(await save_top_shot(page, out, '412x915-archive-dark.png'))

            if (w, h) in CONTRAST_VIEWPORTS:
                ca = await page.evaluate(WCAG_RUNTIME_CONTRAST_PROBE)
                check_contrast(ca, f'archive-{vtag}', failures)
                summary['contrast'][f'archive-{vtag}'] = {
                    'minTextRatio': ca['minTextRatio'], 'minBoundaryRatio': ca['minBoundaryRatio'],
                    'checkedText': ca['checkedText'], 'checkedBoundaries': ca['checkedBoundaries'],
                }
                await page.locator('#btnSensor').click()
                c_scatter = await audit_canvas(page, '#analysisChart', f'archive-scatter-{vtag}', failures, min_opaque=20, min_chromatic=10, min_colors=2)
                summary['canvas_audit'][f'archive-{vtag}'] = {'expanded': c_arch, 'scatter': c_scatter}

            failures.extend(t_arch.policy_errors(f'archive-{vtag}', page_errors=pe, console_errors=ce))
            summary['matrix']['archive'][vtag] = {'overX_list': lay_list['overX'], 'overX_detail': lay_detail['overX']}
        finally:
            await ctx.close()

        # --- Route 3: /static/calibration.html Lux Calibration ---
        t_cal = Phase5Fixtures(assets, route_kind='calibration', lux_series=[800, 1200, 1650, 2100, 2500])
        ctx, page, pe, ce = await new_offline_page(browser, t_cal, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/static/calibration.html')
            await expect(page.locator('html')).to_have_attribute('data-theme', theme)
            await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
            await expect(page.locator('#btnBare')).to_be_enabled()
            for _ in range(4):
                await page.evaluate('refreshLux(false)')
            await settle(page)

            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay, f'calib-{vtag}', failures)
            c_cal = await audit_canvas(page, '#calibChart', f'calibChart-{vtag}', failures, min_opaque=25, min_chromatic=15, min_colors=2)

            if (w, h) in CONTRAST_VIEWPORTS:
                ca = await page.evaluate(WCAG_RUNTIME_CONTRAST_PROBE)
                check_contrast(ca, f'calib-{vtag}', failures)
                summary['contrast'][f'calibration-{vtag}'] = {
                    'minTextRatio': ca['minTextRatio'], 'minBoundaryRatio': ca['minBoundaryRatio'],
                    'checkedText': ca['checkedText'], 'checkedBoundaries': ca['checkedBoundaries'],
                }
                summary['canvas_audit'][f'calibration-{vtag}'] = {'calibChart': c_cal}

            if (w, h, theme) == (712, 880, 'dark'):
                summary['screenshots'].append(await save_top_shot(page, out, '712x880-calib-dark.png'))

            failures.extend(t_cal.policy_errors(f'calib-{vtag}', page_errors=pe, console_errors=ce))
            summary['matrix']['calibration'][vtag] = {'overX': lay['overX']}
        finally:
            await ctx.close()

        delta = len(failures) - before_fail_count
        print(f'{"PASS" if delta == 0 else "FAIL"} matrix {vtag} (new_failures={delta})', flush=True)


# ---------------------------------------------------------------------------
# 2. Stress: Long IDs & extreme names across all 3 routes
# ---------------------------------------------------------------------------
async def run_long_id_stress(browser, assets, out, summary, failures):
    before = len(failures)
    for w, h in [(1440, 900), (390, 844)]:
        tag = f'longid-monitor-{w}x{h}'
        trace = Phase5Fixtures(assets, route_kind='monitor', running=False, experiments=LONG_EXPERIMENTS, run_data=LONG_RUN_DATA)
        ctx, page, pe, ce = await new_offline_page(browser, trace, w, h, theme='light')
        try:
            await page.goto(ORIGIN + '/')
            await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
            await page.locator('#operatorName').fill(LONG_OPERATOR_NAME)
            await page.locator('#sampleName').fill(LONG_SAMPLE_ID)
            await settle(page)
            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay, tag + '-setup', failures)

            review_btn = '#mobileReviewBtn' if w <= 600 else '#reviewStartBtn'
            await page.locator(review_btn).click()
            await expect(page.locator('#reviewModal')).to_be_visible()
            await expect(page.locator('#reviewDetails')).to_contain_text(LONG_SAMPLE_ID)
            over_modal = await page.evaluate('document.documentElement.scrollWidth - innerWidth')
            if over_modal != 0:
                failures.append(f'{tag}-review: overX={over_modal}')

            await page.locator('#confirmReview').click()
            await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
            await settle(page)
            lay_run = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay_run, tag + '-running', failures)
            if not (len(trace.start_posts) == 1 and trace.start_posts[0]['body']['sample_name'] == LONG_SAMPLE_ID):
                failures.append(f'{tag}: unexpected start POSTs: {trace.start_posts}')
            failures.extend(trace.policy_errors(tag, page_errors=pe, console_errors=ce))
        finally:
            await ctx.close()

    for w, h, theme in [(1440, 900, 'dark'), (390, 844, 'light')]:
        tag = f'longid-archive-{w}x{h}-{theme}'
        trace = Phase5Fixtures(assets, route_kind='archive', experiments=LONG_EXPERIMENTS, run_data=LONG_RUN_DATA)
        ctx, page, pe, ce = await new_offline_page(browser, trace, w, h, theme=theme)
        try:
            await page.goto(ORIGIN + '/history')
            await expect(page.locator('#sampleList')).to_contain_text(LONG_SAMPLE_ID)
            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay, tag + '-list', failures)

            await page.get_by_role('checkbox', name=f'Select {LONG_SAMPLE_ID}').check()
            await page.locator('#analysisBtn').click()
            await audit_canvas(page, '#analysisChart', tag + '-single', failures, min_colors=3)
            lay_single = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            check_layout(lay_single, tag + '-single', failures)

            if w == 1440 and theme == 'dark':
                await page.get_by_role('checkbox', name=f'Select {LONG_SAMPLE_ID_B}').check()
                await page.locator('#compareBtn').click()
                await expect(page.locator('#compareStatsBox')).to_be_visible()
                await settle(page)
                lay_cmp = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
                check_layout(lay_cmp, tag + '-compare', failures)
                summary['screenshots'].append(await save_top_shot(page, out, '1440x900-archive-longid-dark.png'))

            failures.extend(trace.policy_errors(tag, page_errors=pe, console_errors=ce))
        finally:
            await ctx.close()

    t_cal = Phase5Fixtures(assets, route_kind='calibration')
    ctx, page, pe, ce = await new_offline_page(browser, t_cal, 390, 844, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
        check_layout(lay, 'longid-calib-390x844', failures)
        failures.extend(t_cal.policy_errors('longid-calib', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    ok = len(failures) == before
    summary['scenarios']['long_ids'] = 'PASS' if ok else 'FAIL'
    print(f'{"PASS" if ok else "FAIL"} stress long_ids (new_failures={len(failures) - before})', flush=True)


# ---------------------------------------------------------------------------
# 3. Stress: Empty data & 250ms slow polls across all 3 routes
# ---------------------------------------------------------------------------
async def run_empty_and_slow_polls(browser, assets, summary, failures):
    before = len(failures)
    t_mon = Phase5Fixtures(assets, route_kind='monitor', running=True, empty_running_samples=True, delay_ms=250)
    ctx, page, pe, ce = await new_offline_page(browser, t_mon, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
        await expect(page.locator('#monitoringEmpty')).to_be_visible()
        await expect(page.locator('#monitoringEmptyTitle')).to_contain_text('Waiting for first')
        await expect(page.locator('#stopBtn')).to_be_visible()
        await expect(page.locator('#stopBtn')).to_be_enabled()
        lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
        check_layout(lay, 'empty-slow-monitor', failures)
        failures.extend(t_mon.policy_errors('empty-slow-monitor', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_arch = Phase5Fixtures(assets, route_kind='archive', experiments=[], delay_ms=250)
    ctx, page, pe, ce = await new_offline_page(browser, t_arch, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/history')
        await expect(page.locator('#archiveStatus')).to_have_text('Archive empty')
        await expect(page.locator('#archiveEmptyState')).to_be_visible()
        await expect(page.locator('#analysisBtn')).to_be_disabled()
        await expect(page.locator('#compareBtn')).to_be_disabled()
        await expect(page.locator('#csvBtn')).to_be_disabled()
        failures.extend(t_arch.policy_errors('empty-slow-archive', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_cal = Phase5Fixtures(assets, route_kind='calibration', config={}, delay_ms=250)
    ctx, page, pe, ce = await new_offline_page(browser, t_cal, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#lastCalibrated')).to_have_text('Not yet calibrated.')
        await expect(page.locator('#refCalStatus')).to_have_text('Uncalibrated')
        await expect(page.locator('#refFactor')).to_have_text('—')
        await expect(page.locator('#refMaxLux')).to_have_text('—')
        failures.extend(t_cal.policy_errors('empty-slow-calib', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    ok = len(failures) == before
    summary['scenarios']['empty_and_slow_polls'] = 'PASS' if ok else 'FAIL'
    print(f'{"PASS" if ok else "FAIL"} stress empty_and_slow_polls (new_failures={len(failures) - before})', flush=True)


# ---------------------------------------------------------------------------
# 4. Stress: prefers-reduced-motion: reduce across all 3 routes
# ---------------------------------------------------------------------------
async def run_reduced_motion_audit(browser, assets, summary, failures):
    before = len(failures)
    t_mon = Phase5Fixtures(assets, route_kind='monitor')
    ctx, page, pe, ce = await new_offline_page(browser, t_mon, 1440, 900, theme='light', reduced_motion='reduce')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        if await page.evaluate('document.documentElement.classList.contains("pt-wipe-to-light")'):
            failures.append('reduced-motion-monitor: pt-wipe-to-light active on Light->Dark')
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'light')
        if await page.evaluate('document.documentElement.classList.contains("pt-wipe-to-light")'):
            failures.append('reduced-motion-monitor: pt-wipe-to-light leaked on Dark->Light')

        await page.locator('#tabFixed').click()
        await expect(page.locator('#modeCarouselTrack')).to_have_attribute('data-mode-index', '1')
        dur = await page.evaluate('getComputedStyle(document.getElementById("modeActiveThumb")).transitionDuration')
        if dur != '0s':
            failures.append(f'reduced-motion-monitor: #modeActiveThumb transitionDuration={dur} (expected 0s)')
        await page.locator('#tabPlateau').click()
        await expect(page.locator('#modeCarouselTrack')).to_have_attribute('data-mode-index', '2')
        failures.extend(t_mon.policy_errors('reduced-motion-monitor', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_arch = Phase5Fixtures(assets, route_kind='archive')
    ctx, page, pe, ce = await new_offline_page(browser, t_arch, 1440, 900, theme='light', reduced_motion='reduce')
    try:
        await page.goto(ORIGIN + '/history')
        await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        if await page.evaluate('document.documentElement.classList.contains("pt-wipe-to-light")'):
            failures.append('reduced-motion-archive: pt-wipe-to-light leaked')
        failures.extend(t_arch.policy_errors('reduced-motion-archive', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_cal = Phase5Fixtures(assets, route_kind='calibration')
    ctx, page, pe, ce = await new_offline_page(browser, t_cal, 1440, 900, theme='light', reduced_motion='reduce')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        dur = await page.evaluate('getComputedStyle(document.getElementById("calActiveThumb")).transitionDuration')
        if dur != '0s':
            failures.append(f'reduced-motion-calib: #calActiveThumb transitionDuration={dur} (expected 0s)')
        await page.locator('#btnBare').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '2')
        if not (len(t_cal.cal_posts) == 1 and t_cal.cal_posts[0]['phase'] == 'bare'):
            failures.append(f'reduced-motion-calib: unexpected cal posts: {t_cal.cal_posts}')
        failures.extend(t_cal.policy_errors('reduced-motion-calib', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    ok = len(failures) == before
    summary['scenarios']['reduced_motion'] = 'PASS' if ok else 'FAIL'
    print(f'{"PASS" if ok else "FAIL"} stress reduced_motion (new_failures={len(failures) - before})', flush=True)


# ---------------------------------------------------------------------------
# 5. Keyboard-only navigation & modal focus isolation across all 3 routes
# ---------------------------------------------------------------------------
async def run_keyboard_and_focus_audit(browser, assets, summary, failures):
    before = len(failures)
    t_mon = Phase5Fixtures(assets, route_kind='monitor')
    ctx, page, pe, ce = await new_offline_page(browser, t_mon, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')

        await page.keyboard.press('Tab')
        await expect(page.locator('nav a').first).to_be_focused()
        if not await page.evaluate('parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2'):
            failures.append('kb-monitor: nav focus outline < 2px')

        await page.locator('#tabNormal').focus()
        await page.keyboard.press('ArrowRight')
        await expect(page.locator('#tabFixed')).to_be_focused()
        if not await page.evaluate('document.getElementById("panelNormal").inert === true && document.getElementById("panelFixed").inert === false && document.getElementById("panelPlateau").inert === true'):
            failures.append('kb-monitor: panel inert mismatch on Fixed')
        await page.keyboard.press('ArrowRight')
        await expect(page.locator('#tabPlateau')).to_be_focused()
        if not await page.evaluate('document.getElementById("panelPlateau").inert === false && document.getElementById("panelFixed").inert === true'):
            failures.append('kb-monitor: panel inert mismatch on Plateau')
        await page.keyboard.press('ArrowLeft')
        await expect(page.locator('#tabFixed')).to_be_focused()
        for _ in range(5):
            await page.keyboard.press('Tab')
            if await page.evaluate('!!(document.activeElement && document.activeElement.closest("[inert]"))'):
                failures.append('kb-monitor: Tab entered inert carousel slide')

        await page.locator('#tabNormal').click()
        await page.locator('#sampleName').fill('KB-Sample')
        await page.locator('#reviewStartBtn').focus()
        await page.keyboard.press('Enter')
        await expect(page.locator('#reviewModal')).to_be_visible()
        await expect(page.locator('#confirmReview')).to_be_focused()
        if not await page.evaluate('document.querySelector(".page-shell").inert === true && document.querySelector(".page-shell").getAttribute("aria-hidden") === "true"'):
            failures.append('kb-monitor: reviewModal missing .page-shell inert isolation')
        for _ in range(4):
            await page.keyboard.press('Tab')
            if not await page.evaluate('document.getElementById("reviewModal").contains(document.activeElement)'):
                failures.append('kb-monitor: reviewModal Tab escaped modal')
        await page.keyboard.press('Escape')
        await expect(page.locator('#reviewModal')).to_be_hidden()
        await expect(page.locator('#reviewStartBtn')).to_be_focused()

        await page.locator('#calUtilityLink').focus()
        await page.keyboard.press('Enter')
        await expect(page.locator('#calWizardModal')).to_be_visible()
        if not await page.evaluate('document.querySelector(".page-shell").inert === true'):
            failures.append('kb-monitor: calWizardModal missing .page-shell inert isolation')
        for _ in range(5):
            await page.keyboard.press('Tab')
            if not await page.evaluate('document.getElementById("calWizardModal").contains(document.activeElement)'):
                failures.append('kb-monitor: calWizardModal Tab escaped modal')
        await page.keyboard.press('Escape')
        await expect(page.locator('#calWizardModal')).to_be_hidden()
        failures.extend(t_mon.policy_errors('kb-monitor-setup', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_run = Phase5Fixtures(assets, route_kind='monitor', running=True)
    ctx, page, pe, ce = await new_offline_page(browser, t_run, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
        await page.locator('#stopBtn').focus()
        await page.keyboard.press('Enter')
        await expect(page.locator('#stopModal')).to_be_visible()
        await expect(page.locator('#confirmStop')).to_be_focused()
        if not await page.evaluate('document.querySelector(".page-shell").inert === true'):
            failures.append('kb-monitor-stop: stopModal missing .page-shell inert isolation')
        for _ in range(4):
            await page.keyboard.press('Tab')
            if not await page.evaluate('document.getElementById("stopModal").contains(document.activeElement)'):
                failures.append('kb-monitor-stop: stopModal Tab escaped modal')
        await page.keyboard.press('Escape')
        await expect(page.locator('#stopModal')).to_be_hidden()
        await expect(page.locator('#stopBtn')).to_be_focused()
        failures.extend(t_run.policy_errors('kb-monitor-stop', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_arch = Phase5Fixtures(assets, route_kind='archive')
    ctx, page, pe, ce = await new_offline_page(browser, t_arch, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/history')
        await expect(page.locator('#sampleList')).to_contain_text('AuNP-050mM')
        await page.locator('#searchBox').focus()
        await page.keyboard.type('AuNP')
        chk = page.get_by_role('checkbox', name='Select AuNP-050mM')
        await chk.focus()
        await page.keyboard.press('Space')
        await expect(chk).to_be_checked()
        await page.locator('#analysisBtn').focus()
        await page.keyboard.press('Enter')
        await audit_canvas(page, '#analysisChart', 'kb-archive-chart', failures, min_colors=3)
        await page.locator('#btnOverlay').focus()
        await page.keyboard.press('Enter')
        await expect(page.locator('#btnOverlay')).to_have_attribute('aria-pressed', 'true')
        failures.extend(t_arch.policy_errors('kb-archive', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_cal = Phase5Fixtures(assets, route_kind='calibration')
    ctx, page, pe, ce = await new_offline_page(browser, t_cal, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await page.locator('#btnBare').focus()
        if not await page.evaluate('parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2'):
            failures.append('kb-calib: #btnBare focus outline < 2px')
        await page.keyboard.press('Enter')
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '2')
        if not (len(t_cal.cal_posts) == 1 and t_cal.cal_posts[0]['phase'] == 'bare'):
            failures.append(f'kb-calib: unexpected cal posts: {t_cal.cal_posts}')
        failures.extend(t_cal.policy_errors('kb-calib', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    ok = len(failures) == before
    summary['scenarios']['keyboard_and_focus_isolation'] = 'PASS' if ok else 'FAIL'
    print(f'{"PASS" if ok else "FAIL"} stress keyboard_and_focus_isolation (new_failures={len(failures) - before})', flush=True)


# ---------------------------------------------------------------------------
# 6. Text zoom (125% root font size) & simulated mobile virtual keyboard (390x480)
# ---------------------------------------------------------------------------
async def run_zoom_and_vkbd_stress(browser, assets, out, summary, failures):
    before_z = len(failures)
    zoom_cases = [
        ('monitor-running-longid', '/', True, 1440, 900, True),
        ('monitor-setup', '/', False, 1440, 900, False),
        ('monitor-setup-mobile', '/', False, 390, 844, False),
        ('monitor-running-mobile', '/', True, 390, 844, False),
        ('archive', '/history', False, 1440, 900, False),
        ('archive-mobile', '/history', False, 390, 844, False),
        ('calibration', '/static/calibration.html', False, 1440, 900, False),
        ('calibration-mobile', '/static/calibration.html', False, 390, 844, False),
    ]
    for name, path, running, w, h, save_longid_shot in zoom_cases:
        kind = 'archive' if path == '/history' else ('calibration' if 'calibration' in path else 'monitor')
        trace = Phase5Fixtures(
            assets,
            route_kind=kind,
            running=running,
            sample_name=LONG_SAMPLE_ID if save_longid_shot else 'Zoom-Sample',
            operator_name=LONG_OPERATOR_NAME if save_longid_shot else 'Gerald',
        )
        ctx, page, pe, ce = await new_offline_page(browser, trace, w, h, theme='light')
        try:
            await page.goto(ORIGIN + path)
            if kind == 'archive':
                await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
            elif running:
                await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
            else:
                await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')

            await page.evaluate('document.documentElement.style.fontSize = "125%"')
            await settle(page)

            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            if lay['overX'] != 0:
                failures.append(f'zoom125-{name}: horizontal overflow overX={lay["overX"]}')
            if lay['overlaps']:
                failures.append(f'zoom125-{name}: overlapping buttons under 125% zoom: {lay["overlaps"]}')

            if running:
                await expect(page.locator('#stopBtn')).to_be_visible()
                await expect(page.locator('#stopBtn')).to_be_enabled()
                await page.locator('#stopBtn').scroll_into_view_if_needed()
                box = await page.locator('#stopBtn').bounding_box()
                if not (box and box['height'] >= 44 and box['width'] >= 100):
                    failures.append(f'zoom125-{name}: Stop unreachable: {box}')
            elif kind == 'monitor':
                btn = page.locator('#mobileReviewBtn' if w <= 600 else '#reviewStartBtn')
                await btn.scroll_into_view_if_needed()
                await expect(btn).to_be_visible()
            elif kind == 'calibration':
                await page.locator('#btnBare').scroll_into_view_if_needed()
                await expect(page.locator('#btnBare')).to_be_visible()

            if save_longid_shot:
                summary['screenshots'].append(await save_top_shot(page, out, '1440x900-longid-zoom-light.png'))

            failures.extend(trace.policy_errors(f'zoom125-{name}', page_errors=pe, console_errors=ce))
        finally:
            await ctx.close()

    ok_z = len(failures) == before_z
    summary['scenarios']['text_zoom_125'] = 'PASS' if ok_z else 'FAIL'

    before_v = len(failures)
    vkbd_cases = [
        ('monitor-setup', '/', False),
        ('monitor-running', '/', True),
        ('archive', '/history', False),
        ('calibration', '/static/calibration.html', False),
    ]
    for name, path, running in vkbd_cases:
        kind = 'archive' if path == '/history' else ('calibration' if 'calibration' in path else 'monitor')
        trace = Phase5Fixtures(assets, route_kind=kind, running=running)
        ctx, page, pe, ce = await new_offline_page(browser, trace, 390, 480, theme='light')
        try:
            await page.goto(ORIGIN + path)
            if kind == 'archive':
                await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
                await page.locator('#searchBox').focus()
            elif running:
                await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
            elif kind == 'monitor':
                await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
                await page.locator('#sampleName').focus()
            else:
                await expect(page.locator('#btnBare')).to_be_enabled()
            await settle(page)

            lay = await page.evaluate(CONTROLS_AND_LAYOUT_PROBE)
            if lay['overX'] != 0:
                failures.append(f'vkbd-{name}: overX={lay["overX"]}')
            if lay['overlaps']:
                failures.append(f'vkbd-{name}: overlapping controls: {lay["overlaps"]}')
            if lay['smallInputs']:
                failures.append(f'vkbd-{name}: mobile inputs < 16px: {lay["smallInputs"]}')

            if name == 'monitor-setup':
                summary['screenshots'].append(await save_top_shot(page, out, '390x480-vkbd-setup-light.png'))
                await page.locator('#mobileReviewBtn').scroll_into_view_if_needed()
                await expect(page.locator('#mobileReviewBtn')).to_be_visible()
            elif name == 'monitor-running':
                await page.locator('#stopBtn').scroll_into_view_if_needed()
                await expect(page.locator('#stopBtn')).to_be_visible()
                await expect(page.locator('#stopBtn')).to_be_enabled()
            elif name == 'archive':
                await page.locator('#analysisBtn').scroll_into_view_if_needed()
                await expect(page.locator('#analysisBtn')).to_be_visible()
            else:
                await page.locator('#btnBare').scroll_into_view_if_needed()
                await expect(page.locator('#btnBare')).to_be_visible()

            failures.extend(trace.policy_errors(f'vkbd-{name}', page_errors=pe, console_errors=ce))
        finally:
            await ctx.close()

    ok_v = len(failures) == before_v
    summary['scenarios']['virtual_keyboard_390x480'] = 'PASS' if ok_v else 'FAIL'
    print(f'{"PASS" if ok_z and ok_v else "FAIL"} stress text_zoom_125 & virtual_keyboard_390x480 (zoom_fails={len(failures) - before_z - (len(failures) - before_v)}, vkbd_fails={len(failures) - before_v})', flush=True)


# ---------------------------------------------------------------------------
# 7. Strict mutation & network policy verification (Start, Stop, Calibration)
# ---------------------------------------------------------------------------
async def run_mutation_policy_audit(browser, assets, summary, failures):
    before = len(failures)
    t_mon = Phase5Fixtures(assets, route_kind='monitor', running=False)
    ctx, page, pe, ce = await new_offline_page(browser, t_mon, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/')
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await page.locator('#sampleName').fill('Policy-Check-Run')
        await page.locator('#reviewStartBtn').click()
        await expect(page.locator('#reviewModal')).to_be_visible()
        await page.locator('#confirmReview').click()
        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
        if len(t_mon.start_posts) != 1:
            failures.append(f'mutation-monitor: expected 1 start POST, got {len(t_mon.start_posts)}')
        else:
            start_req = t_mon.start_posts[0]
            if start_req['url'] != '/api/start_experiment' or start_req['method'] != 'POST' or start_req['body'].get('sample_name') != 'Policy-Check-Run' or start_req['body'].get('illumination_mode') != 'TARGET_LUX' or 'mode' in start_req['body']:
                failures.append(f'mutation-monitor: bad start payload: {start_req}')

        await page.locator('#stopBtn').click()
        await expect(page.locator('#stopModal')).to_be_visible()
        await page.locator('#confirmStop').click()
        await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'ABORTED')
        if len(t_mon.stop_posts) != 1 or t_mon.stop_posts[0]['url'] != '/api/stop_experiment':
            failures.append(f'mutation-monitor: unexpected stop posts: {t_mon.stop_posts}')
        failures.extend(t_mon.policy_errors('mutation-monitor', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    t_cal = Phase5Fixtures(assets, route_kind='calibration')
    ctx, page, pe, ce = await new_offline_page(browser, t_cal, 1440, 900, theme='light')
    try:
        await page.goto(ORIGIN + '/static/calibration.html')
        await expect(page.locator('#btnBare')).to_be_enabled()
        await page.locator('#btnBare').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '2')
        await page.locator('#btnTape').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '3')
        await page.locator('#btnFull').click()
        await expect(page.locator('#calStepper')).to_have_attribute('data-step', '4')
        await expect(page.locator('#resMax')).to_have_text('74400 lx')

        expected_cal = [
            '/api/calibrate_tape?phase=bare',
            '/api/calibrate_tape?phase=tape',
            '/api/calibrate_tape?phase=full',
        ]
        if [p['url'] for p in t_cal.cal_posts] != expected_cal:
            failures.append(f'mutation-calib: unexpected cal posts: {t_cal.cal_posts}')
        all_posts = [c for c in t_cal.calls if c[0] == 'POST']
        if len(all_posts) != 3:
            failures.append(f'mutation-calib: expected 3 POSTs (0 extra save POSTs), got {all_posts}')
        failures.extend(t_cal.policy_errors('mutation-calib', page_errors=pe, console_errors=ce))
    finally:
        await ctx.close()

    summary['network_policy'] = {
        'start_posts': len(t_mon.start_posts),
        'stop_posts': len(t_mon.stop_posts),
        'calibration_posts': [p['url'] for p in t_cal.cal_posts],
        'prohibited_calls': 0,
        'history_forbidden_calls': 0,
        'blocked_requests': 0,
    }
    ok = len(failures) == before
    summary['scenarios']['mutation_and_network_policy'] = 'PASS' if ok else 'FAIL'
    print(f'{"PASS" if ok else "FAIL"} strict mutation & network policy audit (new_failures={len(failures) - before})', flush=True)


async def main(out):
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()
    failures = []
    summary = {
        'viewports_light': [f'{w}x{h}' for w, h in ALL_13_VIEWPORTS],
        'viewports_dark': [f'{w}x{h}' for w, h in sorted(DARK_CORE_VIEWPORTS)],
        'matrix': {},
        'contrast': {},
        'canvas_audit': {},
        'scenarios': {},
        'network_policy': {},
        'screenshots': [],
        'failures': failures,
    }

    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            await run_viewport_matrix(browser, assets, out, summary, failures)
            await run_long_id_stress(browser, assets, out, summary, failures)
            await run_empty_and_slow_polls(browser, assets, summary, failures)
            await run_reduced_motion_audit(browser, assets, summary, failures)
            await run_keyboard_and_focus_audit(browser, assets, summary, failures)
            await run_zoom_and_vkbd_stress(browser, assets, out, summary, failures)
            await run_mutation_policy_audit(browser, assets, summary, failures)
        finally:
            await browser.close()

    expected_shots = [
        '712x880-monitor-setup-light.png',
        '712x880-monitor-running-dark.png',
        '712x880-archive-light.png',
        '712x880-calib-dark.png',
        '360x640-monitor-running-light.png',
        '412x915-archive-dark.png',
        '1366x768-monitor-setup-dark.png',
        '1440x900-longid-zoom-light.png',
        '390x480-vkbd-setup-light.png',
        '1440x900-archive-longid-dark.png',
    ]
    missing = [name for name in expected_shots if not (out / name).is_file()]
    if missing:
        failures.append(f'Missing expected Phase 5 screenshots: {missing}')

    text_mins = [v['minTextRatio'] for v in summary['contrast'].values() if v['minTextRatio'] is not None]
    bnd_mins = [v['minBoundaryRatio'] for v in summary['contrast'].values() if v['minBoundaryRatio'] is not None]
    summary['min_contrast_text_global'] = min(text_mins) if text_mins else None
    summary['min_contrast_boundary_global'] = min(bnd_mins) if bnd_mins else None

    (out / 'phase5-summary.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')

    if failures:
        print(f'\nPHASE 5 INTEGRATED VERIFICATION FAILED ({len(failures)} findings):', flush=True)
        for idx, item in enumerate(failures, start=1):
            print(f'  [{idx}] {item}', flush=True)
        raise SystemExit(1)

    print(
        f'PHASE 5 INTEGRATED VERIFICATION PASS: '
        f'{len(summary["matrix"]["monitor_setup"])}x4 viewport/theme checks, '
        f'{len(summary["contrast"])} runtime WCAG audits (min text {summary["min_contrast_text_global"]}:1, '
        f'min boundary {summary["min_contrast_boundary_global"]}:1), '
        f'{len(summary["scenarios"])} stress scenarios, '
        f'{len(expected_shots)} screenshots saved',
        flush=True,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(main(parser.parse_args().out))
