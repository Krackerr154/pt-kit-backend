"""Capture the original UI against deterministic, synthetic PT-Kit responses.

No live host, port or database. See tests/PTKIT_BASELINE.md for setup.
"""

import argparse
import asyncio
import csv
import hashlib
import io
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets, static_response
else:
    from ptkit_fixtures import load_assets, static_response

ORIGIN = 'http://ptkit-baseline.test'
VIEWPORTS = [(1440, 900), (1366, 768), (390, 844)]
ARCHIVE = {'id': 41, 'operator_name': 'QA', 'sample_name': 'Fixture 41',
           'mode': 'NORMAL_CYCLIC', 'status': 'COMPLETED', 'started_at': '2026-01-05T09:00:00Z',
           'illumination_mode': 'TARGET_LUX', 'target_lux': 1200}
SAMPLES = [{'total_time': i, 'phase_time': i, 'cycle_num': 1, 'state_label': 'HEATING',
            'ir_temp': 24 + i / 2, 'tc_temp': 23 + i / 4, 'current_lux': 1200 + i,
            'mode': ARCHIVE['mode']} for i in range(13)]
CONFIG = {'max_hardware_lux': 25000, 'lux_attenuation_factor': 1.5, 'cal_timestamp': 1767603600}


def telemetry(running):
    experiment = dict(ARCHIVE, id=42, status='WAITING', cycles=2, duration=60,
                      sample_name='Fixture 42', max_temp=90) if running else None
    samples = [dict(row, state_code=2) for row in SAMPLES] if running else [
        dict(SAMPLES[0], state_code=0, state_label='IDLE', cycle_num=0)]
    return {'active_experiment': experiment, 'recent_data': samples,
            'device': {'connected': True, 'age_seconds': 0.25, 'last_seen_at': 1767603600}}


def export_csv():
    fields = ('total_time phase_time cycle_num state_label ir_temp tc_temp current_lux recorded_at '
              'mode control_temp temp_setpoint temp_error lamp_pwm hold_wall_elapsed_s '
              'hold_qualified_elapsed_s qualified detected_plateau_temp illumination_mode target_lux')
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(['TotalTime', 'PhaseTime', 'Cycle', 'State', 'IR_Temp', 'TC_Temp', 'Lux',
                     'Recorded At', 'Mode', 'ControlTemp', 'TempSetpoint', 'TempError', 'LampPWM',
                     'HoldWallElapsedS', 'HoldQualifiedElapsedS', 'Qualified', 'DetectedPlateauTemp',
                     'IlluminationMode', 'TargetLux'])
    for row in SAMPLES:
        record = {**ARCHIVE, **row, 'recorded_at': f"2026-01-05T09:00:{row['total_time']:02}Z"}
        writer.writerow([record.get(k) for k in fields.split()])
    return output.getvalue()


class Fixtures:
    def __init__(self, assets, case):
        self.assets = assets
        self.calls, self.blocked = [], []
        self.case = case

    def reply(self, method, url):
        if method == 'GET' and url in self.assets:
            return self.assets[url]
        if not url.startswith(ORIGIN + '/'):
            return None
        path = url[len(ORIGIN):]
        if method == 'POST' and path == '/api/start_experiment' and self.case == 'rejected':
            return {'status': 409, 'json': {'detail': 'ESP32 not ready (fixture)'}}
        if method != 'GET':
            return None
        local = static_response(path)
        if local:
            return local
        if self.case == 'archive-error' and path == '/api/experiments':
            return {'status': 503, 'json': {'detail': 'Archive unavailable (fixture)'}}
        if path == '/api/export/41':
            return {'body': export_csv(), 'content_type': 'text/csv',
                    'headers': {'Content-Disposition': 'attachment; filename=Fixture_41_QA.csv'}}
        replies = {'/api/current_status': telemetry(self.case == 'running'),
                   '/api/experiments': [ARCHIVE], '/api/experiment/41': SAMPLES,
                   '/api/archive/count': {'count': 1}, '/api/get_config': CONFIG}
        if path in replies:
            return {'json': replies[path]}
        return None

    async def route(self, route):
        request = route.request
        reply = self.reply(request.method, request.url)
        if reply is None:
            self.blocked.append([request.method, request.url])
            await route.abort()
            return
        self.calls.append([request.method, request.url.removeprefix(ORIGIN), reply.get('status', 200)])
        await route.fulfill(**reply)


