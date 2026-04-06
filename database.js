// -*- coding: utf-8 -*-
// database.js — KwasnySocialHouse SQLite (better-sqlite3)
'use strict';

const Database = require('better-sqlite3');
const path = require('path');
const { DATABASE_NAME } = require('./config');

let db = null;

function getDb() {
    if (!db) {
        db = new Database(path.join(__dirname, DATABASE_NAME));
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        db.pragma('synchronous = NORMAL');
        db.pragma('cache_size = -32000');
        db.pragma('mmap_size = 268435456');
        db.pragma('temp_store = MEMORY');
    }
    return db;
}

// ═══════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════

function initDb() {
    const d = getDb();

    d.exec(`
        CREATE TABLE IF NOT EXISTS users (
            user_id INTEGER PRIMARY KEY,
            username TEXT,
            created_date TEXT,
            verified INTEGER DEFAULT 0,
            balance REAL DEFAULT 0,
            ltc_address TEXT,
            last_application TEXT,
            last_rejection TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS blik_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            amount REAL,
            code TEXT,
            status TEXT DEFAULT 'pending',
            cashouter_id INTEGER,
            group_message_id INTEGER,
            created_date TEXT,
            updated_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS withdrawals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            amount REAL,
            ltc_address TEXT,
            status TEXT DEFAULT 'pending',
            created_date TEXT,
            updated_date TEXT,
            processed_by INTEGER
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS admin_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_id INTEGER,
            action TEXT,
            details TEXT,
            created_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS statistics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT UNIQUE,
            total_deposits REAL DEFAULT 0,
            total_withdrawals REAL DEFAULT 0,
            new_users INTEGER DEFAULT 0,
            active_users INTEGER DEFAULT 0
        )
    `);

    // ═══════════ TABELE DLA "COŚ CIEKAWEGO" ═══════════

    d.exec(`
        CREATE TABLE IF NOT EXISTS license_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            key TEXT UNIQUE NOT NULL,
            duration_days INTEGER NOT NULL,
            status TEXT DEFAULT 'unused',
            created_by INTEGER,
            used_by INTEGER,
            created_date TEXT,
            used_date TEXT,
            expires_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS user_access (
            user_id INTEGER PRIMARY KEY,
            access_expires TEXT,
            key_id INTEGER
        )
    `);

    // Migration: add duration_minutes column
    try { d.exec('ALTER TABLE license_keys ADD COLUMN duration_minutes INTEGER DEFAULT 0'); } catch (e) { /* column already exists */ }

    // Migration: add group_message_id to blik_codes
    try { d.exec('ALTER TABLE blik_codes ADD COLUMN group_message_id INTEGER DEFAULT NULL'); } catch (e) { /* already exists */ }

    // Migration: add hwid and activated_at to user_access (for native client)
    try { d.exec('ALTER TABLE user_access ADD COLUMN hwid TEXT DEFAULT NULL'); } catch (e) { /* already exists */ }
    try { d.exec('ALTER TABLE user_access ADD COLUMN activated_at TEXT DEFAULT NULL'); } catch (e) { /* already exists */ }

    // ═══════════ NATIVE CLIENT: SESSIONS, ANNOUNCEMENTS, CLIENT PROXIES/PROFILES ═══════════

    d.exec(`
        CREATE TABLE IF NOT EXISTS client_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hwid TEXT NOT NULL,
            profile_id INTEGER,
            profile_name TEXT,
            action TEXT,
            ip TEXT,
            started_at TEXT,
            stopped_at TEXT,
            duration_minutes INTEGER DEFAULT 0,
            status TEXT DEFAULT 'active',
            created_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS announcements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            message TEXT,
            priority TEXT DEFAULT 'info',
            active INTEGER DEFAULT 1,
            created_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS client_proxies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hwid TEXT NOT NULL,
            proxy_raw TEXT NOT NULL,
            external_ip TEXT,
            latency_ms REAL,
            country TEXT,
            status TEXT DEFAULT 'active',
            created_date TEXT
        )
    `);

    d.exec(`
        CREATE TABLE IF NOT EXISTS client_profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hwid TEXT NOT NULL,
            name TEXT NOT NULL,
            os TEXT DEFAULT 'windows',
            user_agent TEXT,
            proxy TEXT,
            viewport_w INTEGER DEFAULT 1920,
            viewport_h INTEGER DEFAULT 1080,
            cpu_cores INTEGER DEFAULT 8,
            memory_gb INTEGER DEFAULT 16,
            webrtc TEXT DEFAULT 'off',
            canvas TEXT DEFAULT 'Noise',
            webgl TEXT DEFAULT 'Noise',
            webgl_vendor TEXT,
            webgl_renderer TEXT,
            created_date TEXT,
            last_synced TEXT
        )
    `);

    // ═══════════ TABELE DLA PROXY ═══════════

    d.exec(`
        CREATE TABLE IF NOT EXISTS user_proxies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            proxy_raw TEXT NOT NULL,
            proxy_full TEXT NOT NULL,
            external_ip TEXT,
            latency_ms REAL,
            status TEXT DEFAULT 'active',
            created_date TEXT
        )
    `);

    // ═══════════ TABELE DLA PROFILI ANTYDETEKCYJNYCH ═══════════

    d.exec(`
        CREATE TABLE IF NOT EXISTS browser_profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            proxy_id INTEGER,
            os TEXT DEFAULT 'Windows 11',
            user_agent TEXT,
            cookies TEXT,
            webrtc TEXT DEFAULT 'Real',
            canvas TEXT DEFAULT 'Noise',
            webgl TEXT DEFAULT 'Noise',
            webgl_vendor TEXT,
            webgl_renderer TEXT,
            webgpu TEXT DEFAULT 'On',
            client_rects TEXT DEFAULT 'Noise',
            cpu_cores INTEGER DEFAULT 4,
            memory_gb INTEGER DEFAULT 8,
            mac_address TEXT DEFAULT 'off',
            device_name TEXT DEFAULT 'off',
            fonts TEXT DEFAULT 'auto',
            status TEXT DEFAULT 'stopped',
            browser_pid INTEGER,
            fb_logged_in INTEGER DEFAULT 0,
            fb_sessions_data TEXT,
            created_date TEXT,
            last_started TEXT
        )
    `);

    // Domyślne ustawienia
    const defaults = [
        ['blik_status', 'on'],
        ['blik_limit', '1000'],
        ['blik_expiry_hours', '24'],
        ['withdrawal_fee', '0'],
        ['minimum_deposit', '200'],
        ['minimum_withdrawal', '50'],
    ];
    const ins = d.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of defaults) ins.run(k, v);

    // Performance indexes (IF NOT EXISTS — safe to re-run)
    d.exec(`
        CREATE INDEX IF NOT EXISTS idx_blik_status ON blik_codes(status);
        CREATE INDEX IF NOT EXISTS idx_blik_user ON blik_codes(user_id);
        CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);
        CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id);
        CREATE INDEX IF NOT EXISTS idx_user_access_hwid ON user_access(hwid);
        CREATE INDEX IF NOT EXISTS idx_user_access_key ON user_access(key_id);
        CREATE INDEX IF NOT EXISTS idx_license_keys_key ON license_keys(key);
        CREATE INDEX IF NOT EXISTS idx_license_keys_status ON license_keys(status);
        CREATE INDEX IF NOT EXISTS idx_client_sessions_hwid ON client_sessions(hwid);
        CREATE INDEX IF NOT EXISTS idx_client_profiles_hwid ON client_profiles(hwid);
        CREATE INDEX IF NOT EXISTS idx_client_proxies_hwid ON client_proxies(hwid);
    `);

    console.log('[DB] Database initialized');
}

