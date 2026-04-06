// -*- coding: utf-8 -*-
// browser_manager.js — Kwaśny AntyDetect Browser Manager (Playwright)
'use strict';

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { execSync, spawn } = require('child_process');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { SocksClient } = require('socks');
const db = require('./database');

// ═══════════════════════════════════════════════
// ACTIVE BROWSERS — per profile
// ═══════════════════════════════════════════════

const activeBrowsers = new Map(); // profileId → { browser, context, page, pid, proxyBridge, vnc }
const pendingLaunches = new Map(); // profileId → AbortController

// ═══════════════════════════════════════════════
// PER-PROFILE VNC — isolowany ekran dla każdego profilu
// ═══════════════════════════════════════════════

function getDisplayNum(profileId)   { return 100 + profileId; }          // :101, :102, ...
function getVncPort(profileId)      { return 5900 + getDisplayNum(profileId); } // 6001, 6002, ...
function getNoVncPort(profileId)    { return 6080 + profileId; }         // 6081, 6082, ...

/**
 * Uruchom izolowany Xvfb + x11vnc + websockify dla danego profilu.
 * Zwraca obiekt { displayNum, vncPort, noVncPort, processes } do późniejszego zamknięcia.
 */
function startProfileVnc(profileId, width = 1024, height = 768) {
    const displayNum  = getDisplayNum(profileId);
    const display     = `:${displayNum}`;
    const vncPort     = getVncPort(profileId);
    const noVncPort   = getNoVncPort(profileId);

    // Zabij ewentualne stare procesy dla tego display/portu
    try { execSync(`pkill -f "Xvfb ${display}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}
    try { execSync(`pkill -f "x11vnc.*-rfbport ${vncPort}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}
    try { execSync(`pkill -f "websockify.*${noVncPort}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}

    // Xvfb
    const xvfb = spawn('Xvfb', [display, '-screen', '0', `${width}x${height}x24`], {
        stdio: 'ignore', detached: true,
    });
    xvfb.unref();

    // Daj chwilę Xvfb na start
    execSync('sleep 0.5');

    // Fluxbox (window manager) — żeby okno miało ramki i dało się przesuwać
    const fluxbox = spawn('fluxbox', [], {
        stdio: 'ignore', detached: true,
        env: { ...process.env, DISPLAY: display },
    });
    fluxbox.unref();

    // x11vnc
    const x11vnc = spawn('x11vnc', [
        '-display', display, '-forever', '-nopw', '-shared',
        '-rfbport', String(vncPort),
    ], { stdio: 'ignore', detached: true });
    x11vnc.unref();

    execSync('sleep 0.3');

    // websockify + noVNC
    const novncPath = '/usr/share/novnc';
    const websockify = spawn('websockify', [
        '--web=' + novncPath, String(noVncPort), `localhost:${vncPort}`,
    ], { stdio: 'ignore', detached: true });
    websockify.unref();

    console.log(`[VNC] Profile ${profileId}: display=${display} vnc=:${vncPort} novnc=:${noVncPort}`);

    // Ustaw port noVNC jako publiczny w Codespaces (bez logowania GitHub)
    const csName = process.env.CODESPACE_NAME;
    if (csName) {
        try {
            execSync(`gh codespace ports visibility ${noVncPort}:public -c ${csName} 2>/dev/null`, { stdio: 'ignore', timeout: 10000 });
            console.log(`[VNC] Port ${noVncPort} ustawiony jako publiczny`);
        } catch {
            console.warn(`[VNC] Nie udało się ustawić portu ${noVncPort} jako publiczny — user może potrzebować logowania GitHub`);
        }
    }

    return {
        display,
        displayNum,
        vncPort,
        noVncPort,
        processes: { xvfb, fluxbox, x11vnc, websockify },
    };
}

/**
 * Zatrzymaj VNC stack dla profilu.
 */
function stopProfileVnc(vnc) {
    if (!vnc) return;
    for (const [name, proc] of Object.entries(vnc.processes)) {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
        try { proc.kill('SIGKILL'); } catch {}
    }
    // Fallback — kill by display/port
    try { execSync(`pkill -f "Xvfb ${vnc.display}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}
    try { execSync(`pkill -f "x11vnc.*-rfbport ${vnc.vncPort}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}
    try { execSync(`pkill -f "websockify.*${vnc.noVncPort}" 2>/dev/null`, { stdio: 'ignore' }); } catch {}
    console.log(`[VNC] Stopped VNC for display ${vnc.display}`);
}

/**
 * Generuj URL do noVNC dla danego profilu.
 */
function getBrowserAccessUrl(profileId) {
    const noVncPort = getNoVncPort(profileId);
    const csName = process.env.CODESPACE_NAME;
    const csDomain = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev';
    if (csName) {
        return `https://${csName}-${noVncPort}.${csDomain}/vnc.html?autoconnect=true&resize=scale&reconnect=true&reconnect_delay=500`;
    }
    return `http://localhost:${noVncPort}/vnc.html?autoconnect=true&resize=scale&reconnect=true`;
}

// ═══════════════════════════════════════════════
// SOCKS5 PROXY BRIDGE
// Chromium nie obsługuje SOCKS5 z auth — tworzymy
// lokalny HTTP CONNECT proxy który tuneluje przez SOCKS5
// ═══════════════════════════════════════════════

async function createProxyBridge(socksUrl) {
    const url = new URL(socksUrl);
    const proxyOpts = {
        host: url.hostname,
        port: parseInt(url.port),
        type: 5,
        userId: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
    };

    const server = http.createServer();

    // Handle CONNECT for HTTPS tunneling
    server.on('connect', (req, clientSocket, head) => {
        const [host, port] = req.url.split(':');
        SocksClient.createConnection({
            proxy: proxyOpts,
            command: 'connect',
            destination: { host, port: parseInt(port) || 443 },
            timeout: 15000,
        }).then(({ socket }) => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            socket.write(head);
            socket.pipe(clientSocket);
            clientSocket.pipe(socket);
            socket.on('error', () => clientSocket.destroy());
            clientSocket.on('error', () => socket.destroy());
        }).catch(() => {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            clientSocket.destroy();
        });
    });

    // Handle plain HTTP requests
    server.on('request', (req, res) => {
        const targetUrl = new URL(req.url);
        SocksClient.createConnection({
            proxy: proxyOpts,
            command: 'connect',
            destination: { host: targetUrl.hostname, port: parseInt(targetUrl.port) || 80 },
            timeout: 15000,
        }).then(({ socket }) => {
            const headers = Object.entries(req.headers)
                .filter(([k]) => k !== 'proxy-connection')
                .map(([k, v]) => `${k}: ${v}`)
                .join('\r\n');
            socket.write(`${req.method} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1\r\n${headers}\r\n\r\n`);
            req.pipe(socket);
            socket.pipe(res.socket);
            socket.on('error', () => res.socket.destroy());
        }).catch(() => {
            res.writeHead(502);
            res.end('Bad Gateway');
        });
    });

    server.on('error', () => {}); // suppress

    return new Promise((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            console.log(`[PROXY-BRIDGE] Listening on 127.0.0.1:${port}`);
            resolve({
                localUrl: `http://127.0.0.1:${port}`,
                port,
                close: () => { try { server.close(); } catch {} },
                server,
            });
        });
        server.on('error', reject);
    });
}

// Sprawdza czy proxy URL ma auth (user:pass)
function proxyHasAuth(proxyUrl) {
    try {
        const url = new URL(proxyUrl);
        return !!(url.username || url.password);
    } catch {
        return false;
    }
}

// ═══════════════════════════════════════════════
// USER AGENT GENERATORS
// ═══════════════════════════════════════════════

const UA_TEMPLATES = {
    'Windows 11': [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:{ffver}) Gecko/20100101 Firefox/{ffver}',
    ],
    'Windows 10': [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:{ffver}) Gecko/20100101 Firefox/{ffver}',
    ],
    'MacOS': [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:{ffver}) Gecko/20100101 Firefox/{ffver}',
    ],
    'Linux': [
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36',
        'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:{ffver}) Gecko/20100101 Firefox/{ffver}',
    ],
};

