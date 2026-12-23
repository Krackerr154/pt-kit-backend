"""Offline Playwright Chromium verification for Data Archive Tier 1 Workbench (/history).

Exercises 1-click instant inspect, in-memory trace caching, Prev/Next run stepping,
Mode/Status filters, Clear Selection, Per-Cycle Breakdown Table + non-destructive
outlier exclusion, Absolute °C <-> ΔT toggle, Compare IR/TC/Lux switching, phase
shading, high-res PNG chart download, mobile portrait detail fold & stepping, and
strictly offline deny-by-default routing. Never contacts any live instrument.
"""
import argparse
import asyncio
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .ptkit_fixtures import load_assets
    from .verify_phase3_archive import (
        CORE_EXPERIMENTS, CORE_RUN_DATA, Phase3Fixtures, build_run_rows,
        capture_top_screenshot, open_archive, assert_clean_network,
    )
    from .verify_ptkit_v05 import check_chart
    from .verify_running_view import settle
else:
    from ptkit_fixtures import load_assets
    from verify_phase3_archive import (
        CORE_EXPERIMENTS, CORE_RUN_DATA, Phase3Fixtures, build_run_rows,
        capture_top_screenshot, open_archive, assert_clean_network,
    )
    from verify_ptkit_v05 import check_chart
    from verify_running_view import settle


TIER1_EXPERIMENTS = list(CORE_EXPERIMENTS) + [
    {
        'id': 45, 'sample_name': 'Aborted-Plateau', 'operator_name': 'Sinta',
        'mode': 'NATURAL_PLATEAU', 'status': 'ABORTED',
        'started_at': '2026-01-04T15:00:00Z',
        'illumination_mode': 'MAX_OUTPUT', 'target_lux': None,
        'hold_duration_s': 90,
    },
]

TIER1_RUN_DATA = {
    **CORE_RUN_DATA,
    45: build_run_rows([1.1, 1.2, 1.3], [0.7, 0.75, 0.8], ir_base=27.0, tc_base=26.0, mode='NATURAL_PLATEAU', lux_base=24000, n_heat=8),
}


async def verify_desktop_workbench(browser, assets, out):
    tag = '1440x900-tier1-workbench'
    trace = Phase3Fixtures(assets, experiments=TIER1_EXPERIMENTS, run_data=TIER1_RUN_DATA)
    ctx, page, pe, ce = await open_archive(browser, trace, 1440, 900, 'light')
    try:
        # 1. Zero pre-fetch on initial load
        assert not any(p.startswith('/api/experiment/') for _, p, _ in trace.calls), trace.calls

        # 2. 1-click row inspect on AuNP-050mM (no separate click on #analysisBtn needed!)
        await page.locator('#sampleList tbody tr[data-exp-id="41"] td.exp-sample-cell').click()
        await expect(page.locator('#analysisWorkspace')).to_be_visible()
        await expect(page.locator('#inspectorTitle')).to_have_text('AuNP-050mM')
        await expect(page.locator('#runMetaStrip')).to_contain_text('TARGET 15000 lx')
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('49.8 °C')
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('+19.8 °C')
        await expect(page.locator('#cycleBreakdownPanel')).to_be_visible()
        await expect(page.locator('#cycleBreakdownPanel')).to_contain_text('3 of 3 active')
        await check_chart(page, '#analysisChart', len(TIER1_RUN_DATA[41]))

        # Strictly 1 fetch to /api/experiment/41 (no double-fetch!)
        exp41_calls = [p for _, p, _ in trace.calls if p == '/api/experiment/41']
        assert len(exp41_calls) == 1, (tag, 'expected strictly 1 fetch on 1-click inspect', exp41_calls)
        await capture_top_screenshot(page, out / '1440x900-tier1-workbench-light.png')

        # 3. Prev/Next stepping + in-memory cache (0 extra fetch on return to Run 41)
        await page.locator('#nextRunBtn').click()
        await expect(page.locator('#inspectorTitle')).to_have_text('Blank-Control')
        await expect(page.locator('#quickMetricsPanel')).to_contain_text('27.6 °C')
        await page.locator('#prevRunBtn').click()
        await expect(page.locator('#inspectorTitle')).to_have_text('AuNP-050mM')
        exp41_after = [p for _, p, _ in trace.calls if p == '/api/experiment/41']
        assert len(exp41_after) == 1, (tag, 'cached return to Run 41 must make 0 extra fetches', exp41_after)

        # 4. Absolute °C <-> ΔT toggle
        await page.locator('#tempModeDeltaBtn').click()
        y_title_delta = await page.evaluate('chartInstance.options.scales.y.title.text')
        y0_delta = await page.evaluate('chartInstance.data.datasets[0].data[0].y')
        assert y_title_delta == 'ΔTemperature (°C)' and abs(y0_delta) < 1e-6, (tag, y_title_delta, y0_delta)
        await page.locator('#tempModeAbsBtn').click()

        # 5. Per-cycle outlier exclusion -> updates Advanced stats live without mutating DB/raw data
        await page.locator('#btnAdvanced').click()
        await expect(page.locator('#statsBox')).to_contain_text('n = 3 cycles')
        await page.locator('#cycleBreakdownPanel tr[data-cycle="1"] input.cycle-chk').uncheck()
        await expect(page.locator('#cycleBreakdownPanel')).to_contain_text('2 of 3 active')
        await expect(page.locator('#cycleBreakdownPanel')).to_contain_text('1 excluded (local view only)')
        await expect(page.locator('#statsBox')).to_contain_text('n = 2 cycles')
        await page.locator('#resetCyclesBtn').click()
        await expect(page.locator('#cycleBreakdownPanel')).to_contain_text('3 of 3 active')
        await expect(page.locator('#statsBox')).to_contain_text('n = 3 cycles')

        # 6. PNG export downloads a real PNG file
        async with page.expect_download() as dl_info:
            await page.locator('#exportPngBtn').click()
        dl = await dl_info.value
        png_path = out / 'exported-tier1-chart.png'
        await dl.save_as(png_path)
        png_bytes = png_path.read_bytes()
        assert png_bytes[:8] == b'\x89PNG\r\n\x1a\n' and len(png_bytes) > 2000, (tag, 'invalid PNG export', len(png_bytes))

        # 7. Mode & Status filters + Clear filters
        await page.locator('#modeFilterSelect').select_option('NATURAL_PLATEAU')
        await expect(page.locator('#sampleList tbody tr')).to_have_count(1)
        await expect(page.locator('#sampleList')).to_contain_text('Aborted-Plateau')
        await page.locator('#modeFilterSelect').select_option('all')
        await page.locator('#statusFilterSelect').select_option('ABORTED')
        await expect(page.locator('#sampleList tbody tr')).to_have_count(1)
        await page.locator('#statusFilterSelect').select_option('all')
        await expect(page.locator('#sampleList tbody tr')).to_have_count(5)

        # 8. Clear selection + Dark Compare in ΔT + IR/TC/Lux zero-fetch channel switching
        await page.locator('#clearSelectionBtn').click()
        await expect(page.locator('#selectionSummary')).to_have_text('0 selected')
        await page.get_by_role('checkbox', name='Select AuNP-050mM').check()
        await page.get_by_role('checkbox', name='Select Blank-Control').check()
        await page.locator('#compareBtn').click()
        await expect(page.locator('#compareToolbar')).to_be_visible()
        await expect(page.locator('#compareStatsBox')).to_contain_text('SIGNIFICANT')

        calls_before_switch = len(trace.calls)
        await page.locator('#themeToggle').click()
        await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        await page.locator('#cmpTempDelta').click()
        await settle(page)
        await capture_top_screenshot(page, out / '1440x900-tier1-delta-compare-dark.png')

        await page.locator('#cmpChTc').click()
        lbl_tc = await page.evaluate('chartInstance.data.datasets[0].label')
        assert '(TC ΔT)' in lbl_tc, (tag, lbl_tc)
        await page.locator('#cmpChLux').click()
        y_lux = await page.evaluate('chartInstance.options.scales.y.title.text')
        assert y_lux == 'Illuminance (lx)', (tag, y_lux)
        assert len(trace.calls) == calls_before_switch, (tag, 'Compare channel/ΔT switches must trigger 0 network calls')

        over_x = await page.evaluate('document.documentElement.scrollWidth - innerWidth')
        assert over_x == 0, (tag, 'overflow', over_x)
        assert_clean_network(trace, tag, console_errors=ce, page_errors=pe)
        print('PASS', tag, flush=True)
    finally:
        await ctx.close()