// ═══════════════════════════════════════════════
// USERS
// ═══════════════════════════════════════════════

function getUser(userId) {
    return getDb().prepare('SELECT * FROM users WHERE user_id = ?').get(userId) || null;
}

function createUser(userId, username) {
    try {
        getDb().prepare(
            'INSERT INTO users (user_id, username, created_date) VALUES (?, ?, ?)'
        ).run(userId, username, new Date().toISOString());
        return true;
    } catch (e) {
        if (e.message.includes('UNIQUE')) return false;
        console.error('[DB] createUser error:', e.message);
        return false;
    }
}

function updateUser(userId, fields) {
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        params.push(v);
    }
    if (!sets.length) return;
    params.push(userId);
    getDb().prepare(`UPDATE users SET ${sets.join(', ')} WHERE user_id = ?`).run(...params);
}

function getAllUsers() {
    return getDb().prepare('SELECT * FROM users ORDER BY created_date DESC').all();
}

function searchUsers(query) {
    if (/^\d+$/.test(query)) {
        return getDb().prepare('SELECT * FROM users WHERE user_id = ?').all(parseInt(query));
    }
    return getDb().prepare('SELECT * FROM users WHERE username LIKE ?').all(`%${query}%`);
}

function canApplyAgain(userId) {
    const user = getUser(userId);
    if (!user || !user.last_rejection) return true;
    const diff = Date.now() - new Date(user.last_rejection).getTime();
    return diff >= 12 * 3600 * 1000;
}