const CHROME_VERSIONS = ['120.0.6099.109', '121.0.6167.85', '122.0.6261.69', '123.0.6312.86', '124.0.6367.91', '125.0.6422.76'];
const FF_VERSIONS = ['121.0', '122.0', '123.0', '124.0', '125.0'];

function generateUserAgent(os) {
    const templates = UA_TEMPLATES[os] || UA_TEMPLATES['Windows 11'];
    const tpl = templates[Math.floor(Math.random() * templates.length)];
    const chromeVer = CHROME_VERSIONS[Math.floor(Math.random() * CHROME_VERSIONS.length)];
    const ffVer = FF_VERSIONS[Math.floor(Math.random() * FF_VERSIONS.length)];
    return tpl.replace('{ver}', chromeVer).replace(/{ffver}/g, ffVer);
}

// ═══════════════════════════════════════════════
// WEBGL VENDORS / RENDERERS
// ═══════════════════════════════════════════════

const WEBGL_VENDORS = {
    'Google Inc.': [
        'ANGLE (NVIDIA GeForce GTX 1060 Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (NVIDIA GeForce GTX 1660 Ti Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0)',
        'ANGLE (Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0)',
    ],
    'Google Inc. (Apple)': [
        'ANGLE (Apple, Apple M1, OpenGL 4.1)',
        'ANGLE (Apple, Apple M2, OpenGL 4.1)',
        'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)',
    ],
    'Mozilla': [
        'GeForce GTX 1060/PCIe/SSE2',
        'GeForce RTX 3060/PCIe/SSE2',
        'Radeon RX 580/PCIe/SSE2',
        'Mesa Intel(R) UHD Graphics 630',
    ],
};

