/* Parser-blocking by design: choose the palette before any stylesheet or chart. */
(function (root) {
    'use strict';
    const key = 'ptkit-theme';
    function initialTheme() {
        try {
            const saved = localStorage.getItem(key);
            if (saved === 'light' || saved === 'dark') return saved;
        } catch (_) { /* The browser may block storage. Still respect the OS. */ }
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    root.setAttribute('data-theme', initialTheme());

    function labelButton() {
        const button = document.getElementById('themeToggle');
        if (!button) return;
        const dark = root.getAttribute('data-theme') === 'dark';
        button.title = `Switch to ${dark ? 'light' : 'dark'} mode`;
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(dark));
    }
    function applyTheme(next) {
        root.setAttribute('data-theme', next);
        try { localStorage.setItem(key, next); } catch (_) { /* Session-only choice. */ }
        labelButton();
        repaint();
    }
    function reducedMotion() {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }
    function wipeOrigin() {
        const button = document.getElementById('themeToggle');
        const vw = window.innerWidth || root.clientWidth || 0;
        const vh = window.innerHeight || root.clientHeight || 0;
        if (button && typeof button.getBoundingClientRect === 'function') {
            const rect = button.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                return { cx, cy, r: Math.hypot(Math.max(cx, vw - cx), Math.max(cy, vh - cy)) };
            }
        }
        return { cx: vw, cy: 0, r: Math.hypot(vw, vh) };
    }
    let activeWipe = null;
    function toggle() {
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        if (activeWipe && typeof activeWipe.skipTransition === 'function') {
            try { activeWipe.skipTransition(); } catch (_) { /* Already finished. */ }
        }
        activeWipe = null;
        if (typeof document.startViewTransition !== 'function' || reducedMotion()) {
            root.classList?.remove('pt-wipe-to-light');
            applyTheme(next);
            return;
        }
        const toDark = next === 'dark';
        const { cx, cy, r } = wipeOrigin();
        root.classList?.toggle('pt-wipe-to-light', !toDark);
        let transition;
        try {
            transition = document.startViewTransition(() => applyTheme(next));
        } catch (_) {
            root.classList?.remove('pt-wipe-to-light');
            applyTheme(next);
            return;
        }
        activeWipe = transition;
        const cleanup = () => {
            if (activeWipe === transition) activeWipe = null;
            root.classList?.remove('pt-wipe-to-light');
        };
        if (transition && transition.ready && typeof transition.ready.then === 'function') {
            transition.ready.then(() => {
                if (typeof root.animate !== 'function') return;
                const clip = [`circle(0px at ${cx}px ${cy}px)`, `circle(${r}px at ${cx}px ${cy}px)`];
                root.animate(
                    { clipPath: toDark ? clip : [clip[1], clip[0]] },
                    {
                        duration: toDark ? 440 : 400,
                        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
                        fill: 'both',
                        pseudoElement: toDark ? '::view-transition-new(root)' : '::view-transition-old(root)',
                    },
                );
            }, () => {});
        }
        if (transition && transition.finished && typeof transition.finished.then === 'function') {
            transition.finished.then(cleanup, cleanup);
        } else {
            cleanup();
        }
    }
    function archiveCount(count) {
        const valid = Number.isSafeInteger(count) && count >= 0;
        for (const id of ['archiveCount', 'archiveCountMenu']) {
            const el = document.getElementById(id);
            if (!el) continue;
            el.hidden = !valid || count === 0;
            el.textContent = el.hidden ? '' : String(count);
            el.title = valid ? `${count} archived experiments` : 'Archive count unavailable';
        }
    }
    function status(id, text, state) {
        const el = document.getElementById(id);
        if (el.textContent !== text) el.textContent = text;
        el.setAttribute('data-status', state);
    }
    // Read-only presentation for the existing calibration poll, never an authorization gate.
    function calibrationStatus(data) {
        const sample = Array.isArray(data?.recent_data) ? data.recent_data.at(-1) : null;
        const age = data?.device?.age_seconds;
        const connected = data?.device?.connected;
        const timed = Number.isFinite(age) && age >= 0;
        let state = 'unknown';
        if (connected === false) state = 'disconnected';
        else if (sample && typeof sample === 'object' && !Array.isArray(sample) && timed && connected === true) {
            state = age >= 10 ? 'disconnected' : age >= 4 ? 'stale' : 'connected';
        }
        status('connStatus', `ESP32 ${state}`, state);
        // An idle gap between measurements is not evidence of a backend failure.
        if (data === undefined) status('backendStatus', 'Backend unknown', 'unknown');
        else status('backendStatus', data ? 'Backend online' : 'Backend offline', data ? 'connected' : 'disconnected');
        const hint = !sample ? 'waiting' : !timed ? 'unknown' : `${Math.floor(age)}s ago`;
        document.getElementById('sampleFreshness').textContent = `Sample: ${hint}`;
    }
    // Write to raw Chart.js configuration, not resolved option proxies. Keep the
    // zoom plugin, callbacks, dataset identities and user visibility untouched.
    const comparisons = ['ir', 'setpoint', 'plateau', 'lux', 'accent', 'ink-secondary'];
    const comparisonDashes = [[], [8, 4], [2, 4]];
    function paint(chart) {
        if (!chart || typeof getComputedStyle !== 'function') return;
        const css = getComputedStyle(root);
        const token = name => css.getPropertyValue('--pt-' + name).trim();
        const ink = token('ink-secondary');
        const options = chart.config?.options || chart.options;
        const plugins = options.plugins ??= {};
        const legend = plugins.legend ??= {};
        (legend.labels ??= {}).color = ink;
        (plugins.title ??= {}).color = token('ink');
        const tooltip = plugins.tooltip ??= {};
        tooltip.backgroundColor = token('ink');
        tooltip.titleColor = tooltip.bodyColor = tooltip.footerColor = token('surface');
        for (const scale of Object.values(options.scales || {})) {
            (scale.ticks ??= {}).color = ink;
            (scale.title ??= {}).color = ink;
            (scale.grid ??= {}).color = token('grid');
            (scale.border ??= {}).color = token('edge');
        }
        for (const ds of chart.data.datasets) {
            const channel = ds.ptSample == null ? ds.ptChannel : comparisons[ds.ptSample % comparisons.length];
            if (!channel) continue;
            const color = token(channel === 'accent' || channel === 'ink-secondary' ? channel : 'ch-' + channel);
            if (!color) continue;
            ds.borderColor = ds.ptBand ? 'transparent' : ds.ptCycle ? color + '99' : color;
            ds.backgroundColor = ds.ptBand || ds.fill ? color + '26' : color;
            if (channel === 'lux' && ds.ptSample == null) ds.borderDash = [2, 4];
            if (ds.ptSample != null) {
                const line = ds.showLine !== false;
                const pass = line ? Math.floor(ds.ptSample / comparisons.length) : 0;
                const dash = comparisonDashes[(ds.ptSample + pass) % comparisonDashes.length];
                // Add a short dash with a longer gap when the patterns would repeat.
                const repeat = Math.floor(pass / comparisonDashes.length);
                ds.borderDash = repeat ? [...dash, 4, 2 + 2 * repeat] : dash;
                if (line && ds.borderDash.length) ds.backgroundColor = 'transparent';
            }
        }
        chart.update('none');
    }
    function repaint() {
        if (typeof Chart === 'undefined') return;
        for (const chart of Object.values(Chart.instances || {})) paint(chart);
    }
    window.PTShell = { toggle, archiveCount, calibrationStatus, status, paint };
    document.addEventListener('DOMContentLoaded', function () {
        labelButton();
        const button = document.getElementById('themeToggle');
        if (button) button.addEventListener('click', toggle);
    }, { once: true });
})(document.documentElement);