// ═══════════════════════════════════════════════
// SETTINGS
// ═══════════════════════════════════════════════

function getSetting(key) {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : null;
}

function updateSetting(key, value) {
    getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
}

// ═══════════════════════════════════════════════
// BLIK CODES
// ═══════════════════════════════════════════════

function addBlikCode(userId, amount, code) {
    const now = new Date().toISOString();
    // Sprawdź duplikat
    const existing = getDb().prepare(
        "SELECT id FROM blik_codes WHERE code = ? AND status IN ('pending','taken','processing')"
    ).get(code);
    if (existing) return null;

    const info = getDb().prepare(
        'INSERT INTO blik_codes (user_id, amount, code, created_date, updated_date) VALUES (?,?,?,?,?)'
    ).run(userId, amount, code, now, now);
    return info.lastInsertRowid;
}

function getBlikCode(codeId) {
    return getDb().prepare('SELECT * FROM blik_codes WHERE id = ?').get(codeId) || null;
}

function updateBlikCodeGroupMsgId(codeId, msgId) {
    getDb().prepare('UPDATE blik_codes SET group_message_id=? WHERE id=?').run(msgId, codeId);
}

function updateBlikCodeStatus(codeId, status, cashouterId = null) {
    const now = new Date().toISOString();
    if (cashouterId) {
        getDb().prepare('UPDATE blik_codes SET status=?, cashouter_id=?, updated_date=? WHERE id=?')
            .run(status, cashouterId, now, codeId);
    } else {
        getDb().prepare('UPDATE blik_codes SET status=?, updated_date=? WHERE id=?')
            .run(status, now, codeId);
    }
}

function getUserBlikCodes(userId, limit = 10) {
    return getDb().prepare('SELECT * FROM blik_codes WHERE user_id = ? ORDER BY created_date DESC LIMIT ?')
        .all(userId, limit);
}

function getPendingBlikCodes() {
    return getDb().prepare("SELECT * FROM blik_codes WHERE status = 'pending' ORDER BY created_date DESC").all();
}

function checkExpiredBlikCodes() {
    const hours = parseInt(getSetting('blik_expiry_hours') || '24');
    const cutoff = new Date(Date.now() - hours * 3600000).toISOString();
    const info = getDb().prepare(
        "UPDATE blik_codes SET status='expired' WHERE status='pending' AND datetime(created_date) < datetime(?)"
    ).run(cutoff);
    return info.changes;
}

// ═══════════════════════════════════════════════
// WITHDRAWALS
// ═══════════════════════════════════════════════

function addWithdrawal(userId, amount, ltcAddress) {
    const now = new Date().toISOString();
    const info = getDb().prepare(
        'INSERT INTO withdrawals (user_id, amount, ltc_address, created_date, updated_date) VALUES (?,?,?,?,?)'
    ).run(userId, amount, ltcAddress, now, now);
    return info.lastInsertRowid;
}

function getWithdrawal(id) {
    return getDb().prepare('SELECT * FROM withdrawals WHERE id = ?').get(id) || null;
}

function updateWithdrawalStatus(id, status, processedBy = null) {
    const now = new Date().toISOString();
    if (processedBy) {
        getDb().prepare('UPDATE withdrawals SET status=?, updated_date=?, processed_by=? WHERE id=?')
            .run(status, now, processedBy, id);
    } else {
        getDb().prepare('UPDATE withdrawals SET status=?, updated_date=? WHERE id=?')
            .run(status, now, id);
    }
}

function getUserWithdrawals(userId, limit = 10) {
    return getDb().prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_date DESC LIMIT ?')
        .all(userId, limit);
}

function getPendingWithdrawals() {
    return getDb().prepare("SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY created_date DESC").all();
}