function getRandomWebGLConfig() {
    const vendors = Object.keys(WEBGL_VENDORS);
    const vendor = vendors[Math.floor(Math.random() * vendors.length)];
    const renderers = WEBGL_VENDORS[vendor];
    const renderer = renderers[Math.floor(Math.random() * renderers.length)];
    return { vendor, renderer };
}

// ═══════════════════════════════════════════════
// PROXY TESTING
// ═══════════════════════════════════════════════

async function testProxy(proxyString) {
    const proxyUrl = proxyString.startsWith('socks5://') ? proxyString : `socks5://${proxyString}`;

    try {
        const agent = new SocksProxyAgent(proxyUrl);
        const start = Date.now();

        const body = await new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => reject(new Error('Timeout — proxy nie odpowiada (15s)')), 15000);
            const req = https.get('https://api.ipify.org?format=json', { agent, timeout: 12000 }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => { clearTimeout(timeoutId); resolve(data); });
                res.on('error', (e) => { clearTimeout(timeoutId); reject(e); });
            });
            req.on('error', (e) => { clearTimeout(timeoutId); reject(e); });
            req.on('timeout', () => { req.destroy(); clearTimeout(timeoutId); reject(new Error('Timeout połączenia')); });
        });

        const latency = Date.now() - start;
        let externalIp = 'Unknown';
        try {
            const json = JSON.parse(body);
            externalIp = json.ip || 'Unknown';
        } catch { externalIp = body.trim(); }

        return { success: true, externalIp, latency, proxyUrl };
    } catch (err) {
        return { success: false, error: err.message, proxyUrl };
    }
}

// ═══════════════════════════════════════════════
// ANTI-DETECT BROWSER LAUNCH
// ═══════════════════════════════════════════════

function cancelLaunch(profileId) {
    const ac = pendingLaunches.get(profileId);
    if (ac) {
        ac.abort();
        pendingLaunches.delete(profileId);
        return true;
    }
    return false;
}

function isLaunching(profileId) {
    return pendingLaunches.has(profileId);
}

