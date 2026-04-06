// ═══════════════════════════════════════════════════════════════
// FB AUTO LOGOUT — KWAŚNY SOCIAL HOUSE
// Wersja zoptymalizowana pod Node.js/Playwright (page.evaluate)
// Wyniki zapisywane w window.__kwasny_result
// ═══════════════════════════════════════════════════════════════

(function() {
    'use strict';

    const LB = {
        dialogLabel: 'Alerty zabezpieczeń',
        panelDetails: 'Informacje o logowaniu',
        panelLogins: 'Logowania',
        panelAlerts: 'Alerty zabezpieczeń',
        btnBack: ['Wstecz', 'Powrót'],
        btnClose: 'Zamknij',
        btnCancel: 'Anuluj',
        btnSeeLogins: 'Zobacz logowania',
        btnLogout: 'Wyloguj się',
        reTime: /min|godz|temu|Ta sesja|sek|kilka|dzie[nń]|mies|tygodn/,
        currentSession: 'Ta sesja',
    };

    const P = { NONE: 0, ALERTS: 1, LOGINS: 2, DETAILS: 4, UNKNOWN: 8 };
    const CFG = { BASE: 60, DELAY: 110, MAX_FIBER: 10 };

    let totalLoggedOut = 0;
    const devicesLoggedOut = [];

    // ── HELPERS ──

    function wait(ms) {
        const jitter = ms * 0.2;
        const actual = ms + (Math.random() * jitter * 2 - jitter) | 0;
        return new Promise(r => setTimeout(r, actual));
    }

    // ── REACT INTERNALS ──

    function getProps(el) {
        const keys = Object.keys(el);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (k.startsWith('__reactProps')) {
                const val = el[k];
                if (val && typeof val === 'object') return val;
            }
        }
        return null;
    }

    function findHandler(el) {
        if (!el) return null;
        const props = getProps(el);
        if (props) {
            if (typeof props.onClick === 'function') return props.onClick;
            if (typeof props.onPointerDown === 'function') return props.onPointerDown;
            if (typeof props.onMouseDown === 'function') return props.onMouseDown;
        }
        // Fiber walk
        const keys = Object.keys(el);
        for (let i = 0; i < keys.length; i++) {
            if (!keys[i].startsWith('__reactFiber')) continue;
            let fiber = el[keys[i]];
            let depth = 0;
            while (fiber && depth < CFG.MAX_FIBER) {
                const mp = fiber.memoizedProps;
                if (mp) {
                    if (typeof mp.onClick === 'function') return mp.onClick;
                    if (typeof mp.onPointerDown === 'function') return mp.onPointerDown;
                }
                fiber = fiber.return;
                depth++;
            }
            break;
        }
        return null;
    }

    function click(el) {
        if (!el || !el.isConnected) return false;
        const h = findHandler(el);
        if (h) {
            try {
                h({
                    preventDefault: () => {},
                    stopPropagation: () => {},
                    nativeEvent: new MouseEvent('click', { bubbles: true }),
                    target: el, currentTarget: el, type: 'click',
                    bubbles: true, cancelable: true, button: 0,
                });
                return true;
            } catch (_) {}
        }
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
        return false;
    }

    // ── DIALOG ──

    function getDialog() {
        return document.querySelector(`div[aria-label="${LB.dialogLabel}"][role="dialog"]`)
            || document.querySelector('div[role="dialog"][aria-modal="true"]');
    }

    function getActiveSlide() {
        const d = getDialog();
        if (!d) return null;
        const all = d.querySelectorAll('div[style*="translateZ"]');
        for (let i = 0; i < all.length; i++) {
            const s = all[i].getAttribute('style') || '';
            if (s.includes('translateX(0%)') && s.includes('translateZ(1px)') && all[i].getAttribute('aria-hidden') !== 'true')
                return all[i];
        }
        return d;
    }

    function panel() {
        const slide = getActiveSlide();
        if (!slide) return P.NONE;
        const tw = document.createTreeWalker(slide, NodeFilter.SHOW_ELEMENT, {
            acceptNode(n) {
                return (n.tagName === 'H2' || (n.tagName === 'SPAN' && n.parentElement?.tagName === 'H2'))
                    ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            }
        });
        let node;
        while ((node = tw.nextNode())) {
            const t = node.textContent || '';
            if (t.includes(LB.panelDetails)) return P.DETAILS;
            if (t.includes(LB.panelLogins)) return P.LOGINS;
            if (t.includes(LB.panelAlerts)) return P.ALERTS;
        }
        return P.UNKNOWN;
    }

    // ── BUTTONS ──

    function btnByText(text, root) {
        root = root || getActiveSlide() || getDialog() || document;
        const btns = root.querySelectorAll('div[role="button"]');
        for (let i = 0; i < btns.length; i++) {
            const spans = btns[i].getElementsByTagName('span');
            for (let j = 0; j < spans.length; j++) {
                if (spans[j].textContent?.trim() === text) return btns[i];
            }
        }
        return null;
    }

    function btnByLabel(label, root) {
        root = root || getActiveSlide() || getDialog() || document;
        return root.querySelector(`[aria-label="${label}"][role="button"]`)
            || root.querySelector(`[aria-label="${label}"]`);
    }

    // ── SESSIONS ──

    function getSessions() {
        const slide = getActiveSlide();
        if (!slide) return [];
        const btns = slide.querySelectorAll('div[role="button"]');
        const sessions = [];
        const seen = new Set();
        for (let i = 0; i < btns.length; i++) {
            const btn = btns[i];
            if (!btn.isConnected) continue;
            const raw = btn.textContent || '';
            if (raw.length < 4) continue;
            const hasDot = raw.includes('·');
            const hasApp = raw.includes('Facebook') || raw.includes('Messenger');
            const hasTime = LB.reTime.test(raw);
            if (!(hasApp && hasTime && hasDot) && !(hasDot && (hasTime || raw.length > 10))) continue;
            const trimmed = raw.replace(/\s+/g, ' ').trim();
            const key = trimmed.substring(0, 80);
            if (seen.has(key)) continue;
            const isCurrent = raw.includes(LB.currentSession);
            let skip = false;
            for (let j = 0; j < sessions.length; j++) {
                if (sessions[j].el.contains(btn) || btn.contains(sessions[j].el)) { skip = true; break; }
            }
            if (skip) continue;
            seen.add(key);
            sessions.push({ el: btn, isCurrent, text: trimmed.substring(0, 120) });
        }
        return sessions;
    }

    // ── CONFIRM ──

    function hasConfirm() {
        return !!document.querySelector(`[aria-label="${LB.btnCancel}"]`)
            || document.querySelectorAll(`[aria-label="${LB.btnLogout}"][role="button"]`).length > 1;
    }

    function findConfirmBtn() {
        const all = document.querySelectorAll(`[aria-label="${LB.btnLogout}"][role="button"]`);
        const arr = Array.from(all).filter(e => e.isConnected);
        for (const b of arr) {
            let p = b.parentElement;
            for (let d = 0; d < 5 && p; d++) {
                if (p.querySelector(`[aria-label="${LB.btnCancel}"]`)) return b;
                p = p.parentElement;
            }
        }
        return arr.length > 1 ? arr[arr.length - 1] : null;
    }

    async function handleConfirm() {
        if (!hasConfirm()) return true;
        for (let attempt = 0; attempt < 3; attempt++) {
            const btn = findConfirmBtn();
            if (!btn) { await wait(CFG.BASE); continue; }
            click(btn);
            await wait(CFG.DELAY);
            if (!hasConfirm()) return true;
        }
        const cancelBtn = document.querySelector(`[aria-label="${LB.btnCancel}"][role="button"]`);
        if (cancelBtn) { click(cancelBtn); await wait(CFG.BASE * 2); }
        return false;
    }

    // ── NAVIGATION ──

    async function waitPanel(target, ms = 2500) {
        const end = performance.now() + ms;
        let interval = 40;
        while (performance.now() < end) {
            if (panel() === target) return true;
            await wait(interval);
            if (interval < 120) interval = (interval * 1.4) | 0;
        }
        return false;
    }

    async function goBack() {
        for (const label of LB.btnBack) {
            const btn = btnByLabel(label) || btnByText(label);
            if (btn) { click(btn); await wait(CFG.BASE); return true; }
        }
        return false;
    }

    async function goToAlerts() {
        if (panel() === P.ALERTS) return true;
        for (let i = 0; i < 4; i++) {
            if (!await goBack()) break;
            await wait(CFG.BASE);
            if (panel() === P.ALERTS) return true;
        }
        return panel() === P.ALERTS;
    }

    async function goToLogins() {
        if (panel() === P.LOGINS) return true;
        if (panel() !== P.ALERTS) {
            if (!await goToAlerts()) return false;
            await wait(CFG.BASE);
        }
        const btn = btnByText(LB.btnSeeLogins);
        if (!btn) return false;
        click(btn);
        return await waitPanel(P.LOGINS, 3500);
    }

    // ── LOGOUT ONE ──

    async function logoutOne(session) {
        if (!session.el.isConnected) return false;
        try { session.el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {}
        await wait(CFG.BASE);
        click(session.el);
        await wait(CFG.DELAY);
        await waitPanel(P.DETAILS, 2500);

        let logBtn = null;
        for (let i = 0; i < 3; i++) {
            logBtn = btnByLabel(LB.btnLogout) || btnByText(LB.btnLogout);
            if (logBtn?.isConnected) break;
            logBtn = null;
            await wait(CFG.BASE);
        }
        if (!logBtn) { await goBack(); return false; }

        click(logBtn);
        await wait(CFG.DELAY);

        for (let i = 0; i < 5; i++) {
            if (hasConfirm()) break;
            await wait(CFG.BASE);
        }

        const confirmed = await handleConfirm();
        if (hasConfirm()) {
            const c = document.querySelector(`[aria-label="${LB.btnCancel}"][role="button"]`);
            if (c) { click(c); await wait(CFG.BASE); }
        }
        for (let i = 0; i < 4 && hasConfirm(); i++) await wait(CFG.BASE);

        for (let i = 0; i < 3; i++) {
            if (panel() === P.LOGINS) break;
            await goBack();
            await wait(CFG.BASE);
        }

        return confirmed;
    }

    // ── MAIN ──

    async function main() {
        const maxCycles = 20;

        for (let cycle = 0; cycle < maxCycles; cycle++) {
            if (!await goToLogins()) {
                await wait(1000);
                continue;
            }

            await wait(200);
            let sessions = getSessions();
            let others = sessions.filter(s => !s.isCurrent);

            if (sessions.length === 0) {
                for (let retry = 0; retry < 4; retry++) {
                    await wait(300);
                    sessions = getSessions();
                    others = sessions.filter(s => !s.isCurrent);
                    if (sessions.length > 0) break;
                }
            }

            if (others.length === 0) break;

            while (true) {
                const fresh = getSessions().filter(x => !x.isCurrent);
                if (!fresh.length) break;

                const before = fresh.length;
                const target = fresh[0];

                // Parsuj info o urządzeniu
                const deviceInfo = {
                    name: target.text.split('·')[0]?.trim() || 'Nieznane',
                    location: target.text.split('·').slice(1).join('·').trim() || 'Nieznana lokalizacja',
                    fullText: target.text,
                };

                const success = await logoutOne(target);

                if (panel() !== P.LOGINS) {
                    await goToLogins();
                    await wait(200);
                }

                const after = getSessions().filter(x => !x.isCurrent).length;
                if (after < before) {
                    const diff = before - after;
                    totalLoggedOut += diff;
                    devicesLoggedOut.push(deviceInfo);
                }
                if (after === 0) break;
            }

            await goToAlerts();
            await wait(500);

            // Sprawdź czy jeszcze są
            if (!await goToLogins()) break;
            const finalCheck = getSessions().filter(s => !s.isCurrent);
            if (finalCheck.length === 0) break;
        }

        // Zapisz wynik
        window.__kwasny_result = {
            totalLoggedOut: totalLoggedOut,
            devices: devicesLoggedOut,
            timestamp: new Date().toISOString(),
        };
    }

    // START
    main().catch(err => {
        window.__kwasny_result = {
            totalLoggedOut: totalLoggedOut,
            devices: devicesLoggedOut,
            error: err.message,
            timestamp: new Date().toISOString(),
        };
    });

})();