// ═══════════════════════════════════════════════
// ADMIN LOGS
// ═══════════════════════════════════════════════

function logAdminAction(adminId, action, details = '') {
    getDb().prepare(
        'INSERT INTO admin_logs (admin_id, action, details, created_date) VALUES (?,?,?,?)'
    ).run(adminId, action, details, new Date().toISOString());
}

function getRecentAdminLogs(limit = 15) {
    return getDb().prepare(`
        SELECT al.*, u.username
        FROM admin_logs al
        LEFT JOIN users u ON al.admin_id = u.user_id
        ORDER BY al.created_date DESC
        LIMIT ?
    `).all(limit);
}

// ═══════════════════════════════════════════════
// STATISTICS
// ═══════════════════════════════════════════════

function updateStatistics() {
    const d = getDb();
    const today = new Date().toISOString().slice(0, 10);
    const existing = d.prepare('SELECT id FROM statistics WHERE date = ?').get(today);
    if (existing) return;

    const newUsers = d.prepare("SELECT COUNT(*) as c FROM users WHERE substr(created_date,1,10) = ?").get(today).c;
    const activeUsers = d.prepare("SELECT COUNT(*) as c FROM users WHERE verified = 1").get().c;
    const deposits = d.prepare("SELECT COALESCE(SUM(amount),0) as s FROM blik_codes WHERE substr(created_date,1,10) = ? AND status='completed'").get(today).s;
    const withdrawals = d.prepare("SELECT COALESCE(SUM(amount),0) as s FROM withdrawals WHERE substr(created_date,1,10) = ? AND status='completed'").get(today).s;

    d.prepare('INSERT INTO statistics (date, total_deposits, total_withdrawals, new_users, active_users) VALUES (?,?,?,?,?)')
        .run(today, deposits, withdrawals, newUsers, activeUsers);
}

function getTotalStats() {
    const d = getDb();
    const totalUsers = d.prepare('SELECT COUNT(*) as c FROM users').get().c;
    const verifiedUsers = d.prepare("SELECT COUNT(*) as c FROM users WHERE verified = 1").get().c;
    const totalDeposits = d.prepare("SELECT COALESCE(SUM(amount),0) as s FROM blik_codes WHERE status='completed'").get().s;
    const totalWithdrawals = d.prepare("SELECT COALESCE(SUM(amount),0) as s FROM withdrawals WHERE status='completed'").get().s;
    const totalBalance = d.prepare("SELECT COALESCE(SUM(balance),0) as s FROM users").get().s;

    const today = new Date().toISOString().slice(0, 10);
    const todayStats = d.prepare('SELECT * FROM statistics WHERE date = ?').get(today) || null;

    return { totalUsers, verifiedUsers, totalDeposits, totalWithdrawals, totalBalance, todayStats };
}

function getBlikStatsByStatus() {
    return getDb().prepare(`
        SELECT status, COUNT(*) as count, COALESCE(SUM(amount),0) as total_amount
        FROM blik_codes GROUP BY status
    `).all();
}

function getWithdrawalStatsByStatus() {
    return getDb().prepare(`
        SELECT status, COUNT(*) as count, COALESCE(SUM(amount),0) as total_amount
        FROM withdrawals GROUP BY status
    `).all();
}

// ═══════════════════════════════════════════════
// LICENSE KEYS (COŚ CIEKAWEGO)
// ═══════════════════════════════════════════════

const crypto = require('crypto');

const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function _generateOneKey() {
    let key = 'KWSN';
    for (let g = 0; g < 4; g++) {
        key += '-';
        for (let i = 0; i < 4; i++) {
            key += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
        }
    }
    return key;
}

function generateKeys(count, durationMinutes, adminId) {
    const d = getDb();
    const now = new Date().toISOString();
    const durationDays = Math.max(1, Math.ceil(durationMinutes / 1440));
    const ins = d.prepare(
        'INSERT INTO license_keys (key, duration_days, duration_minutes, created_by, created_date) VALUES (?,?,?,?,?)'
    );
    const keys = [];
    const txn = d.transaction(() => {
        for (let i = 0; i < count; i++) {
            let k;
            for (let tries = 0; tries < 50; tries++) {
                k = _generateOneKey();
                const exists = d.prepare('SELECT 1 FROM license_keys WHERE key = ?').get(k);
                if (!exists) break;
            }
            ins.run(k, durationDays, durationMinutes, adminId, now);
            keys.push(k);
        }
    });
    txn();
    return keys;
}

