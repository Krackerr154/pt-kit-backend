"""Offline Phase 2A browser verification across the v07 10-viewport matrix.

Checks Setup split/stacked layout, spring Mode Carousel, tactile steppers,
direct numeric editing, soft-clamping, MAX_OUTPUT override, Reset, <16 ms
native SVG Live Reactive Planned Profiles, and Review modal / bottom-sheet
submission safety against deterministic local fixtures only.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .verify_ptkit_v05 import ORIGIN, Fixtures, load_assets
    from .verify_running_view import settle
else:
    from verify_ptkit_v05 import ORIGIN, Fixtures, load_assets
    from verify_running_view import settle

ALL_V07_SIZES = [
    (320, 568), (390, 844), (430, 932), (844, 390),
    (712, 880), (768, 1024), (1024, 768),
    (1280, 720), (1440, 900), (1920, 1080),
]
DARK_SIZES = {(320, 568), (390, 844), (844, 390), (1440, 900)}


class Phase2AFixtures(Fixtures):
    def __init__(self, assets, start_status=200, start_body=None):
        super().__init__(assets, 'setup')
        self.start_status = start_status
        self.start_body = start_body if start_body is not None else {'status': 'success', 'id': 420}
        self.start_posts = []

    def reply(self, method, url):
        if method == 'POST' and url == ORIGIN + '/api/start_experiment':
            return {'status': self.start_status, 'json': self.start_body}
        return super().reply(method, url)

    async def route(self, route):
        req = route.request
        if req.method == 'POST' and req.url == ORIGIN + '/api/start_experiment':
            self.start_posts.append(json.loads(req.post_data or '{}'))
        await super().route(route)


LAYOUT_PROBE = '''() => {
  const rect = el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const control = document.querySelector('.right-col');
  const stage = document.querySelector('#plannedProfileStage');
  const activeSvg = document.querySelector('.planned-slide[aria-hidden="false"] svg');
  const activePath = activeSvg ? activeSvg.querySelector('.pp-active-trace') : null;
  const inputs = [...document.querySelectorAll('#panelNormal input, #panelFixed input, #panelPlateau input')]
    .filter(e => e.offsetWidth > 0 && e.offsetHeight > 0);
  const stepBtns = [...document.querySelectorAll('.mode-tab-panel.active .pt-step-btn')]
    .filter(e => e.offsetWidth > 0 && e.offsetHeight > 0);
  const tabs = ['#tabNormal', '#tabFixed', '#tabPlateau'].map(s => rect(document.querySelector(s)));
  const tabsWrap = document.querySelector('#modeTabs');
  const stepBounds = stepBtns.map(e => rect(e));
  return {
    width: innerWidth,
    height: innerHeight,
    overflowX: document.documentElement.scrollWidth - innerWidth,
    control: control ? rect(control) : null,
    stage: stage ? rect(stage) : null,
    svg: activeSvg ? rect(activeSvg) : null,
    activePathLen: activePath ? (activePath.getAttribute('d') || '').length : 0,
    minInputFont: inputs.length ? Math.min(...inputs.map(e => parseFloat(getComputedStyle(e).fontSize))) : 16,
    minStepSize: stepBtns.length ? Math.min(...stepBtns.map(e => Math.min(rect(e).width, rect(e).height))) : 44,
    tabsInViewport: tabs.every(b => b.x >= -0.5 && b.right <= innerWidth + 0.5 && b.width >= 60),
    tabsOverflowX: tabsWrap ? tabsWrap.scrollWidth - tabsWrap.clientWidth : 0,
    stepsInViewport: stepBounds.every(b => b.x >= -0.5 && b.right <= innerWidth + 0.5),
  };
}'''


async def open_page(browser, trace, width, height, theme, reduced=True):
    ctx = await browser.new_context(
        viewport={'width': width, 'height': height},
        color_scheme=theme,
        locale='en-US',
        timezone_id='UTC',
        reduced_motion='reduce' if reduced else 'no-preference',
        offline=True,
        service_workers='block',
        is_mobile=width <= 900,
        has_touch=width <= 900,
    )
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    await page.goto(ORIGIN + '/')
    await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
    await expect(page.locator('#plannedProfileStage')).to_be_visible()
    await settle(page)
    return ctx, page, errors


async def check_viewport(browser, assets, out, width, height, theme):
    trace = Phase2AFixtures(assets)
    ctx, page, errors = await open_page(browser, trace, width, height, theme)
    tag = f'{width}x{height}-{theme}'
    try:
        info = await page.evaluate(LAYOUT_PROBE)
        assert info['overflowX'] == 0, (tag, info)
        assert info['tabsInViewport'] and info['tabsOverflowX'] <= 1, (tag, info)
        assert info['stepsInViewport'], (tag, info)
        assert info['svg'] and info['svg']['width'] >= 180 and info['svg']['height'] >= 90, (tag, info)
        assert info['activePathLen'] > 10, (tag, info)
        if width >= 800:
            # Split layout: settings column left, Live Planned Profile right
            assert info['control']['right'] <= info['stage']['x'] + 2, (tag, info['control'], info['stage'])
        else:
            # Stacked portrait layout: full Planned Profile rendered below controls (even at 320x568!)
            assert info['stage']['height'] >= 150, (tag, info['stage'])
            assert info['minInputFont'] >= 16, (tag, info['minInputFont'])
            assert info['minStepSize'] >= 44, (tag, info['minStepSize'])

        # Screenshot Normal mode
        if (width, height) in {(320, 568), (390, 844), (844, 390), (1024, 768), (1440, 900)}:
            await page.screenshot(path=out / f'{tag}-normal.png', animations='disabled')

        # Exercise interactive features on primary target viewports
        if theme == 'light' and (width, height) in {(320, 568), (390, 844), (844, 390), (1440, 900)}:
            # 1. Measure <16 ms SVG reactivity on stepper click
            before_d = await page.locator('#plannedNormalActive').get_attribute('d')
            latency_ms = await page.evaluate('''() => {
              const btn = document.querySelector('[data-step-target="cycles"][data-step-dir="1"]');
              const t0 = performance.now();
              btn.click();
              const d = document.getElementById('plannedNormalActive').getAttribute('d');
              return { ms: performance.now() - t0, changed: d && d.length > 0 };
            }''')
            after_d = await page.locator('#plannedNormalActive').get_attribute('d')
            assert after_d != before_d, (tag, 'Normal SVG active path did not react to cycles +1')
            assert latency_ms['ms'] < 16.0, (tag, 'Planned Profile update exceeded 16ms', latency_ms)

            # 2. Switch to Fixed Temp -> check inert isolation, soft-clamping, Reset
            await page.locator('#tabFixed').click()
            await settle(page)
            assert await page.evaluate('document.getElementById("panelNormal").inert === true && document.getElementById("panelFixed").inert === false')
            await expect(page.locator('#timeLabel')).to_have_text('Qualified hold')
            if (width, height) in {(390, 844), (1440, 900)}:
                await page.screenshot(path=out / f'{tag}-fixed.png', animations='disabled')

            # Direct numeric input + soft-clamping
            await page.locator('#targetTemperature').fill('80')
            await page.locator('#targetTemperature').dispatch_event('change')
            # Expand safety accordion if mobile
            if width <= 600:
                await page.locator('#safetyFieldset .mobile-advanced-toggle').click()
            await page.locator('#maxTemp').fill('80')
            await page.locator('#maxTemp').dispatch_event('change')
            assert await page.evaluate('Number(document.getElementById("targetTemperature").value) <= 75')
            await expect(page.locator('#safetyCouplingHint')).to_be_visible()

            # Reset Fixed Temp
            await page.locator('[data-reset-mode="FIXED_TEMPERATURE"]').click()
            assert await page.locator('#targetTemperature').input_value() == '60'
            assert await page.locator('#maxTemp').input_value() == '100'

            # 3. Switch to Natural Plateau -> test PASSIVE -> REGULATED toggle
            await page.locator('#tabPlateau').click()
            await settle(page)
            assert await page.evaluate('document.getElementById("panelPlateau").inert === false && document.getElementById("panelFixed").inert === true')
            if (width, height) in {(390, 844), (1440, 900)}:
                await page.screenshot(path=out / f'{tag}-plateau.png', animations='disabled')
            await page.locator('[data-flip-select="postPlateauBehavior"]').click()
            assert await page.locator('#postPlateauBehavior').input_value() == 'REGULATED'
            await expect(page.locator('#plannedPlateauRegTail')).to_be_visible()
            await page.locator('[data-reset-mode="NATURAL_PLATEAU"]').click()
            assert await page.locator('#postPlateauBehavior').input_value() == 'PASSIVE'

            # 4. Back to Normal -> test MAX_OUTPUT override pill & preserved targetLux
            await page.locator('#tabNormal').click()
            await settle(page)
            if width <= 600:
                await page.locator('#illuminationFieldset .mobile-advanced-toggle').click()
            await page.locator('#targetLux').fill('44000')
            await page.locator('label[for="illuminationMaximum"]').click()
            await expect(page.locator('#maxOutputOverridePill')).to_be_visible()
            await page.locator('label[for="illuminationTarget"]').click()
            await expect(page.locator('#maxOutputOverridePill')).to_be_hidden()
            assert await page.locator('#targetLux').input_value() == '44000'
            await page.locator('[data-reset-mode="NORMAL_CYCLIC"]').click()

        assert not errors, (tag, errors)
        assert not trace.blocked, (tag, trace.blocked)
        print('PASS', tag, f'svg={int(info["svg"]["width"])}x{int(info["svg"]["height"])}', flush=True)
        return info
    finally:
        await ctx.close()


async def check_review_contracts(browser, assets, out):
    """Exercise all 3 mode POST payloads, double-click dedupe, cancel, and bottom-sheet/dialog UX."""
    for width, height, tag in [(390, 844, 'mobile-sheet'), (1440, 900, 'desktop-dialog')]:
        for mode_tab, mode_name in [('#tabNormal', 'NORMAL_CYCLIC'), ('#tabFixed', 'FIXED_TEMPERATURE'), ('#tabPlateau', 'NATURAL_PLATEAU')]:
            trace = Phase2AFixtures(assets)
            ctx, page, errors = await open_page(browser, trace, width, height, 'light')
            try:
                await page.locator('#sampleName').fill(f'Sample-{mode_name}')
                await page.locator(mode_tab).click()
                await settle(page)
                review_btn = '#mobileReviewBtn' if width <= 600 else '#reviewStartBtn'
                await page.locator(review_btn).click()
                await expect(page.locator('#reviewModal')).to_be_visible()
                await expect(page.locator('#confirmReview')).to_be_focused()
                if mode_name == 'FIXED_TEMPERATURE':
                    await page.screenshot(path=out / f'review-{tag}.png', animations='disabled')

                # Cancel restores opener & sends 0 POSTs
                await page.keyboard.press('Escape')
                await expect(page.locator('#reviewModal')).to_be_hidden()
                assert len(trace.start_posts) == 0

                # Reopen & double-click Confirm -> EXACTLY 1 POST
                await page.locator(review_btn).click()
                await expect(page.locator('#reviewModal')).to_be_visible()
                await page.evaluate('''() => {
                  const btn = document.getElementById('confirmReview');
                  btn.click();
                  btn.click();
                }''')
                await expect(page.locator('.dashboard-grid')).to_have_attribute('data-ui-state', 'RUNNING')
                assert len(trace.start_posts) == 1, (tag, mode_name, trace.start_posts)
                p = trace.start_posts[0]
                assert p['sample_name'] == f'Sample-{mode_name}', p
                if mode_name == 'NORMAL_CYCLIC':
                    assert 'mode' not in p, 'Normal Cyclic must not inject explicit mode key'
                    assert p['illumination_mode'] == 'TARGET_LUX'
                elif mode_name == 'FIXED_TEMPERATURE':
                    assert p['mode'] == 'FIXED_TEMPERATURE'
                    assert p['illumination_mode'] == 'TEMPERATURE_CONTROLLED'
                    assert p['target_lux'] is None
                else:
                    assert p['mode'] == 'NATURAL_PLATEAU'
                    assert p['post_plateau_mode'] == 'PASSIVE'
                assert not errors and not trace.blocked
                print('PASS review', tag, mode_name, flush=True)
            finally:
                await ctx.close()

    # Check 409 rejection preserves review & shows warning
    trace = Phase2AFixtures(assets, start_status=409, start_body={'detail': 'Device not ready (409)'})
    ctx, page, errors = await open_page(browser, trace, 1440, 900, 'light')
    try:
        await page.locator('#sampleName').fill('Reject-Test')
        await page.locator('#reviewStartBtn').click()
        await page.locator('#confirmReview').click()
        await expect(page.locator('#reviewWarning')).to_contain_text('Device not ready (409)')
        await expect(page.locator('#reviewModal')).to_be_visible()
        await expect(page.locator('#confirmReview')).to_be_enabled()
        assert len(trace.start_posts) == 1
        print('PASS review 409-preserve', flush=True)
    finally:
        await ctx.close()


async def main(out):
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()
    results = {}
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            for w, h in ALL_V07_SIZES:
                results[f'{w}x{h}-light'] = await check_viewport(browser, assets, out, w, h, 'light')
                if (w, h) in DARK_SIZES:
                    results[f'{w}x{h}-dark'] = await check_viewport(browser, assets, out, w, h, 'dark')
            await check_review_contracts(browser, assets, out)
        finally:
            await browser.close()
    (out / 'phase2a-summary.json').write_text(json.dumps(results, indent=2))
    print(f'PHASE 2A BROWSER MATRIX PASS: {len(results)} viewport/theme checks + review contracts', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    asyncio.run(main(parser.parse_args().out))