async def verify_mobile_workbench(browser, assets, out, theme):
    tag = f'390x844-tier1-mobile-{theme}'
    trace = Phase3Fixtures(assets, experiments=TIER1_EXPERIMENTS, run_data=TIER1_RUN_DATA)
    ctx, page, pe, ce = await open_archive(browser, trace, 390, 844, theme)
    try:
        # 1-tap row opens detail immediately on mobile portrait
        await page.locator('#sampleList tbody tr[data-exp-id="41"] td.exp-sample-cell').click()
        await expect(page.locator('.archive-layout')).to_have_attribute('data-mobile-view', 'detail')
        await expect(page.locator('#mobileBackBtn')).to_be_visible()
        await expect(page.locator('#mobileNextBtn')).to_be_enabled()
        await check_chart(page, '#analysisChart', len(TIER1_RUN_DATA[41]))
        await page.evaluate('window.scrollTo(0, 0)')
        await settle(page)

        rect = await page.evaluate('''() => {
          const r = document.getElementById('analysisChart').getBoundingClientRect();
          return { top: r.top, height: r.height, overX: document.documentElement.scrollWidth - innerWidth };
        }''')
        assert rect['overX'] == 0, (tag, rect)
        assert rect['top'] < 560 and rect['height'] >= 180, (tag, '390x844 chart must stay above fold', rect)
        await capture_top_screenshot(page, out / f'390x844-tier1-detail-{theme}.png')

        # Step Next right from mobile detail bar -> Run 42 loads without returning to list
        await page.locator('#mobileNextBtn').click()
        await expect(page.locator('#mobileDetailTitle')).to_have_text('Blank-Control')
        await check_chart(page, '#analysisChart', len(TIER1_RUN_DATA[42]))

        # Back returns cleanly to list
        await page.locator('#mobileBackBtn').click()
        await expect(page.locator('.archive-layout')).to_have_attribute('data-mobile-view', 'list')
        assert_clean_network(trace, tag, console_errors=ce, page_errors=pe)
        print('PASS', tag, f"chart_top={int(rect['top'])}px overX={rect['overX']}", flush=True)
    finally:
        await ctx.close()


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    assets = load_assets()

    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path='/usr/bin/google-chrome',
            args=['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
        )
        try:
            await verify_desktop_workbench(browser, assets, out)
            await verify_mobile_workbench(browser, assets, out, 'light')
            await verify_mobile_workbench(browser, assets, out, 'dark')
        finally:
            await browser.close()
    (out / 'tier1-summary.json').write_text(json.dumps({'status': 'pass'}, indent=2))
    print('ALL TIER 1 ARCHIVE CHECKS: PASS', flush=True)


if __name__ == '__main__':
    asyncio.run(main())