function activateKey(keyStr, userId) {
    const d = getDb();
    const row = d.prepare('SELECT * FROM license_keys WHERE key = ?').get(keyStr);
    if (!row) return { success: false, message: '❌ Klucz nie istnieje' };
    if (row.status !== 'unused') return { success: false, message: '❌ Klucz został już użyty' };

    const now = new Date();
    const durationMs = (row.duration_minutes || (row.duration_days * 1440)) * 60000;
    // Sprawdź czy user ma już dostęp — wydłuż
    const access = d.prepare('SELECT * FROM user_access WHERE user_id = ?').get(userId);
    let expiresDate;
    if (access && new Date(access.access_expires) > now) {
        expiresDate = new Date(new Date(access.access_expires).getTime() + durationMs);
    } else {
        expiresDate = new Date(now.getTime() + durationMs);
    }

    const txn = d.transaction(() => {
        d.prepare("UPDATE license_keys SET status='used', used_by=?, used_date=?, expires_date=? WHERE id=?")
            .run(userId, now.toISOString(), expiresDate.toISOString(), row.id);
        d.prepare('INSERT OR REPLACE INTO user_access (user_id, access_expires, key_id) VALUES (?,?,?)')
            .run(userId, expiresDate.toISOString(), row.id);
    });
    txn();

    return {
        success: true,
        message: `✅ Klucz aktywowany! Dostęp do: ${expiresDate.toLocaleDateString('pl-PL')} ${expiresDate.toLocaleTimeString('pl-PL', {hour:'2-digit',minute:'2-digit'})}`,
        expires: expiresDate.toISOString(),
    };
}

function checkUserAccess(userId) {
    const access = getDb().prepare('SELECT * FROM user_access WHERE user_id = ?').get(userId);
    if (!access) return { hasAccess: false };
    const now = new Date();
    const expires = new Date(access.access_expires);
    if (expires <= now) return { hasAccess: false };
    return { hasAccess: true, expires: access.access_expires, remainingMs: expires - now };
}

function getKeyStats() {
    const d = getDb();
    const unused = d.prepare("SELECT COUNT(*) as c FROM license_keys WHERE status='unused'").get().c;
    const used = d.prepare("SELECT COUNT(*) as c FROM license_keys WHERE status='used'").get().c;
    return { unused, used, total: unused + used };
}

function getUnusedKeys() {
    return getDb().prepare("SELECT * FROM license_keys WHERE status='unused' ORDER BY created_date DESC").all();
}

// ═══════════════════════════════════════════════
// NATIVE CLIENT API HELPERS
// ═══════════════════════════════════════════════

function getKeyInfo(keyStr) {
    return getDb().prepare('SELECT * FROM license_keys WHERE key = ?').get(keyStr);
}

function getUserAccessByKey(keyId) {
    return getDb().prepare('SELECT * FROM user_access WHERE key_id = ?').get(keyId);
}

function markKeyUsedByHwid(keyStr, hwid, activatedAt, expiresAt) {
    const d = getDb();
    const row = d.prepare('SELECT * FROM license_keys WHERE key = ?').get(keyStr);
    if (!row) return false;
    const txn = d.transaction(() => {
        d.prepare("UPDATE license_keys SET status='used', used_by=?, used_date=?, expires_date=? WHERE id=?")
            .run('hwid:' + hwid, activatedAt, expiresAt, row.id);
        d.prepare('INSERT OR REPLACE INTO user_access (user_id, access_expires, key_id, hwid, activated_at) VALUES (?,?,?,?,?)')
            .run(-1, expiresAt, row.id, hwid, activatedAt);
    });
    txn();
    return true;
}

// ═══════════════════════════════════════════════
// NATIVE CLIENT — EXTENDED API DB FUNCTIONS
// ═══════════════════════════════════════════════

function getAccessByHwid(hwid) {
    return getDb().prepare('SELECT * FROM user_access WHERE hwid = ?').get(hwid);
}

// ── Client Profiles ──
function countProfilesByHwid(hwid) {
    const r = getDb().prepare('SELECT COUNT(*) as c FROM client_profiles WHERE hwid = ?').get(hwid);
    return r ? r.c : 0;
}

