// PT-Kit Data Archive — Phase 2-6 advanced analysis features & Tier 1 workbench integration
// Loaded by history.html after the main script.
// Depends on: PTStats (pt-stats.js), Chart.js, jStat, and history.html globals.
(function () {
'use strict';

window.batchFetchSeq = 0;

// ---- Fallback CSS injection (100% semantic --pt-* tokens; primary layout lives in pt-archive.css) ----
var style = document.createElement('style');
style.textContent = '.extra-views-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:10px}.extra-views-row .toggle-btn{margin:0}.data-quality{display:flex;flex-wrap:wrap;gap:6px 12px;margin-bottom:10px;padding:8px 10px;border-radius:6px;background:var(--pt-inset);border:1px solid var(--pt-border-hairline);font-size:.8rem}.dq-ok{color:var(--pt-ok-ink)}.dq-warn{color:var(--pt-warn-ink)}.dq-bad{color:var(--pt-err-ink)}#batchStatsBox{display:none;background:var(--pt-inset);color:var(--pt-ink);border:1px solid var(--pt-border-hairline);padding:12px;border-radius:6px;margin-bottom:10px;font-size:.85rem}';
document.head.appendChild(style);

function setGalleryButtonStates(activeId) {
    ['btnExpanded', 'btnOverlay', 'btnAdvanced', 'btnRate', 'btnLux', 'btnSensor', 'btnBatch'].forEach(function (id) {
        var b = document.getElementById(id);
        if (!b) return;
        var active = (id === activeId);
        b.className = active ? 'toggle-btn active' : 'toggle-btn';
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
}

function makeIconSvg(symbolId) {
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'pt-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(svgNS, 'use');
    use.setAttribute('href', '/static/pt-icons.svg#' + symbolId);
    svg.appendChild(use);
    return svg;
}

// ---- DOM injection — gallery row + data quality + batch stats (zero raw HTML) ----
function injectHTML() {
    var compareBox = document.getElementById('compareStatsBox');
    if (!compareBox || document.getElementById('extraViews')) return;

    var batchBox = document.createElement('div');
    batchBox.id = 'batchStatsBox';

    var gallery = document.createElement('div');
    gallery.className = 'extra-views-row';
    gallery.id = 'extraViews';
    gallery.style.display = 'none';

    var label = document.createElement('span');
    label.className = 'tool-label';
    label.textContent = 'Gallery';
    gallery.appendChild(label);

    var buttons = [
        { id: 'btnRate', mode: 'rate', label: 'Heating Rate' },
        { id: 'btnLux', mode: 'lux', label: 'Lux Profile' },
        { id: 'btnSensor', mode: 'sensor', label: 'Sensor Cross' },
        { id: 'btnBatch', mode: 'batch', label: 'Batch Stats' }
    ];
    buttons.forEach(function (cfg) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toggle-btn';
        btn.id = cfg.id;
        btn.setAttribute('aria-pressed', 'false');
        btn.textContent = cfg.label;
        btn.addEventListener('click', function () { window.switchView(cfg.mode); });
        gallery.appendChild(btn);
    });

    var dq = document.createElement('div');
    dq.id = 'dataQualityBox';
    dq.className = 'data-quality';
    dq.style.display = 'none';

    compareBox.parentNode.insertBefore(batchBox, compareBox.nextSibling);
    batchBox.parentNode.insertBefore(gallery, batchBox.nextSibling);
    gallery.parentNode.insertBefore(dq, gallery.nextSibling);
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectHTML);
} else {
    injectHTML();
}

// ---- Monkey-patch loadExpAnalysis to show gallery and reset batch state ----
var _origLoadExpAnalysis = window.loadExpAnalysis;
window.loadExpAnalysis = function () {
    window.batchFetchSeq++;
    var bb = document.getElementById('batchStatsBox');
    if (bb) bb.style.display = 'none';
    var result = _origLoadExpAnalysis.apply(this, arguments);
    var ev = document.getElementById('extraViews');
    if (ev && window.getSelected && window.getSelected().length === 1) {
        ev.style.display = 'flex';
    }
    return result;
};

// ---- renderDataQuality — safe DOM textContent builder ----
window.renderDataQuality = function (rows) {
    var box = document.getElementById('dataQualityBox');
    if (!box || !rows || !rows.length) {
        if (box) box.style.display = 'none';
        return;
    }
    var kIR = window.getColumnName(rows[0], ['ir_temp', 'IR_Temp', 'ir']);
    var kTC = window.getColumnName(rows[0], ['tc_temp', 'TC_Temp', 'tc']);
    var kCyc = window.getColumnName(rows[0], ['cycle_num', 'Cycle', 'cycle']);
    var cycles = new Set(), irMissing = 0, tcMissing = 0;
    for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (!kIR || r[kIR] === undefined || r[kIR] === null || r[kIR] === '') irMissing++;
        if (!kTC || r[kTC] === undefined || r[kTC] === null || r[kTC] === '') tcMissing++;
        var c = kCyc ? parseInt(r[kCyc], 10) : NaN;
        if (Number.isFinite(c) && c >= 0) cycles.add(c);
    }
    var irArr = [], tcArr = [];
    rows.forEach(function (r) {
        var ir = kIR ? parseFloat(r[kIR]) : NaN;
        if (Number.isFinite(ir)) irArr.push(ir);
        var tc = kTC ? parseFloat(r[kTC]) : NaN;
        if (Number.isFinite(tc)) tcArr.push(tc);
    });
    var irMean = irArr.length ? (irArr.reduce(function (a, b) { return a + b; }, 0) / irArr.length) : null;
    var tcMean = tcArr.length ? (tcArr.reduce(function (a, b) { return a + b; }, 0) / tcArr.length) : null;
    var offset = (irMean !== null && tcMean !== null) ? Math.abs(irMean - tcMean) : null;

    var parts = [
        { l: 'Points', v: String(rows.length), c: 'dq-ok' },
        { l: 'Cycles', v: String(cycles.size), c: cycles.size > 0 ? 'dq-ok' : 'dq-warn' }
    ];
    if (irMissing || tcMissing) {
        parts.push({ l: 'Missing', v: 'IR ' + irMissing + ' / TC ' + tcMissing, c: 'dq-warn' });
    } else {
        parts.push({ l: 'Completeness', v: 'Full', c: 'dq-ok' });
    }
    if (offset !== null) {
        parts.push({ l: 'IR-TC offset', v: offset.toFixed(2) + ' °C', c: offset < 2 ? 'dq-ok' : offset < 5 ? 'dq-warn' : 'dq-bad' });
        parts.push({ l: 'Sensor', v: offset < 1 ? 'Good agreement' : offset < 3 ? 'Moderate offset' : 'Large offset', c: offset < 1 ? 'dq-ok' : offset < 3 ? 'dq-warn' : 'dq-bad' });
    }

    box.textContent = '';
    parts.forEach(function (p) {
        var item = document.createElement('span');
        item.className = 'dq-item ' + p.c;
        var strong = document.createElement('strong');
        strong.textContent = p.l + ':';
        item.appendChild(strong);
        item.appendChild(document.createTextNode(' ' + p.v));
        box.appendChild(item);
    });
    box.style.display = 'flex';
};

function renderBatchStatsMessage(bb, titleText, detailText) {
    if (!bb) return;
    bb.textContent = '';
    var heading = document.createElement('h4');
    heading.className = 'compare-title';
    heading.textContent = titleText;
    bb.appendChild(heading);
    if (detailText) {
        var p = document.createElement('p');
        p.className = 'compare-line';
        p.textContent = detailText;
        bb.appendChild(p);
    }
    bb.style.display = 'block';
}

function appendFullReportButton() {
    var actions = document.getElementById('statsBoxActions');
    if (!actions || document.getElementById('exportFullReportBtn')) return;
    var btn = document.createElement('button');
    btn.id = 'exportFullReportBtn';
    btn.type = 'button';
    btn.className = 'btn-export-summary';
    btn.appendChild(makeIconSvg('download'));
    btn.appendChild(document.createTextNode('Full report (CSV)'));
    btn.addEventListener('click', window.exportExperimentReport);
    actions.appendChild(btn);
}

// ---- Patch switchView to support gallery modes cleanly & safely ----
var _origSwitchView = window.switchView;
window.switchView = function (mode) {
    var bm = {
        expanded: 'btnExpanded',
        overlay: 'btnOverlay',
        advanced: 'btnAdvanced',
        rate: 'btnRate',
        lux: 'btnLux',
        sensor: 'btnSensor',
        batch: 'btnBatch'
    };

    if (mode !== 'batch') {
        window.batchFetchSeq++;
        var prevBatch = document.getElementById('batchStatsBox');
        if (prevBatch) prevBatch.style.display = 'none';
    }

    if (mode === 'rate' || mode === 'lux' || mode === 'sensor' || mode === 'batch') {
        window.currentViewMode = mode;
        var sb = document.getElementById('statsBox');
        if (sb) sb.style.display = 'none';
        setGalleryButtonStates(bm[mode]);

        var activeRows = (typeof window.getActiveCycleRows === 'function')
            ? window.getActiveCycleRows(window.currentData)
            : window.currentData;
        if (mode !== 'batch' && (!activeRows || !activeRows.length)) return;

        var ds = [], xLabel = '', title = '';

        if (mode === 'rate') {
            var kIR = window.getColumnName(activeRows[0], ['ir_temp', 'IR_Temp', 'ir']);
            var kCyc = window.getColumnName(activeRows[0], ['cycle_num', 'Cycle', 'cycle']);
            var kTime = window.getColumnName(activeRows[0], ['total_time', 'TotalTime', 'time']);
            var kState = window.getColumnName(activeRows[0], ['state_label', 'State', 'state']);
            var cycles = PTStats.groupDataByCycle(activeRows, kCyc);
            xLabel = 'Temperature (°C)';
            title = 'Heating Rate vs Temperature';
            var rateIdx = 0;
            Object.keys(cycles).forEach(function (cNum) {
                var cData = PTStats.filterPlottable(cycles[cNum], kState);
                if (cData.length < 3) return;
                var rates = [];
                for (var i = 1; i < cData.length; i++) {
                    var dt = cData[i][kTime] - cData[i - 1][kTime];
                    var y1 = parseFloat(cData[i][kIR]), y0 = parseFloat(cData[i - 1][kIR]);
                    if (dt > 0 && Number.isFinite(y1) && Number.isFinite(y0)) {
                        rates.push({ x: y1, y: (y1 - y0) / dt });
                    }
                }
                ds.push({ label: 'C' + cNum + ' IR Rate', data: rates, ptSample: rateIdx++, pointRadius: 3, tension: 0.2, showLine: false });
            });
            window.drawChart(ds, title, xLabel, 'IR heating rate (°C/s)');
            return;
        }

        if (mode === 'lux') {
            var kTimeL = window.getColumnName(activeRows[0], ['total_time', 'TotalTime', 'time']);
            xLabel = 'Elapsed Time (s)';
            title = 'Lux Profile — ' + window.currentExpName;
            var luxData = activeRows.map(function (d) {
                var raw = (d.current_lux !== undefined && d.current_lux !== null) ? d.current_lux : d.lux;
                if (raw === undefined || raw === null || raw === '') return null;
                var v = parseFloat(raw);
                var t = parseFloat(d[kTimeL]);
                return (Number.isFinite(v) && Number.isFinite(t)) ? { x: t, y: v } : null;
            }).filter(Boolean);
            ds.push({ label: 'Lux', data: luxData, ptChannel: 'lux', pointRadius: 0, tension: 0.3 });
            window.drawChart(ds, title, xLabel, 'Illuminance (lx)');
            return;
        }

        if (mode === 'sensor') {
            var kIRS = window.getColumnName(activeRows[0], ['ir_temp', 'IR_Temp', 'ir']);
            var kTCS = window.getColumnName(activeRows[0], ['tc_temp', 'TC_Temp', 'tc']);
            xLabel = 'IR Temp (°C)';
            title = 'Sensor Cross-Plot — ' + window.currentExpName;
            var cross = [];
            activeRows.forEach(function (d) {
                var ir = parseFloat(d[kIRS]), tc = parseFloat(d[kTCS]);
                if (Number.isFinite(ir) && Number.isFinite(tc)) cross.push({ x: ir, y: tc });
            });
            ds.push({ label: 'IR vs TC', data: cross, ptChannel: 'setpoint', pointRadius: 2.5, showLine: false });
            window.drawChart(ds, title, xLabel, 'TC temperature (°C)');
            return;
        }

        if (mode === 'batch') {
            var bSeq = ++window.batchFetchSeq;
            var aSeq = window.analysisFetchSeq;
            xLabel = 'Experiment Date';
            title = 'Batch Trend — IR Heating Slope Over Time';
            var bb = document.getElementById('batchStatsBox');
            var exps = (Array.isArray(window.filteredExperiments) && window.filteredExperiments.length)
                ? window.filteredExperiments
                : (Array.isArray(window.allExperiments) ? window.allExperiments : []);
            if (!exps.length) {
                renderBatchStatsMessage(bb, 'Batch Statistics', 'No archived experiments available to compute batch slopes.');
                return;
            }
            var scopeLabel = (Array.isArray(window.allExperiments) && exps.length < window.allExperiments.length)
                ? ('filtered batch (' + exps.length + ' of ' + window.allExperiments.length + ' runs)')
                : (exps.length + ' archived experiments');
            renderBatchStatsMessage(bb, 'Batch Statistics', 'Computing per-cycle IR heating slopes across ' + scopeLabel + '…');
            Promise.all(exps.map(function (exp) {
                var idStr = String(exp.id);
                var loadRows;
                if (window.experimentTraceCache && window.experimentTraceCache.has(idStr)) {
                    loadRows = Promise.resolve(window.experimentTraceCache.get(idStr));
                } else {
                    loadRows = fetch('/api/experiment/' + idStr).then(function (r) {
                        if (!r.ok) return null;
                        return r.json();
                    }).then(function (d) {
                        if (!d) return null;
                        var parsed = Array.isArray(d) ? d : (d.data || d.readings || []);
                        if (parsed && parsed.length && window.experimentTraceCache) {
                            window.experimentTraceCache.set(idStr, parsed);
                        }
                        return parsed;
                    });
                }
                return loadRows.then(function (rows) {
                    if (!rows || !rows.length) return null;
                    var kIr = window.getColumnName(rows[0], ['ir_temp', 'IR_Temp', 'ir']);
                    var kCy = window.getColumnName(rows[0], ['cycle_num', 'Cycle', 'cycle']);
                    var kTi = window.getColumnName(rows[0], ['total_time', 'TotalTime', 'time']);
                    var kSt = window.getColumnName(rows[0], ['state_label', 'State', 'state']);
                    var ss = PTStats.calculateSlopeStats(rows, kCy, kSt, kTi, kIr);
                    var xVal = new Date(exp.started_at || 0).getTime();
                    if (ss.n > 0 && Number.isFinite(ss.mean) && Number.isFinite(xVal)) {
                        return { x: xVal, y: ss.mean, id: exp.id, name: exp.sample_name || ('#' + exp.id) };
                    }
                    return null;
                }).catch(function () { return null; });
            })).then(function (items) {
                if (bSeq !== window.batchFetchSeq || aSeq !== window.analysisFetchSeq) return;
                var bp = items.filter(Boolean);
                bp.sort(function (a, b) { return a.x - b.x; });
                var bds = [];
                bp.forEach(function (b) {
                    bds.push({ label: b.name, expId: b.id, data: [{ x: b.x, y: b.y }], ptSample: bds.length, pointRadius: 5, showLine: false });
                });
                window.drawChart(bds, title, xLabel, 'IR heating rate (°C/s)', {
                    xTickFormatter: function (val) {
                        var dt = new Date(val);
                        if (Number.isNaN(dt.getTime())) return String(val);
                        return dt.toISOString().slice(0, 10);
                    },
                    onPointClick: function (ev, elements, chart) {
                        if (!elements || !elements.length || !chart) return;
                        var dsIdx = elements[0].datasetIndex;
                        var targetDs = chart.data && chart.data.datasets && chart.data.datasets[dsIdx];
                        if (targetDs && targetDs.expId !== undefined && typeof window.inspectExperiment === 'function') {
                            window.inspectExperiment(String(targetDs.expId));
                        }
                    }
                });
                if (bp.length === 0) {
                    renderBatchStatsMessage(bb, '0 experiments with usable slope data', 'Each cycle requires at least 3 heating-phase points.');
                } else if (bp.length === 1) {
                    renderBatchStatsMessage(bb, '1 experiment with usable slope data', 'Mean IR slope: ' + bp[0].y.toFixed(4) + ' °C/s (sample SD requires at least 2 runs). Click any point to inspect.');
                } else {
                    var sl = bp.map(function (b) { return b.y; });
                    var mn = sl.reduce(function (a, b) { return a + b; }, 0) / sl.length;
                    var sd = Math.sqrt(sl.reduce(function (a, b) { return a + Math.pow(b - mn, 2); }, 0) / (sl.length - 1));
                    renderBatchStatsMessage(bb, bp.length + ' experiments with usable slope data', 'Batch mean IR slope: ' + mn.toFixed(4) + ' °C/s · Sample SD: ± ' + sd.toFixed(4) + ' °C/s (n = ' + bp.length + ' runs) · Click a point to open run.');
                }
            });
            return;
        }
    }

    // Pass through to core expanded/overlay/advanced view
    var result = _origSwitchView.apply(this, arguments);
    setGalleryButtonStates(bm[mode] || null);
    if (mode === 'advanced') {
        appendFullReportButton();
    }
    if (window.currentData && window.currentData.length) {
        var dqRows = (typeof window.getActiveCycleRows === 'function')
            ? window.getActiveCycleRows(window.currentData)
            : window.currentData;
        window.renderDataQuality(dqRows);
    }
    return result;
};

// ---- Pure CSV report builder + export action ----
window.buildExperimentReportCsv = function (expId, expName, rows) {
    if (!rows || !rows.length) return '';
    var kIR = window.getColumnName(rows[0], ['ir_temp', 'IR_Temp', 'ir']);
    var kTC = window.getColumnName(rows[0], ['tc_temp', 'TC_Temp', 'tc']);
    var kCyc = window.getColumnName(rows[0], ['cycle_num', 'Cycle', 'cycle']);
    var kTime = window.getColumnName(rows[0], ['total_time', 'TotalTime', 'time']);
    var kState = window.getColumnName(rows[0], ['state_label', 'State', 'state']);
    var sIR = PTStats.calculateSlopeStats(rows, kCyc, kState, kTime, kIR);
    var sTC = PTStats.calculateSlopeStats(rows, kCyc, kState, kTime, kTC);
    var t0 = kTime ? parseFloat(rows[0][kTime]) : NaN;
    var tN = kTime ? parseFloat(rows[rows.length - 1][kTime]) : NaN;
    var rt = (Number.isFinite(t0) && Number.isFinite(tN)) ? Math.round(Math.max(0, tN - t0)) : '';
    var fmtNum = function (v) { return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : ''; };
    var idVal = (expId !== undefined && expId !== null) ? String(expId) : '';
    var out = [
        ['experiment_id', 'sample_name', 'sensor', 'n_cycles', 'cycle_slope_mean_C_per_s', 'cycle_slope_sd_C_per_s', 'n_data_points', 'runtime_s'],
        [idVal, expName || '', 'IR', sIR.n, fmtNum(sIR.mean), fmtNum(sIR.sd), rows.length, rt],
        [idVal, expName || '', 'TC', sTC.n, fmtNum(sTC.mean), fmtNum(sTC.sd), rows.length, rt]
    ];
    return out.map(function (r) { return r.map(window.csvEscape).join(','); }).join('\n');
};

window.exportExperimentReport = function () {
    if (!window.currentData || !window.currentData.length) {
        return window.notify && window.notify('Open an experiment analysis first.');
    }
    var activeRows = (typeof window.getActiveCycleRows === 'function')
        ? window.getActiveCycleRows(window.currentData)
        : window.currentData;
    var csv = window.buildExperimentReportCsv(window.currentExpId, window.currentExpName, activeRows);
    window.downloadTextFile('pt-kit_report_' + (window.currentExpName || 'exp').replace(/[^a-z0-9_-]+/gi, '_') + '.csv', csv);
};
})();
