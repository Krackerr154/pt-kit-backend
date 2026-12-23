"""Check the active dashboard against local GET fixtures, never an instrument.

Prepare dependencies as in tests/PTKIT_BASELINE.md. Run with --out NEW_DIRECTORY.
"""
import argparse
import asyncio
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .verify_ptkit_v05 import ORIGIN, SAMPLES, Fixtures, check_chart, load_assets
else:
    from verify_ptkit_v05 import ORIGIN, SAMPLES, Fixtures, check_chart, load_assets


# Playwright clicks normally scroll to their target. Measure actual exposure first.
MEASURE = '''async () => {
  const read = selector => new Promise(resolve => {
    const el = document.querySelector(selector);
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      const {x, y, width, height, bottom} = entry.boundingClientRect;
      const hit = (u, v) => el.contains(document.elementFromPoint(x + width*u, y + height*v));
      resolve({x, y, width, height, bottom, ratio:entry.intersectionRatio,
        clear:hit(.5,.5) && hit(.5,.05) && hit(.5,.95), overflow:el.scrollWidth-el.clientWidth});
    });
    observer.observe(el);
  });
  const [plot, lux, stop, log] = await Promise.all(['#liveChart','#luxChart','#stopBtn','#systemLogToggle'].map(read));
  const clipped = [...document.querySelectorAll('.stat-box, .stat-val, .stat-meta, #chartToolbar, #runOverview')]
    .filter(el => el.offsetWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className);
  const root = document.documentElement;
  return {plot,lux,stop,log,clipped,overX:root.scrollWidth-innerWidth,overY:root.scrollHeight-innerHeight,
          width:innerWidth,height:innerHeight,scrollY};
}'''


async def settle(page):
    await page.evaluate('document.fonts.ready')
    await page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))')


async def layout(page, width, height, out, name, theme):
    # The baseline helper pairs RUNNING with Light. Drive this matrix independently.
    await expect(page.locator('html')).to_have_attribute('data-theme', theme)
    await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
    await expect(page.locator('#connStatus')).to_contain_text('ESP32 connected')
    await expect(page.locator('#sampleFreshness')).to_have_text('Sample: 0s ago')
    await expect(page.locator('#valTime')).to_have_text('00:12')
    await expect(page.locator('#stickyStop')).to_be_hidden()
    await expect(page.locator('#stopBtn')).to_be_enabled()
    for channel in ['IR', 'TC']:
        await expect(page.locator('#healthRate' + channel)).to_have_text('Live heating fit')
    await check_chart(page, '#liveChart', len(SAMPLES))
    await settle(page)
    initial = await page.evaluate(MEASURE)
    await page.screenshot(path=out / f'{name}.png', animations='disabled')
    # Scroll the actual overflow ancestors, not just window (the page may be fixed).
    await page.locator('#systemLogToggle').evaluate('el => el.scrollIntoView({block:"end"})')
    await settle(page)
    end = await page.evaluate(MEASURE)
    (out / f'{name}.json').write_text(json.dumps({'first': initial, 'end': end}, indent=2))
    for sample in (initial, end):
        stop = sample['stop']
        assert stop['ratio'] >= .999 and stop['clear'] and stop['overflow'] <= 1, stop
        assert stop['height'] >= 44 and stop['width'] >= 150, stop
        assert sample['overX'] == sample['overY'] == 0 and not sample['clipped'], sample
    assert abs(initial['stop']['y'] - end['stop']['y']) < 1
    assert end['log']['clear'] and end['log']['ratio'] >= .999, end['log']
    assert initial['width'] == width and initial['height'] == height and initial['scrollY'] == 0
    chart = initial['plot']
    assert chart['width'] >= min(500, width - 72) and chart['height'] >= 160, chart
    assert chart['ratio'] >= .999 and chart['clear'], chart
    if width <= 900:
        assert initial['stop']['y'] >= chart['bottom']
        assert initial['log']['y'] > end['log']['y']
        assert end['log']['bottom'] <= end['stop']['y']
    await page.locator('#stopBtn').click()
    await expect(page.locator('#stopModal')).to_be_visible()
    await expect(page.locator('#confirmStop')).to_be_focused()
    await page.keyboard.press('Escape')
    await expect(page.locator('#stopModal')).to_be_hidden()
    await expect(page.locator('#stopBtn')).to_be_focused()
    await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
    if (width, height) in [(390, 844), (1280, 800), (1366, 768), (1440, 900)]:
        await page.evaluate('''() => {
            document.querySelector('.dashboard-grid').scrollTop = 0;
            document.querySelector('.left-col').scrollTop = 0;
        }''')
        await page.locator('[data-view="both"]').click()
        await check_chart(page, '#luxChart', len(SAMPLES))
        await settle(page)
        both = await page.evaluate(MEASURE)
        for k in ['plot', 'lux', 'stop']:
            assert both[k]['ratio'] >= .999 and both[k]['clear'], (name, k, both[k])
        assert both['plot']['bottom'] <= both['lux']['y']
        await page.locator('[data-view="illuminance"]').click()
        await expect(page.locator('#liveChart')).to_be_hidden()
        await check_chart(page, '#luxChart', len(SAMPLES))
        await page.locator('[data-view="temperature"]').click()
        await expect(page.locator('#luxChart')).to_be_hidden()
        await check_chart(page, '#liveChart', len(SAMPLES))
        await settle(page)
        restored = await page.evaluate(MEASURE)
        assert abs(restored['plot']['height'] - chart['height']) < 1
        (out / f'{name}-views.json').write_text(json.dumps({'both': both, 'restored': restored}, indent=2))


async def verify(browser, assets, out, width, height, theme):
    name = f'{width}x{height}-{theme}'
    trace = Fixtures(assets, 'running')
    errors = []
    ctx = await browser.new_context(viewport={'width': width, 'height': height},
        offline=True, service_workers='block', timezone_id='UTC', locale='en-US',
        color_scheme=theme, has_touch=width <= 900, is_mobile=width <= 900, reduced_motion='reduce')
    await ctx.route('**/*', trace.route)
    try:
        page = await ctx.new_page()
        page.set_default_timeout(5500)
        page.on('pageerror', lambda error: errors.append(str(error)))
        await page.goto(ORIGIN + '/')
        await layout(page, width, height, out, name, theme)
    finally:
        await ctx.close()
    assert not trace.blocked and not errors and all(m == 'GET' for m, _, _ in trace.calls), (trace.blocked, errors)
    print('PASS', name, flush=True)


async def run(out, sizes, theme):
    assets = load_assets()
    out.mkdir(parents=True, exist_ok=False)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'])
        try:
            for size in sizes:
                width, height = map(int, size.split('x'))
                await verify(browser, assets, out, width, height, theme)
        finally:
            await browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--theme', choices=['light', 'dark'], default='light')
    parser.add_argument('sizes', nargs='*', default=['390x844', '320x568', '360x640', '412x915',
                        '768x1024', '844x390', '901x800', '1024x768', '1280x800', '1366x768', '1440x900'])
    options = parser.parse_args()
    asyncio.run(run(options.out, options.sizes, options.theme))