function getProfilesByHwid(hwid) {
    return getDb().prepare('SELECT * FROM client_profiles WHERE hwid = ? ORDER BY id').all(hwid);
}

function syncProfilesByHwid(hwid, profiles) {
    const d = getDb();
    const now = new Date().toISOString();
    const txn = d.transaction(() => {
        // Upsert profiles
        for (const p of profiles) {
            const existing = d.prepare('SELECT id FROM client_profiles WHERE hwid = ? AND name = ?').get(hwid, p.name);
            if (existing) {
                d.prepare(`UPDATE client_profiles SET os=?, user_agent=?, proxy=?, viewport_w=?, viewport_h=?,
                    cpu_cores=?, memory_gb=?, webrtc=?, canvas=?, webgl=?, webgl_vendor=?, webgl_renderer=?, last_synced=?
                    WHERE id=?`).run(p.os, p.user_agent, p.proxy, p.viewport_w, p.viewport_h,
                    p.cpu_cores, p.memory_gb, p.webrtc, p.canvas, p.webgl, p.webgl_vendor, p.webgl_renderer, now, existing.id);
            } else {
                d.prepare(`INSERT INTO client_profiles (hwid, name, os, user_agent, proxy, viewport_w, viewport_h,
                    cpu_cores, memory_gb, webrtc, canvas, webgl, webgl_vendor, webgl_renderer, created_date, last_synced)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(hwid, p.name, p.os, p.user_agent, p.proxy,
                    p.viewport_w, p.viewport_h, p.cpu_cores, p.memory_gb, p.webrtc, p.canvas, p.webgl,
                    p.webgl_vendor, p.webgl_renderer, now, now);
            }
        }
    });
    txn();
}

// ── Client Proxies ──
function countProxiesByHwid(hwid) {
    const r = getDb().prepare('SELECT COUNT(*) as c FROM client_proxies WHERE hwid = ?').get(hwid);
    return r ? r.c : 0;
}

function getProxiesByHwid(hwid) {
    return getDb().prepare('SELECT * FROM client_proxies WHERE hwid = ? ORDER BY id DESC').all(hwid);
}

function addProxyByHwid(hwid, proxyRaw) {
    const now = new Date().toISOString();
    const r = getDb().prepare('INSERT INTO client_proxies (hwid, proxy_raw, created_date) VALUES (?,?,?)').run(hwid, proxyRaw, now);
    return r.lastInsertRowid;
}

function deleteProxyByHwid(hwid, proxyId) {
    getDb().prepare('DELETE FROM client_proxies WHERE id = ? AND hwid = ?').run(proxyId, hwid);
}

// ── Client Sessions ──
function logClientSession(hwid, profileId, action) {
    const now = new Date().toISOString();
    if (action === 'start') {
        getDb().prepare(`INSERT INTO client_sessions (hwid, profile_id, action, started_at, status, created_date)
            VALUES (?,?,?,?,?,?)`).run(hwid, profileId, action, now, 'active', now);
    } else if (action === 'stop') {
        // Close the last active session for this profile
        const active = getDb().prepare(`SELECT * FROM client_sessions WHERE hwid=? AND profile_id=? AND status='active' ORDER BY id DESC LIMIT 1`).get(hwid, profileId);
        if (active) {
            const started = new Date(active.started_at);
            const duration = Math.floor((Date.now() - started.getTime()) / 60000);
            getDb().prepare(`UPDATE client_sessions SET stopped_at=?, duration_minutes=?, status='closed' WHERE id=?`).run(now, duration, active.id);
        }
    }
}

function getSessionsByHwid(hwid, limit = 50) {
    return getDb().prepare('SELECT * FROM client_sessions WHERE hwid = ? ORDER BY id DESC LIMIT ?').all(hwid, limit);
}

function getSessionStatsByHwid(hwid) {
    const d = getDb();
    const total = d.prepare('SELECT COUNT(*) as c FROM client_sessions WHERE hwid = ?').get(hwid)?.c || 0;
    const today = d.prepare("SELECT COUNT(*) as c FROM client_sessions WHERE hwid = ? AND date(created_date) = date('now')").get(hwid)?.c || 0;
    const totalMin = d.prepare('SELECT COALESCE(SUM(duration_minutes), 0) as m FROM client_sessions WHERE hwid = ?').get(hwid)?.m || 0;
    return { total, today, totalHours: Math.round(totalMin / 60 * 10) / 10 };
}

// ── Announcements ──
function getAnnouncements() {
    return getDb().prepare('SELECT * FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 20').all();
}

function addAnnouncement(title, message, priority = 'info') {
    const now = new Date().toISOString();
    getDb().prepare('INSERT INTO announcements (title, message, priority, created_date) VALUES (?,?,?,?)').run(title, message, priority, now);
}

function getUnusedKeysPaginated(page, perPage = 10) {
    const d = getDb();
    const total = d.prepare("SELECT COUNT(*) as c FROM license_keys WHERE status='unused'").get().c;
    const keys = d.prepare("SELECT * FROM license_keys WHERE status='unused' ORDER BY created_date DESC LIMIT ? OFFSET ?")
        .all(perPage, page * perPage);
    return { keys, total, totalPages: Math.ceil(total / perPage), page };
}

function getAllKeysPaginated(page, perPage = 10) {
    const d = getDb();
    const total = d.prepare('SELECT COUNT(*) as c FROM license_keys').get().c;
    const keys = d.prepare('SELECT * FROM license_keys ORDER BY created_date DESC LIMIT ? OFFSET ?')
        .all(perPage, page * perPage);
    return { keys, total, totalPages: Math.ceil(total / perPage), page };
}

function deleteKey(keyId) {
    return getDb().prepare('DELETE FROM license_keys WHERE id = ?').run(keyId);
}

function getAccessByKeyId(keyId) {
    return getDb().prepare('SELECT * FROM user_access WHERE key_id = ?').get(keyId) || null;
}

function deleteKeysByStrings(keyStrings) {
    const d = getDb();
    const find = d.prepare('SELECT * FROM license_keys WHERE key = ?');
    const del = d.prepare('DELETE FROM license_keys WHERE key = ?');
    let deleted = 0;
    const revokedUsers = [];
    const txn = d.transaction(() => {
        for (const k of keyStrings) {
            const trimmed = k.trim();
            const keyData = find.get(trimmed);
            if (!keyData) continue;
            if (keyData.status === 'used' && keyData.used_by) {
                const access = d.prepare('SELECT * FROM user_access WHERE key_id = ?').get(keyData.id);
                if (access) {
                    d.prepare('DELETE FROM user_access WHERE key_id = ?').run(keyData.id);
                    revokedUsers.push(keyData.used_by);
                }
            }
            const info = del.run(trimmed);
            deleted += info.changes;
        }
    });
    txn();
    return { deleted, revokedUsers };
}

function getKeyById(keyId) {
    return getDb().prepare('SELECT * FROM license_keys WHERE id = ?').get(keyId) || null;
}

function getUserByUsername(username) {
    return getDb().prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username) || null;
}

function getActiveAccessUsers() {
    const d = getDb();
    const now = new Date().toISOString();
    return d.prepare(`
        SELECT ua.*, u.username, lk.key as license_key, lk.duration_minutes, lk.duration_days
        FROM user_access ua
        LEFT JOIN users u ON ua.user_id = u.user_id
        LEFT JOIN license_keys lk ON ua.key_id = lk.id
        WHERE datetime(ua.access_expires) > datetime(?)
        ORDER BY ua.access_expires ASC
    `).all(now);
}

function revokeUserAccess(userId) {
    return getDb().prepare('DELETE FROM user_access WHERE user_id = ?').run(userId);
}

// ═══════════════════════════════════════════════
// USER PROXIES
// ═══════════════════════════════════════════════

function addUserProxy(userId, proxyRaw, proxyFull, externalIp, latencyMs) {
    const now = new Date().toISOString();
    const info = getDb().prepare(
        'INSERT INTO user_proxies (user_id, proxy_raw, proxy_full, external_ip, latency_ms, created_date) VALUES (?,?,?,?,?,?)'
    ).run(userId, proxyRaw, proxyFull, externalIp || null, latencyMs || null, now);
    return info.lastInsertRowid;
}

function getUserProxies(userId) {
    return getDb().prepare("SELECT * FROM user_proxies WHERE user_id = ? AND status = 'active' ORDER BY created_date DESC").all(userId);
}

function getProxy(proxyId) {
    return getDb().prepare('SELECT * FROM user_proxies WHERE id = ?').get(proxyId) || null;
}

function deleteUserProxy(proxyId, userId) {
    return getDb().prepare('DELETE FROM user_proxies WHERE id = ? AND user_id = ?').run(proxyId, userId);
}

function updateProxy(proxyId, fields) {
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        params.push(v);
    }
    if (!sets.length) return;
    params.push(proxyId);
    getDb().prepare(`UPDATE user_proxies SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

// ═══════════════════════════════════════════════
// BROWSER PROFILES
// ═══════════════════════════════════════════════

function createProfile(userId, data) {
    const now = new Date().toISOString();
    const info = getDb().prepare(`
        INSERT INTO browser_profiles (user_id, name, proxy_id, os, user_agent, cookies,
            webrtc, canvas, webgl, webgl_vendor, webgl_renderer, webgpu, client_rects,
            cpu_cores, memory_gb, mac_address, device_name, fonts, created_date)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
        userId, data.name, data.proxy_id || null, data.os || 'Windows 11',
        data.user_agent || null, data.cookies || null,
        data.webrtc || 'Real', data.canvas || 'Noise', data.webgl || 'Noise',
        data.webgl_vendor || null, data.webgl_renderer || null,
        data.webgpu || 'On', data.client_rects || 'Noise',
        data.cpu_cores || 4, data.memory_gb || 8,
        data.mac_address || 'off', data.device_name || 'off',
        data.fonts || 'auto', now
    );
    return info.lastInsertRowid;
}

function getProfile(profileId) {
    return getDb().prepare('SELECT * FROM browser_profiles WHERE id = ?').get(profileId) || null;
}

function getUserProfiles(userId) {
    return getDb().prepare('SELECT * FROM browser_profiles WHERE user_id = ? ORDER BY created_date DESC').all(userId);
}

function updateProfile(profileId, fields) {
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        params.push(v);
    }
    if (!sets.length) return;
    params.push(profileId);
    getDb().prepare(`UPDATE browser_profiles SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

function deleteProfile(profileId, userId) {
    return getDb().prepare('DELETE FROM browser_profiles WHERE id = ? AND user_id = ?').run(profileId, userId);
}

function getProfileStats(userId) {
    const d = getDb();
    const total = d.prepare('SELECT COUNT(*) as c FROM browser_profiles WHERE user_id = ?').get(userId).c;
    const running = d.prepare("SELECT COUNT(*) as c FROM browser_profiles WHERE user_id = ? AND status = 'running'").get(userId).c;
    const stopped = total - running;
    return { total, running, stopped };
}

// ═══════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════

module.exports = {
    initDb, getDb,
    // users
    getUser, createUser, updateUser, getAllUsers, searchUsers, canApplyAgain,
    // settings
    getSetting, updateSetting,
    // blik
    addBlikCode, getBlikCode, updateBlikCodeStatus, updateBlikCodeGroupMsgId, getUserBlikCodes, getPendingBlikCodes, checkExpiredBlikCodes,
    // withdrawals
    addWithdrawal, getWithdrawal, updateWithdrawalStatus, getUserWithdrawals, getPendingWithdrawals,
    // admin logs
    logAdminAction, getRecentAdminLogs,
    // statistics
    updateStatistics, getTotalStats, getBlikStatsByStatus, getWithdrawalStatsByStatus,
    getUserByUsername,
    // proxies
    addUserProxy, getUserProxies, getProxy, deleteUserProxy, updateProxy,
    // browser profiles
    createProfile, getProfile, getUserProfiles, updateProfile, deleteProfile, getProfileStats,
    // native client API
    checkUserAccess, getKeyStats, getUnusedKeys, getUnusedKeysPaginated, getAllKeysPaginated,
    deleteKey, getAccessByKeyId, deleteKeysByStrings, getKeyById,
    getActiveAccessUsers, revokeUserAccess,
    getKeyInfo, getUserAccessByKey, markKeyUsedByHwid,
    getAccessByHwid,
    countProfilesByHwid, getProfilesByHwid, syncProfilesByHwid,
    countProxiesByHwid, getProxiesByHwid, addProxyByHwid, deleteProxyByHwid,
    logClientSession, getSessionsByHwid, getSessionStatsByHwid,
    getAnnouncements, addAnnouncement,
};