METRICS = """() => {
  const box = el => {
    const {x,y,width,height} = el.getBoundingClientRect();
    const css = getComputedStyle(el);
    return {x,y,width,height,visible:!!(width && height && css.visibility === 'visible'),
      overflowY:css.overflowY, scrollHeight:el.scrollHeight, clientHeight:el.clientHeight};
  };
  const controls = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[role=tab]'),
    el => ({tag:el.localName,id:el.id,disabled:!!el.disabled, name:el.getAttribute('aria-label')
      || el.labels?.[0]?.textContent || el.innerText?.trim() || '',...box(el)}));
  const selectors = ['.page-shell','.dashboard-grid','.control-card','#setupForm','.left-col',
    '#systemLogCard','#chartToolbar','#liveChart','#sampleList','#analysisChart','#calibChart'];
  const regions = Object.fromEntries(selectors.filter(s=>document.querySelector(s))
    .map(s=>[s,box(document.querySelector(s))]));
  return {width:innerWidth,height:innerHeight, scrollX,scrollY,
    overflowX:document.documentElement.scrollWidth-innerWidth,
    overflowY:document.documentElement.scrollHeight-innerHeight,
    theme:document.documentElement.dataset.theme || 'native',
    state:document.querySelector('.dashboard-grid')?.dataset.uiState || null,
    font:getComputedStyle(document.body).fontFamily,
    chartVersion:Chart.version, controls,regions};
}"""


async def capture(page, out, name):
    await page.evaluate('document.fonts.ready')
    await page.evaluate('() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))')
    info = await page.evaluate(METRICS)
    if info['state'] == 'RUNNING':
        # Capture before Playwright scrolls an offscreen control into view. The
        # observer includes clipping by the monitor's own scrolling container.
        info['initial'] = await page.evaluate('''async () => {
          const grid = document.querySelector('.dashboard-grid');
          const tracks = getComputedStyle(grid).gridTemplateColumns;
          const read = selector => new Promise(resolve => {
            const el = document.querySelector(selector);
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect();
              const {x,y,width,height} = entry.boundingClientRect;
              const hit = document.elementFromPoint(x + width/2, y + height/2);
              resolve({x,y,width,height,ratio:entry.intersectionRatio,
                       textOverflow:el.scrollWidth - el.clientWidth,
                       hit: !!hit && (hit===el || el.contains(hit))});
            });
            observer.observe(el);
          });
          const rates = ['IR','TC'].map(channel => ({channel,
            value:document.querySelector('#rate'+channel).innerText,
            caption:document.querySelector('#healthRate'+channel).innerText}));
          return {tracks, stop:await read('#stopBtn'), plot:await read('#liveChart'), rates};
        }''')
    assert info['controls'] and info['chartVersion'] == '4.4.1', info['chartVersion']
    assert info['width'] == page.viewport_size['width'] and info['height'] == page.viewport_size['height']
    data = await page.screenshot(path=out / f'{name}.png', animations='disabled')
    info.update(name=name, sha256=hashlib.sha256(data).hexdigest())
    return info


async def check_chart(page, selector, count):
    await page.wait_for_function('''([selector, count]) => {
      const el = document.querySelector(selector), chart = Chart.getChart(el);
      if (!chart || !el.width || !el.height || chart.data.datasets[0].data.length !== count) return false;
      const {data} = el.getContext('2d').getImageData(0,0,el.width,el.height);
      return data.some((v,i) => i%4===3 && v>0);
    }''', arg=[selector, count])