async function launchProfile(profileId) {
    const profile = db.getProfile(profileId);
    if (!profile) return { success: false, error: 'Profil nie istnieje' };

    // Cancel any pending launch for this profile
    cancelLaunch(profileId);

    // Create AbortController for this launch
    const ac = new AbortController();
    const signal = ac.signal;
    pendingLaunches.set(profileId, ac);

    // Kill existing if running
    if (activeBrowsers.has(profileId)) {
        await stopProfile(profileId);
    }

    if (signal.aborted) { pendingLaunches.delete(profileId); return { success: false, error: 'Anulowano', cancelled: true }; }

    // Get proxy and validate
    let proxyConfig = null;
    let proxyInfo = 'Bez proxy';
    let proxyBridge = null;
    if (profile.proxy_id) {
        const proxy = db.getProxy(profile.proxy_id);
        if (proxy) {
            // Test proxy first
            const proxyTest = await testProxy(proxy.proxy_raw);
            if (signal.aborted) { pendingLaunches.delete(profileId); return { success: false, error: 'Anulowano', cancelled: true }; }
            if (!proxyTest.success) {
                pendingLaunches.delete(profileId);
                return { success: false, error: `Proxy nie działa: ${proxyTest.error}\n\nProxy: ${proxy.proxy_raw}\n\nZmień proxy w ustawieniach profilu lub usuń je.` };
            }

            // Chromium nie obsługuje SOCKS5 z auth — używamy bridge
            const fullUrl = proxy.proxy_full.startsWith('socks5://') ? proxy.proxy_full : `socks5://${proxy.proxy_full}`;
            if (proxyHasAuth(fullUrl)) {
                try {
                    proxyBridge = await createProxyBridge(fullUrl);
                    proxyConfig = { server: proxyBridge.localUrl };
                } catch (bridgeErr) {
                    pendingLaunches.delete(profileId);
                    return { success: false, error: `Nie udało się utworzyć proxy bridge: ${bridgeErr.message}` };
                }
            } else {
                // Proxy bez auth — Chromium obsługuje bezpośrednio
                proxyConfig = { server: fullUrl };
            }
            proxyInfo = `${proxy.proxy_raw} (${proxyTest.externalIp})`;
        }
    }

    // User data dir for persistence
    const userDataDir = path.join(__dirname, 'browser_data', `profile_${profileId}`);
    if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });

    const ua = profile.user_agent || generateUserAgent(profile.os);

    // Locale & timezone
    const locale = 'pl-PL';
    const timezone = 'Europe/Warsaw';

    // Screen size — use profile settings or sensible defaults
    const viewportWidth = profile.viewport_width || 1024;
    const viewportHeight = profile.viewport_height || 768;

    // ═══════════════════════════════════════════════
    // PER-PROFILE VIRTUAL DISPLAY — izolowany ekran
    // ═══════════════════════════════════════════════
    let vnc;
    try {
        vnc = startProfileVnc(profileId, viewportWidth, viewportHeight);
    } catch (err) {
        pendingLaunches.delete(profileId);
        if (proxyBridge) proxyBridge.close();
        return { success: false, error: `Nie udało się uruchomić wirtualnego ekranu: ${err.message}` };
    }

    // Anti-detect init scripts (will be injected into persistent context)
    const cpuCores = profile.cpu_cores || 4;
    const memoryGb = profile.memory_gb || 8;

    try {
        // ═══════════════════════════════════════════════
        // LAUNCH PERSISTENT CONTEXT — preserves cookies, localStorage, etc.
        // Uses the userDataDir so all profile data survives restarts
        // ═══════════════════════════════════════════════
        const launchOpts = {
            headless: false,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-blink-features=AutomationControlled',
                '--disable-infobars',
                '--disable-gpu',
                '--start-maximized',
                `--window-size=${viewportWidth},${viewportHeight}`,
            ],
            userAgent: ua,
            viewport: { width: viewportWidth, height: viewportHeight },
            locale,
            timezoneId: timezone,
            ignoreHTTPSErrors: true,
            javaScriptEnabled: true,
            permissions: [],
            // Izolowany display dla tego profilu
            env: { ...process.env, DISPLAY: vnc.display },
        };

        if (proxyConfig) {
            launchOpts.proxy = proxyConfig;
        }

        // WebRTC handling
        if (profile.webrtc === 'off' || profile.webrtc === 'Wyłączone UDP') {
            launchOpts.permissions = [];
        }

        if (signal.aborted) { pendingLaunches.delete(profileId); return { success: false, error: 'Anulowano', cancelled: true }; }

        // launchPersistentContext — one context, one browser, data saved to disk
        const context = await chromium.launchPersistentContext(userDataDir, launchOpts);

        // Check abort after launch — close immediately if cancelled
        if (signal.aborted) {
            await context.close().catch(() => {});
            if (proxyBridge) proxyBridge.close();
            stopProfileVnc(vnc);
            pendingLaunches.delete(profileId);
            return { success: false, error: 'Anulowano', cancelled: true };
        }

        // ═══════════════════════════════════════════════
        // ANTI-DETECT SCRIPTS — injected into persistent context
        // ═══════════════════════════════════════════════
        await context.addInitScript(() => {
            // Remove webdriver flag
            Object.defineProperty(navigator, 'webdriver', { get: () => false });
            // Chrome runtime
            window.chrome = { runtime: {}, loadTimes: () => {}, csi: () => {} };
            // Plugins
            Object.defineProperty(navigator, 'plugins', {
                get: () => [1, 2, 3, 4, 5],
            });
            // Languages
            Object.defineProperty(navigator, 'languages', {
                get: () => ['pl-PL', 'pl', 'en-US', 'en'],
            });
            // Platform
            Object.defineProperty(navigator, 'platform', {
                get: () => 'Win32',
            });
        });

        // Hardware & fingerprint spoofing
        await context.addInitScript(({ cores, mem, webrtcMode, canvasMode, webglMode, webglVendor, webglRenderer, webgpuMode, clientRectsMode }) => {
            // CPU
            Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => cores });
            // Memory
            if (navigator.deviceMemory !== undefined) {
                Object.defineProperty(navigator, 'deviceMemory', { get: () => mem });
            }

            // Canvas fingerprinting protection
            if (canvasMode === 'Noise') {
                const origToBlob = HTMLCanvasElement.prototype.toBlob;
                const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
                HTMLCanvasElement.prototype.toBlob = function(cb, type, quality) {
                    const ctx = this.getContext('2d');
                    if (ctx) {
                        const imgData = ctx.getImageData(0, 0, this.width, this.height);
                        for (let i = 0; i < imgData.data.length; i += 4) {
                            imgData.data[i] += Math.floor(Math.random() * 3) - 1;
                        }
                        ctx.putImageData(imgData, 0, 0);
                    }
                    return origToBlob.call(this, cb, type, quality);
                };
                HTMLCanvasElement.prototype.toDataURL = function(type, quality) {
                    const ctx = this.getContext('2d');
                    if (ctx) {
                        const imgData = ctx.getImageData(0, 0, this.width, this.height);
                        for (let i = 0; i < imgData.data.length; i += 4) {
                            imgData.data[i] += Math.floor(Math.random() * 3) - 1;
                        }
                        ctx.putImageData(imgData, 0, 0);
                    }
                    return origToDataURL.call(this, type, quality);
                };
            } else if (canvasMode === 'Off') {
                HTMLCanvasElement.prototype.toBlob = function(cb) { cb(null); };
                HTMLCanvasElement.prototype.toDataURL = function() { return ''; };
            }

            // WebGL spoofing
            if (webglMode !== 'Off') {
                const getParamOrig = WebGLRenderingContext.prototype.getParameter;
                WebGLRenderingContext.prototype.getParameter = function(param) {
                    if (param === 37445) return webglVendor || 'Google Inc.';
                    if (param === 37446) return webglRenderer || 'ANGLE (NVIDIA GeForce GTX 1060)';
                    if (webglMode === 'Noise' && param === 7938) return 'WebGL 1.0 (OpenGL ES 2.0 Chromium)';
                    return getParamOrig.call(this, param);
                };
                if (typeof WebGL2RenderingContext !== 'undefined') {
                    const getParam2Orig = WebGL2RenderingContext.prototype.getParameter;
                    WebGL2RenderingContext.prototype.getParameter = function(param) {
                        if (param === 37445) return webglVendor || 'Google Inc.';
                        if (param === 37446) return webglRenderer || 'ANGLE (NVIDIA GeForce GTX 1060)';
                        return getParam2Orig.call(this, param);
                    };
                }
            }

            // WebRTC
            if (webrtcMode === 'off' || webrtcMode === 'Wyłączone UDP') {
                const origRTC = window.RTCPeerConnection;
                window.RTCPeerConnection = function() { throw new Error('WebRTC disabled'); };
                window.RTCPeerConnection.prototype = origRTC.prototype;
                if (window.webkitRTCPeerConnection) {
                    window.webkitRTCPeerConnection = window.RTCPeerConnection;
                }
            }

            // Client Rects
            if (clientRectsMode === 'Noise') {
                const origGetRect = Element.prototype.getBoundingClientRect;
                Element.prototype.getBoundingClientRect = function() {
                    const rect = origGetRect.call(this);
                    const noise = () => Math.random() * 0.1 - 0.05;
                    return new DOMRect(
                        rect.x + noise(), rect.y + noise(),
                        rect.width + noise(), rect.height + noise()
                    );
                };
            }

            // WebGPU disable
            if (webgpuMode === 'Off' && navigator.gpu) {
                Object.defineProperty(navigator, 'gpu', { get: () => undefined });
            }
        }, {
            cores: cpuCores,
            mem: memoryGb,
            webrtcMode: profile.webrtc,
            canvasMode: profile.canvas,
            webglMode: profile.webgl,
            webglVendor: profile.webgl_vendor,
            webglRenderer: profile.webgl_renderer,
            webgpuMode: profile.webgpu,
            clientRectsMode: profile.client_rects,
        });

        // Inject custom favicon (banner) on every page
        const faviconPath = path.join(__dirname, 'favicon.png');
        if (fs.existsSync(faviconPath)) {
            const faviconB64 = fs.readFileSync(faviconPath).toString('base64');
            const faviconDataUrl = `data:image/png;base64,${faviconB64}`;
            await context.addInitScript((iconUrl) => {
                function setFavicon() {
                    document.querySelectorAll('link[rel*="icon"]').forEach(el => el.remove());
                    const link = document.createElement('link');
                    link.rel = 'icon';
                    link.type = 'image/png';
                    link.href = iconUrl;
                    document.head.appendChild(link);
                    document.title = 'KwaśnySocialHouse';
                }
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', setFavicon);
                } else {
                    setFavicon();
                }
                new MutationObserver(setFavicon).observe(document.head || document.documentElement, { childList: true, subtree: true });
            }, faviconDataUrl);
        }

        // Import cookies if available (only on first launch, persistent context keeps them)
        if (profile.cookies) {
            try {
                const cookies = JSON.parse(profile.cookies);
                if (Array.isArray(cookies) && cookies.length > 0) {
                    await context.addCookies(cookies);
                }
            } catch {}
        }

        // Check abort after anti-detect setup
        if (signal.aborted) {
            await context.close().catch(() => {});
            if (proxyBridge) proxyBridge.close();
            stopProfileVnc(vnc);
            pendingLaunches.delete(profileId);
            return { success: false, error: 'Anulowano', cancelled: true };
        }

        // Get existing page or create new one
        let page = context.pages()[0];
        if (!page) {
            page = await context.newPage();
        }

        // Navigate to Google
        await page.goto('https://www.google.com', { timeout: 30000, waitUntil: 'domcontentloaded' });

        // Check abort after navigation
        if (signal.aborted) {
            await context.close().catch(() => {});
            if (proxyBridge) proxyBridge.close();
            stopProfileVnc(vnc);
            pendingLaunches.delete(profileId);
            return { success: false, error: 'Anulowano', cancelled: true };
        }

        // Get browser PID
        let pid = null;
        try { pid = context.browser()?.process?.()?.pid || null; } catch {}

        pendingLaunches.delete(profileId);
        // Store context as both browser and context — context.close() closes everything
        activeBrowsers.set(profileId, { browser: context, context, page, pid, proxyBridge, vnc });
        db.updateProfile(profileId, {
            status: 'running',
            browser_pid: pid,
            user_agent: ua,
            last_started: new Date().toISOString(),
        });

        return {
            success: true,
            pid,
            userAgent: ua,
            proxy: proxyInfo,
            viewport: `${viewportWidth}x${viewportHeight}`,
            browserUrl: getBrowserAccessUrl(profileId),
        };
    } catch (err) {
        pendingLaunches.delete(profileId);
        if (proxyBridge) proxyBridge.close();
        stopProfileVnc(vnc);
        if (signal.aborted) return { success: false, error: 'Anulowano', cancelled: true };
        return { success: false, error: err.message };
    }
}