async def dashboard(page, case, width, height):
    await expect(page.locator('#connStatus')).to_contain_text('ESP32 connected')
    await expect(page.locator('#sampleFreshness')).to_have_text('Sample: 0s ago')
    await expect(page.locator('.dashboard-grid')).to_have_attribute(
        'data-ui-state', 'RUNNING' if case == 'running' else 'IDLE')
    if case == 'running':
        await expect(page.locator('#valTime')).to_have_text('00:12')
        await expect(page.locator('#liveChart')).to_be_visible()
        await check_chart(page, '#liveChart', len(SAMPLES))
        # Only #stopBtn owns Stop. The old duplicate is deliberately hidden by CSS.
        await expect(page.locator('#stopBtn')).to_be_visible()
        await expect(page.locator('#stickyStop')).to_be_hidden()
    else:
        await expect(page.locator('#idleRecentList')).to_contain_text('Fixture 41')
        await expect(page.locator('#mobileReviewBtn' if width <= 600 else '#reviewStartBtn')).to_be_enabled()
        if width > 900:
            boxes = await page.evaluate(METRICS)
            assert boxes['overflowX'] == boxes['overflowY'] == 0, (width, height, boxes['overflowY'])
            panel = boxes['regions']['.control-card']
            if height >= 800:
                right = await page.locator('.right-col').bounding_box()
                assert panel['height'] <= right['height'] - 70 + 1
                form = await page.locator('#setupForm').evaluate('el=>getComputedStyle(el).gridTemplateAreas')
                assert form == '"primary" "secondary" "summary" "action"', form
            else:
                assert abs(boxes['regions']['.page-shell']['height'] - (height - 16)) < 1
                assert boxes['regions']['.left-col']['overflowY'] == 'auto'
    assert await page.evaluate('document.documentElement.dataset.theme') == ('dark' if case == 'dark' else 'light')


async def keyboard(page):
    options = page.locator('#chartOptionsToggle')
    if await options.is_visible():
        await options.press('Enter')
        await expect(options).to_have_attribute('aria-expanded', 'true')
    series = page.get_by_role('group', name='Series', exact=True)
    ir = series.locator('#toggleIR')
    tc = series.locator('#toggleTC')
    await expect(ir).to_be_visible()
    await ir.press('Space')
    await expect(ir).to_have_attribute('aria-pressed', 'false')
    assert await page.evaluate('chart.data.datasets[DATASET_INDEX.IR].hidden === true')
    await page.keyboard.press('Tab')
    await expect(tc).to_be_focused()
    await page.keyboard.press('Shift+Tab')
    await expect(ir).to_be_focused()
    await page.keyboard.press('Enter')
    await expect(ir).to_have_attribute('aria-pressed', 'true')
    assert await page.evaluate('chart.data.datasets[DATASET_INDEX.IR].hidden === false')
    five = page.get_by_role('group', name='Range', exact=True).locator('[data-window="5m"]')
    await five.press('Space')
    await expect(five).to_have_attribute('aria-pressed', 'true')
    await expect(page.locator('[data-window][aria-pressed=true]')).to_have_count(1)
    assert await page.evaluate("chartWindow === '5m'")


async def run_case(browser, assets, out, width, height, case):
    trace = Fixtures(assets, case)
    ctx = await browser.new_context(viewport={'width': width, 'height': height},
        offline=True, service_workers='block', timezone_id='UTC', locale='en-US',
        color_scheme='dark' if case == 'dark' else 'light', has_touch=width <= 600,
        is_mobile=width <= 600, reduced_motion='reduce')
    label = f'{width}x{height}-{case}'
    screenshots, errors, console_errors, defects, captions = [], [], [], [], []
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(6500)
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('console', lambda msg: console_errors.append(msg.text) if msg.type == 'error' else None)
    path = {'archive': '/history', 'archive-error': '/history',
            'calibration': '/static/calibration.html'}.get(case, '/')
    try:
        await page.goto(ORIGIN + path)
        if case == 'archive':
            await expect(page.locator('#sampleList')).to_contain_text('Fixture 41')
            await page.get_by_role('checkbox', name='Select Fixture 41').check()
            # Selection preloads metrics inside the still-hidden analysis workspace.
            await expect(page.locator('#quickMetricsPanel')).to_contain_text('30.0 °C')
            await page.locator('#analysisBtn').click()
            await expect(page.locator('#quickMetricsPanel')).to_be_visible()
            await check_chart(page, '#analysisChart', len(SAMPLES))
            await expect(page.locator('#btnRate')).to_be_visible()
            assert await page.evaluate('typeof PTStats === "object" && typeof jStat !== "undefined"')
            screenshots.append(await capture(page, out, label))
            async with page.expect_download() as download:
                await page.locator('#csvBtn').click()
            file = await download.value
            assert file.suggested_filename == 'Fixture_41_QA.csv'
            dest = out / f'{label}.csv'
            await file.save_as(dest)
            assert dest.read_bytes() == export_csv().encode()
            assert trace.calls.count(['GET', '/api/export/41', 200]) == 1
        elif case == 'archive-error':
            await expect(page.locator('#sampleList')).to_contain_text('Archive data could not be loaded')
            await expect(page.locator('#analysisBtn')).to_be_disabled()
            assert ['GET', '/api/experiments', 503] in trace.calls
        elif case == 'calibration':
            await expect(page.locator('#luxVal')).to_contain_text('1200')
            await expect(page.locator('#statusMsg')).to_contain_text('Max 25000 lx')
            await expect(page.locator('#btnBare')).to_be_visible()
            await expect(page.locator('#calibChart')).to_be_visible()
            screenshots.append(await capture(page, out, label))
        else:
            await dashboard(page, case, width, height)
            if case == 'rejected':
                await page.locator('#sampleName').fill('Offline fixture')
                await page.locator('#reviewStartBtn').click()
                await expect(page.locator('#reviewModal')).to_be_visible()
                await page.locator('#confirmReview').click()
                await expect(page.locator('#sysLog')).to_contain_text('ESP32 not ready (fixture)')
                await expect(page.locator('#reviewModal')).to_be_visible()
                await expect(page.locator('#confirmReview')).to_be_enabled()
                await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'IDLE')
                assert trace.calls.count(['POST', '/api/start_experiment', 409]) == 1
            else:
                screenshots.append(await capture(page, out, label))
                if case == 'running':
                    initial = screenshots[-1]['initial']
                    stop, plot = initial['stop'], initial['plot']
                    if stop['ratio'] < 0.999 or not stop['hit']:
                        defects.append('Stop not fully visible and actionable on first screen')
                    if stop['textOverflow'] > 1:
                        defects.append('Stop label overflows its button')
                    if plot['ratio'] < 0.999:
                        defects.append('Temperature plot clipped or offscreen')
                    if width <= 900 and len(initial['tracks'].split()) != 1:
                        defects.append('Mobile grid retains a second column')
                    for rate, expected in zip(initial['rates'], ['0.500', '0.250'], strict=True):
                        assert rate['value'].startswith(expected), rate
                        if 'idle' in rate['caption'].lower():
                            captions.append(f"{rate['channel']} rate labelled idle during RUNNING")
                    # A separate reachability check is NOT evidence of persistence.
                    await page.locator('#stopBtn').click()
                    await expect(page.locator('#stopModal')).to_be_visible()
                    await page.keyboard.press('Escape')
                    await expect(page.locator('#stopModal')).to_be_hidden()
                    await keyboard(page)
    finally:
        await ctx.close()
        record = {'case': label, 'path': path, 'calls': trace.calls, 'blocked': trace.blocked,
                  'runtime_errors': errors, 'console_errors': console_errors, 'frames': screenshots,
                  'layout_failures': defects, 'caption_failures': captions}
        (out / f'{label}.json').write_text(json.dumps(record, indent=2))
    assert not errors and not trace.blocked, (errors, trace.blocked)
    status = {'rejected': '409', 'archive-error': '503'}.get(case)
    assert all(status and status in msg and 'Failed to load resource' in msg
               for msg in console_errors), console_errors
    print('FAIL' if defects or captions else 'PASS', label, 'frames', len(screenshots),
          defects + captions, flush=True)
    return label, defects, captions


async def run(out):
    assets = load_assets()
    out.mkdir(parents=True, exist_ok=False)
    completed, failures, caption_failures = [], {}, {}
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path='/usr/bin/google-chrome',
            args=['--disable-dev-shm-usage', '--disable-background-networking',
                  '--host-resolver-rules=MAP * ~NOTFOUND'])
        try:
            for width, height in VIEWPORTS:
                cases = ['setup', 'running', 'archive', 'calibration']
                if width in (1440, 390):
                    cases.append('dark')
                if width == 1440:
                    cases.extend(['rejected', 'archive-error'])
                for case in cases:
                    print('CHECK', width, height, case, flush=True)
                    label, defects, captions = await run_case(browser, assets, out, width, height, case)
                    completed.append(label)
                    if defects:
                        failures[label] = defects
                    if captions:
                        caption_failures[label] = captions
            summary = {'browser': browser.version, 'cases': completed,
                       'layout_failures': failures, 'caption_failures': caption_failures,
                       'screenshots': len(list(out.glob('*.png')))}
            (out / 'summary.json').write_text(json.dumps(summary, indent=2))
            print(json.dumps(summary))
            if failures or caption_failures:
                raise SystemExit('Browser gate failed; see summary.json and per-case geometry')
        finally:
            await browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(run(parser.parse_args().out))