// ═══════════════════════════════════════════════
// STOP PROFILE
// ═══════════════════════════════════════════════

async function stopProfile(profileId) {
    const entry = activeBrowsers.get(profileId);
    if (!entry) {
        db.updateProfile(profileId, { status: 'stopped', browser_pid: null });
        return { success: true, message: 'Profil nie był uruchomiony' };
    }

    try {
        // Export cookies before closing
        const cookies = await entry.context.cookies();
        db.updateProfile(profileId, { cookies: JSON.stringify(cookies) });
    } catch {}

    try {
        await entry.browser.close();
    } catch {}

    // Close proxy bridge if exists
    if (entry.proxyBridge) {
        entry.proxyBridge.close();
    }

    // Stop per-profile VNC stack
    stopProfileVnc(entry.vnc);

    activeBrowsers.delete(profileId);
    db.updateProfile(profileId, { status: 'stopped', browser_pid: null, fb_logged_in: 0 });

    return { success: true, message: 'Profil zatrzymany' };
}

// ═══════════════════════════════════════════════
// FACEBOOK DETECTION
// ═══════════════════════════════════════════════

async function checkFacebookLogin(profileId) {
    const entry = activeBrowsers.get(profileId);
    if (!entry) return { loggedIn: false, error: 'Profil nie jest uruchomiony' };

    try {
        const page = entry.page;
        await page.goto('https://www.facebook.com', { timeout: 20000, waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2000);

        // Check if logged in by looking for specific elements
        const isLoggedIn = await page.evaluate(() => {
            // If we see login form → not logged in
            const loginForm = document.querySelector('form[data-testid="royal_login_form"]') ||
                              document.querySelector('#email') ||
                              document.querySelector('input[name="email"]');
            if (loginForm) return false;

            // If we see user menu or navigation → logged in
            const navBar = document.querySelector('[role="navigation"]') ||
                           document.querySelector('[aria-label="Facebook"]') ||
                           document.querySelector('[data-testid="Keycommand_wrapper_Feed"]');
            return !!navBar;
        });

        db.updateProfile(profileId, { fb_logged_in: isLoggedIn ? 1 : 0 });
        return { loggedIn: isLoggedIn };
    } catch (err) {
        return { loggedIn: false, error: err.message };
    }
}

// ═══════════════════════════════════════════════
// FB AUTO-LOGOUT — INJECT SCRIPT
// ═══════════════════════════════════════════════

async function runFbAutoLogout(profileId, onUpdate) {
    const entry = activeBrowsers.get(profileId);
    if (!entry) return { success: false, error: 'Profil nie jest uruchomiony' };

    try {
        const page = entry.page;

        // Navigate to Messenger settings → E2E → Security alerts
        await page.goto('https://www.facebook.com/messages', {
            timeout: 30000,
            waitUntil: 'networkidle',
        });
        await page.waitForTimeout(3000);

        if (onUpdate) onUpdate('📍 Otwieram Messenger...');

        // Click settings (3 dots / gear)
        const settingsBtn = await page.$('[aria-label="Ustawienia, pomoc itp."], [aria-label="Settings, help and more"], [aria-controls="mw-inbox-settings-menu"]');
        if (settingsBtn) {
            await settingsBtn.click();
            await page.waitForTimeout(1500);
        }

        if (onUpdate) onUpdate('⚙️ Otwieram ustawienia...');

        // Look for "W pełni szyfrowane czaty" / "End-to-end encrypted chats"
        const e2eLink = await page.evaluate(() => {
            const spans = document.querySelectorAll('span');
            for (const span of spans) {
                const text = span.textContent?.trim();
                if (text && (text.includes('W pełni szyfrowane czaty') ||
                             text.includes('End-to-end encrypted chats'))) {
                    return true;
                }
            }
            return false;
        });

        if (e2eLink) {
            await page.evaluate(() => {
                const spans = document.querySelectorAll('span');
                for (const span of spans) {
                    const text = span.textContent?.trim();
                    if (text && (text.includes('W pełni szyfrowane czaty') ||
                                 text.includes('End-to-end encrypted chats'))) {
                        const btn = span.closest('[role="button"], [role="menuitem"], div[tabindex]');
                        if (btn) btn.click();
                        break;
                    }
                }
            });
            await page.waitForTimeout(2000);
        }

        if (onUpdate) onUpdate('🔐 Szukam alertów zabezpieczeń...');

        // Look for "Alerty zabezpieczeń" / "Security alerts"
        const alertsResult = await page.evaluate(() => {
            const spans = document.querySelectorAll('span');
            for (const span of spans) {
                const text = span.textContent?.trim();
                if (text && (text.includes('Alerty zabezpieczeń') ||
                             text.includes('Security alerts') ||
                             text.includes('Wyświetl alerty'))) {
                    const btn = span.closest('[role="button"], [role="menuitem"], div[tabindex]');
                    if (btn) { btn.click(); return true; }
                }
            }
            return false;
        });

        if (!alertsResult) {
            if (onUpdate) onUpdate('❌ Nie znaleziono alertów zabezpieczeń');
            return { success: false, error: 'Nie znaleziono alertów zabezpieczeń' };
        }

        await page.waitForTimeout(2000);
        if (onUpdate) onUpdate('🔍 Szukam sesji do wylogowania...');

        // Now inject the auto-logout script
        const scriptPath = path.join(__dirname, '..', 'fb-auto-logout-console-v14.js');
        let script = '';
        if (fs.existsSync(scriptPath)) {
            script = fs.readFileSync(scriptPath, 'utf8');
        } else {
            // Fallback to local
            const localPath = path.join(__dirname, 'fb_autologout.js');
            if (fs.existsSync(localPath)) {
                script = fs.readFileSync(localPath, 'utf8');
            }
        }

        if (!script) {
            return { success: false, error: 'Brak skryptu auto-logout' };
        }

        // Run the script in page context
        const result = await page.evaluate((scriptCode) => {
            // We need to adapt the script - it's an IIFE, so we wrap it
            try {
                eval(scriptCode);
                return { injected: true };
            } catch (e) {
                return { injected: false, error: e.message };
            }
        }, script);

        if (result.injected) {
            if (onUpdate) onUpdate('✅ Skrypt auto-logout uruchomiony!');
            
            // Monitor progress
            let totalLogouts = 0;
            for (let i = 0; i < 60; i++) { // Monitor for max 5 min
                await page.waitForTimeout(5000);
                try {
                    const status = await page.evaluate(() => {
                        return typeof totalLoggedOut !== 'undefined' ? totalLoggedOut : 0;
                    });
                    if (status > totalLogouts) {
                        totalLogouts = status;
                        if (onUpdate) onUpdate(`🔄 Wylogowano ${totalLogouts} sesji...`);
                    }
                } catch { break; }
            }

            return {
                success: true,
                loggedOut: totalLogouts,
                message: `Wylogowano ${totalLogouts} sesji`,
            };
        }

        return { success: false, error: result.error || 'Nie udało się wstrzyknąć skryptu' };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

// ═══════════════════════════════════════════════
// COOKIE EXPORT/IMPORT
// ═══════════════════════════════════════════════

async function exportCookies(profileId) {
    const entry = activeBrowsers.get(profileId);
    if (!entry) {
        // Try from DB
        const profile = db.getProfile(profileId);
        if (profile?.cookies) return { success: true, cookies: profile.cookies };
        return { success: false, error: 'Profil nie jest uruchomiony' };
    }

    try {
        const cookies = await entry.context.cookies();
        const json = JSON.stringify(cookies, null, 2);
        db.updateProfile(profileId, { cookies: json });
        return { success: true, cookies: json, count: cookies.length };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

async function importCookies(profileId, cookieJson) {
    try {
        const cookies = JSON.parse(cookieJson);
        if (!Array.isArray(cookies)) return { success: false, error: 'Format musi być tablicą JSON' };

        db.updateProfile(profileId, { cookies: cookieJson });

        const entry = activeBrowsers.get(profileId);
        if (entry) {
            await entry.context.addCookies(cookies);
        }

        return { success: true, count: cookies.length };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

// ═══════════════════════════════════════════════
// PROXY REFRESH (change IP)
// ═══════════════════════════════════════════════

async function refreshProxy(profileId) {
    const entry = activeBrowsers.get(profileId);
    if (!entry) return { success: false, error: 'Profil nie jest uruchomiony' };

    const profile = db.getProfile(profileId);
    if (!profile?.proxy_id) return { success: false, error: 'Brak proxy w profilu' };

    try {
        // Save cookies, close, reopen with same proxy (new IP)
        const cookies = await entry.context.cookies();
        await entry.browser.close();
        activeBrowsers.delete(profileId);

        // Save cookies
        db.updateProfile(profileId, { cookies: JSON.stringify(cookies) });

        // Relaunch
        const result = await launchProfile(profileId);
        if (!result.success) return result;

        // Test new IP
        const newEntry = activeBrowsers.get(profileId);
        if (newEntry) {
            try {
                await newEntry.page.goto('https://api.ipify.org?format=json', { timeout: 15000 });
                const body = await newEntry.page.textContent('body');
                const ip = JSON.parse(body).ip;
                return { success: true, newIp: ip };
            } catch {
                return { success: true, newIp: 'Unknown' };
            }
        }

        return result;
    } catch (err) {
        return { success: false, error: err.message };
    }
}

// ═══════════════════════════════════════════════
// IS RUNNING
// ═══════════════════════════════════════════════

function isProfileRunning(profileId) {
    return activeBrowsers.has(profileId);
}

function getRunningProfiles() {
    return [...activeBrowsers.keys()];
}

// ═══════════════════════════════════════════════
// CLEANUP ALL
// ═══════════════════════════════════════════════

async function cleanupAll() {
    for (const [profileId] of activeBrowsers) {
        await stopProfile(profileId);
    }
}

module.exports = {
    generateUserAgent,
    getRandomWebGLConfig,
    testProxy,
    launchProfile,
    cancelLaunch,
    isLaunching,
    stopProfile,
    checkFacebookLogin,
    runFbAutoLogout,
    exportCookies,
    importCookies,
    refreshProxy,
    isProfileRunning,
    getRunningProfiles,
    cleanupAll,
    getBrowserAccessUrl,
};
