// -*- coding: utf-8 -*-
// bot.js — KwasnySocialHouse Telegram Bot (Node.js)
'use strict';

const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./database');
const browserManager = require('./browser_manager');

// ═══════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════

db.initDb();

const bot = new TelegramBot(config.BOT_TOKEN, { polling: true });
console.log('[BOT] KwasnySocialHouse bot starting...');

// Per-user conversation state
const userState = {};
const userStateTs = {}; // userId -> last activity timestamp (ms)

function clearState(userId) { delete userState[userId]; delete userStateTs[userId]; }
function setState(userId, key, value) {
    if (!userState[userId]) userState[userId] = {};
    userState[userId][key] = value;
    userStateTs[userId] = Date.now();
}
function getState(userId, key) {
    return userState[userId]?.[key];
}

// Periodic cleanup: remove conversation state older than 30 minutes
setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const uid of Object.keys(userStateTs)) {
        if (userStateTs[uid] < cutoff) {
            delete userState[uid];
            delete userStateTs[uid];
        }
    }
}, 10 * 60 * 1000).unref();

// ═══════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════

function isAdmin(userId) { return config.ADMIN_USER_IDS.includes(userId); }
function isOwner(userId) { return userId === config.OWNER_ID; }

const _groupChatSet = new Set([config.APPLICATION_GROUP_ID, config.CASHOUT_GROUP_ID, config.WITHDRAWAL_GROUP_ID]);
function isGroupChat(chatId) {
    return _groupChatSet.has(chatId);
}
function formatAmount(amount) {
    try {
        return Number(amount).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ').replace('.', ',');
    } catch { return String(amount); }
}

function randomCytat() {
    return config.KWASNE_CYTATY[Math.floor(Math.random() * config.KWASNE_CYTATY.length)];
}

function safeFloat(text) {
    const cleaned = text.replace(',', '.').trim();
    if ((cleaned.match(/\./g) || []).length > 1) return [false, 0];
    const v = parseFloat(cleaned);
    if (isNaN(v)) return [false, 0];
    return [true, v];
}

function escMd(text) {
    // Escapowanie znaków specjalnych Markdown v1 (dla _ i *)
    // Nie escapujemy bo używamy parse_mode Markdown v1 z kontrolowanym formatowaniem
    return text;
}

// ═══════════════════════════════════════════════
// SAFE MESSAGE EDITING
// ═══════════════════════════════════════════════

async function safeEdit(chatId, messageId, text, opts = {}) {
    try {
        await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown', ...opts });
        return true;
    } catch (e) {
        if (!e.message?.includes('message is not modified')) {
            // Może to wiadomość ze zdjęciem — spróbuj edytować caption
            try {
                await bot.editMessageCaption(text, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown', ...opts });
                return true;
            } catch (e2) {
                if (!e2.message?.includes('message is not modified'))
                    console.warn('[BOT] safeEdit error:', e2.message);
            }
        }
        return false;
    }
}

// ═══════════════════════════════════════════════
// USER PANEL
// ═══════════════════════════════════════════════

async function showUserPanel(chatId, userId, username, messageId = null) {
    const userData = db.getUser(userId);
    if (!userData || !userData.verified) return;

    const blikStatus = db.getSetting('blik_status') === 'on' ? '🟢' : '🔴';
    const balance = userData.balance || 0;
    const limit = db.getSetting('blik_limit');
    const cytat = randomCytat();

    // ═══════ NOWY UKŁAD GUZIKÓW ═══════
    const keyboard = {
        inline_keyboard: [
            [{ text: '💳 WRZUĆ BLIK', callback_data: 'submit_code' }],
            [
                { text: '💸 WYPŁAĆ ŚRODKI', callback_data: 'withdraw' },
                { text: '🌐 ADRES LTC', callback_data: 'set_ltc' },
            ],
            [
                { text: '📊 MOJE TRANSAKCJE', callback_data: 'my_transactions' },
                { text: 'ℹ️ STATYSTYKI', callback_data: 'user_info' },
            ],
        ],
    };

    // Dodaj admin panel jeśli admin
    if (isAdmin(userId)) {
        keyboard.inline_keyboard.push([{ text: '👨‍💼 ADMIN PANEL', callback_data: 'admin_panel' }]);
    }

    const text =
        `👋 __Witaj, @${username || userId}__\n\n` +
        `📊 *Status usługi BLIK:* ${blikStatus}\n` +
        `💰 *Saldo:* ${formatAmount(balance)} PLN\n` +
        `📈 *Limit transakcji:* ${formatAmount(limit)} PLN\n\n` +
        `${cytat}`;

    // Zawsze wysyłaj nową wiadomość z banerem — usuń starą jeśli istnieje
    if (messageId) {
        try { await bot.deleteMessage(chatId, messageId); } catch {}
    }
    try {
        if (fs.existsSync(config.BANNER_PATH)) {
            await bot.sendPhoto(chatId, fs.createReadStream(config.BANNER_PATH), {
                caption: text,
                parse_mode: 'Markdown',
                reply_markup: keyboard,
            });
            return;
        }
    } catch (e) {
        console.error('[BOT] banner error:', e.message);
    }
    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: keyboard });
}

// ═══════════════════════════════════════════════
// ADMIN PANEL
// ═══════════════════════════════════════════════

async function showAdminPanel(chatId, userId, messageId = null) {
    if (!isAdmin(userId)) return;

    const blikStatus = db.getSetting('blik_status') === 'on' ? '🟢' : '🔴';
    const limit = db.getSetting('blik_limit');
    const stats = db.getTotalStats();
    // ═══════ NOWY UKŁAD ═══════
    const keyboard = {
        inline_keyboard: [
            [{ text: '📢 Komunikat', callback_data: 'announcement' }],
            [
                { text: `🔘 BLIK: ${blikStatus}`, callback_data: 'toggle_blik' },
                { text: `📈 Limit: ${limit} PLN`, callback_data: 'set_limit' },
            ],
            [
                { text: '📊 Statystyki', callback_data: 'stats_panel' },
                { text: '📝 Logi', callback_data: 'logs_panel' },
            ],
            [{ text: '⏰ Wygasłe kody', callback_data: 'check_expired' }],
            [{ text: '↩️ Powrót', callback_data: 'menu' }],
        ],
    };

    const text =
        `👨‍💼 *ADMIN PANEL*\n\n` +
        `📈 *Szybkie statystyki:*\n\n` +
        `• Użytkownicy:\t\t${stats.totalUsers}\n` +
        `• Zweryfikowani:\t\t${stats.verifiedUsers}\n` +
        `• Saldo systemu:\t\t${stats.totalBalance.toFixed(2)} PLN\n` +
        `• Wpłaty:\t\t${stats.totalDeposits.toFixed(2)} PLN\n` +
        `• Wypłaty:\t\t${stats.totalWithdrawals.toFixed(2)} PLN`;

    if (messageId) {
        await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
    } else {
        await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: keyboard });
    }
}

// ═══════════════════════════════════════════════
// PROXY MANAGEMENT PANEL
// ═══════════════════════════════════════════════

async function showProxyPanel(chatId, userId, messageId) {
    const proxies = db.getUserProxies(userId);
    let text = `🔌 *ZARZĄDZANIE PROXY*\n\n`;

    if (proxies.length === 0) {
        text += `📭 Nie masz jeszcze żadnych zapisanych proxy.\n\n`;
    } else {
        text += `📋 *Twoje proxy (${proxies.length}):*\n\n`;
        for (const p of proxies) {
            const status = p.status === 'active' ? '🟢' : '🔴';
            const ip = p.external_ip ? ` → ${p.external_ip}` : '';
            const lat = p.latency_ms ? ` (${p.latency_ms}ms)` : '';
            text += `${status} \`${p.proxy_raw}\`${ip}${lat}\n`;
        }
        text += '\n';
    }
    text += `Dodaj nowe proxy klikając przycisk poniżej:`;

    const buttons = [];
    buttons.push([{ text: '➕ DODAJ PROXY', callback_data: 'proxy_add' }]);
    if (proxies.length > 0) {
        buttons.push([{ text: '🗑 USUŃ PROXY', callback_data: 'proxy_delete_list' }]);
    }
    buttons.push([{ text: '↩️ Powrót', callback_data: 'menu' }]);

    await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
}

// ═══════════════════════════════════════════════
// ANTIDETECT PANEL
// ═══════════════════════════════════════════════

async function showAntidetectPanel(chatId, userId, messageId) {
    const stats = db.getProfileStats(userId);
    const profiles = db.getUserProfiles(userId);

    let text =
        `📜 *KWAŚNY ANTY DETECT*\n\n` +
        `📊 *Statystyki profili:*\n` +
        `• Łącznie: ${stats.total}\n` +
        `• Uruchomione: ${stats.running}\n` +
        `• Zatrzymane: ${stats.stopped}\n\n`;

    if (profiles.length === 0) {
        text += `📭 Nie masz jeszcze żadnych profili.\nKliknij poniżej aby stworzyć pierwszy!`;
    } else {
        text += `📋 *Twoje profile:*\n\n`;
        for (const p of profiles) {
            const statusIcon = p.status === 'running' ? '🟢' : '⚪️';
            const fb = p.fb_logged_in ? ' 📘FB' : '';
            text += `${statusIcon} *${p.name}* (${p.os})${fb}\n`;
        }
    }

    const buttons = [];
    buttons.push([{ text: '📶 Stwórz profil', callback_data: 'profile_create_start' }]);

    // Lista profili - max 5 per row
    if (profiles.length > 0) {
        const profileButtons = profiles.map(p => ({
            text: `${p.status === 'running' ? '🟢' : '⚪️'} ${p.name}`,
            callback_data: `profile_view_${p.id}`,
        }));
        // chunks of 2
        for (let i = 0; i < profileButtons.length; i += 2) {
            buttons.push(profileButtons.slice(i, i + 2));
        }
    }

    buttons.push([{ text: '↩️ Powrót', callback_data: 'menu' }]);

    await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
}

// ═══════════════════════════════════════════════
// PROFILE DETAILS PANEL
// ═══════════════════════════════════════════════

async function showProfileDetails(chatId, userId, messageId, profileId) {
    const profile = db.getProfile(profileId);
    if (!profile || profile.user_id !== userId) {
        await safeEdit(chatId, messageId, '❌ *Profil nie znaleziony*', { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'antidetect_panel' }]] } });
        return;
    }

    const proxy = profile.proxy_id ? db.getProxy(profile.proxy_id) : null;
    const isRunning = browserManager.isProfileRunning(profileId);
    const statusText = isRunning ? '🟢 Uruchomiony' : '⚪️ Zatrzymany';
    const fbText = profile.fb_logged_in ? '✅ Zalogowany' : '❌ Niezalogowany';

    let text =
        `📜 *PROFIL: ${profile.name}*\n\n` +
        `📊 *Status:* ${statusText}\n` +
        `📘 *Facebook:* ${fbText}\n\n` +
        `⚙️ *Konfiguracja:*\n` +
        `• OS: ${profile.os}\n` +
        `• User-Agent: \`${(profile.user_agent || 'Auto').substring(0, 40)}...\`\n` +
        `• Proxy: ${proxy ? proxy.proxy_raw : 'Brak'}\n` +
        `• WebRTC: ${profile.webrtc}\n` +
        `• Canvas: ${profile.canvas}\n` +
        `• WebGL: ${profile.webgl}\n` +
        `• WebGPU: ${profile.webgpu}\n` +
        `• Client Rects: ${profile.client_rects}\n` +
        `• CPU: ${profile.cpu_cores} rdzeni\n` +
        `• RAM: ${profile.memory_gb} GB\n` +
        `• MAC: ${profile.mac_address}\n` +
        `• Device: ${profile.device_name}\n` +
        `• Fonts: ${profile.fonts}\n\n` +
        `📅 Stworzono: ${profile.created_date?.slice(0, 10)}`;

    const buttons = [];

    if (isRunning) {
        buttons.push([{ text: '⏹️ STOP', callback_data: `profile_stop_${profileId}` }]);
    } else {
        buttons.push([{ text: '▶️ START', callback_data: `profile_start_${profileId}` }]);
    }

    buttons.push([
        { text: '©️ COOKIE', callback_data: `profile_cookie_${profileId}` },
        { text: '🔂 PROXY', callback_data: `profile_proxy_${profileId}` },
    ]);

    if (isRunning && profile.fb_logged_in) {
        buttons.push([{ text: '🔐 FB AUTO-LOGOUT', callback_data: `profile_fb_logout_${profileId}` }]);
    }

    buttons.push([
        { text: '🗑 Usuń profil', callback_data: `profile_delete_${profileId}` },
    ]);

    buttons.push([{ text: '↩️ Powrót', callback_data: 'antidetect_panel' }]);

    await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
}

// ═══════════════════════════════════════════════
// COOKIE PANEL
// ═══════════════════════════════════════════════

async function showCookiePanel(chatId, userId, messageId, profileId) {
    const profile = db.getProfile(profileId);
    if (!profile || profile.user_id !== userId) return;

    const hasCookies = !!profile.cookies;
    const text =
        `©️ *COOKIE — ${profile.name}*\n\n` +
        `📦 Status: ${hasCookies ? '✅ Cookie zapisane' : '❌ Brak cookie'}\n\n` +
        `Wybierz opcję:`;

    const buttons = [];
    buttons.push([{ text: '📤 Eksportuj cookie', callback_data: `cookie_export_${profileId}` }]);
    buttons.push([{ text: '📥 Importuj cookie', callback_data: `cookie_import_${profileId}` }]);
    buttons.push([{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }]);

    await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
}

// ═══════════════════════════════════════════════
// PROXY PROFILE PANEL
// ═══════════════════════════════════════════════

async function showProfileProxyPanel(chatId, userId, messageId, profileId) {
    const profile = db.getProfile(profileId);
    if (!profile || profile.user_id !== userId) return;

    const proxy = profile.proxy_id ? db.getProxy(profile.proxy_id) : null;
    const text =
        `🔂 *PROXY — ${profile.name}*\n\n` +
        `📌 Aktualne proxy: ${proxy ? `\`${proxy.proxy_raw}\` → ${proxy.external_ip || '?'}` : '❌ Brak'}\n` +
        `⏱ Latencja: ${proxy?.latency_ms ? `${proxy.latency_ms}ms` : '—'}\n\n` +
        `Wybierz opcję:`;

    const buttons = [];
    if (proxy) {
        buttons.push([{ text: '🔄 Odśwież proxy', callback_data: `proxy_refresh_${profileId}` }]);
    }
    buttons.push([{ text: '🔀 Zmień proxy', callback_data: `proxy_change_${profileId}` }]);
    buttons.push([{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }]);

    await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
}

function formatRemaining(ms) {
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    return parts.join(' ') || '< 1m';
}

function formatDurationPL(totalMinutes) {
    if (totalMinutes <= 0) return '0 minut';
    let remaining = totalMinutes;
    const years = Math.floor(remaining / (365 * 24 * 60));
    remaining %= (365 * 24 * 60);
    const months = Math.floor(remaining / (30 * 24 * 60));
    remaining %= (30 * 24 * 60);
    const days = Math.floor(remaining / (24 * 60));
    remaining %= (24 * 60);
    const hours = Math.floor(remaining / 60);
    const mins = remaining % 60;
    const parts = [];
    if (years > 0) parts.push(`${years} ${years === 1 ? 'rok' : (years >= 2 && years <= 4) ? 'lata' : 'lat'}`);
    if (months > 0) parts.push(`${months} ${months === 1 ? 'miesiąc' : (months >= 2 && months <= 4) ? 'miesiące' : 'miesięcy'}`);
    if (days > 0) parts.push(`${days} ${days === 1 ? 'dzień' : 'dni'}`);
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'godzina' : (hours >= 2 && hours <= 4) ? 'godziny' : 'godzin'}`);
    if (mins > 0) parts.push(`${mins} ${mins === 1 ? 'minuta' : (mins >= 2 && mins <= 4) ? 'minuty' : 'minut'}`);
    return parts.join(' ') || '< 1 minuta';
}

function formatDurationShort(totalMinutes) {
    if (totalMinutes <= 0) return '0min';
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const mins = totalMinutes % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0) parts.push(`${mins}min`);
    return parts.join(' ');
}

function getKeyDurationMinutes(k) {
    return k.duration_minutes || (k.duration_days * 1440);
}

function getKeyDurationLabel(k) {
    return formatDurationShort(getKeyDurationMinutes(k));
}


// ═══════════════════════════════════════════════
// /zaspamujkurwe COMMAND
// ═══════════════════════════════════════════════

bot.onText(/\/zaspamujkurwe\s+(.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    if (!isOwner(userId)) {
        if (isAdmin(userId)) {
            await bot.sendMessage(chatId, '🔒 *Brak dostępu*\n\n_Komenda /zaspamujkurwe jest dostępna tylko dla właściciela bota._', { parse_mode: 'Markdown' });
        }
        return;
    }

    const args = match[1].trim();
    const parts = args.split(/\s+/);

    if (parts.length < 4) {
        await bot.sendMessage(chatId,
            '❌ *Użycie:*\n`/zaspamujkurwe @Username TextMessage Ilość InterwalSekundy`\n\n' +
            '_Przykład:_ `/zaspamujkurwe @Twojkoszmar1 Jesteś Dziwką 400 4s`',
            { parse_mode: 'Markdown' }
        );
        return;
    }

    const targetUsername = parts[0].replace('@', '');
    const intervalRaw = parts[parts.length - 1].replace(/s$/i, '');
    const interval = parseInt(intervalRaw);
    const count = parseInt(parts[parts.length - 2]);
    const message = parts.slice(1, parts.length - 2).join(' ');

    if (!message) {
        await bot.sendMessage(chatId, '❌ *Brak treści wiadomości!*', { parse_mode: 'Markdown' });
        return;
    }

    if (isNaN(count) || count < 50 || count > 5000) {
        await bot.sendMessage(chatId, '❌ *Ilość wiadomości musi być od 50 do 5000!*', { parse_mode: 'Markdown' });
        return;
    }

    if (isNaN(interval) || interval < 3 || interval > 45) {
        await bot.sendMessage(chatId, '❌ *Interwał musi być od 3 do 45 sekund!*', { parse_mode: 'Markdown' });
        return;
    }

    // Find user by username or ID
    let targetUser;
    if (/^\d+$/.test(targetUsername)) {
        targetUser = db.getUser(parseInt(targetUsername));
    } else {
        targetUser = db.getUserByUsername(targetUsername);
    }

    if (!targetUser) {
        await bot.sendMessage(chatId, `❌ *Użytkownik @${targetUsername} nie jest na bocie!*`, { parse_mode: 'Markdown' });
        return;
    }

    const targetUserId = targetUser.user_id;
    const estimatedMinutes = Math.ceil((count * interval) / 60);

    await bot.sendMessage(chatId,
        `🚀 *ROZPOCZYNAM SPAM*\n\n` +
        `👤 Cel: @${targetUser.username || targetUserId}\n` +
        `📨 Wiadomość: "${message}"\n` +
        `📊 Ilość: ${count}\n` +
        `⏱ Interwał: ${interval}s\n` +
        `⏳ Szacowany czas: ${formatDurationPL(estimatedMinutes)}`,
        { parse_mode: 'Markdown' }
    );

    db.logAdminAction(userId, 'spam_command', `@${targetUser.username || targetUserId}: "${message}" × ${count} co ${interval}s`);

    let sent = 0;
    let failed = 0;

    const sendNext = () => {
        if (sent + failed >= count) {
            bot.sendMessage(chatId,
                `✅ *SPAM ZAKOŃCZONY!*\n\n` +
                `👤 Cel: @${targetUser.username || targetUserId}\n` +
                `📨 Wysłano: ${sent}\n` +
                `❌ Nie dostarczono: ${failed}`,
                { parse_mode: 'Markdown' }
            );
            return;
        }

        bot.sendMessage(targetUserId, message)
            .then(() => { sent++; })
            .catch(() => { failed++; })
            .finally(() => {
                setTimeout(sendNext, interval * 1000);
            });
    };

    sendNext();
});

// ═══════════════════════════════════════════════
// /start COMMAND
// ═══════════════════════════════════════════════

bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const username = msg.from.username;

    if (isGroupChat(chatId)) return;
    clearState(userId);

    let userData = db.getUser(userId);

    // Admin — auto-weryfikacja
    if (isAdmin(userId)) {
        if (!userData) {
            db.createUser(userId, username);
            userData = db.getUser(userId);
        }
        if (!userData.verified) {
            db.updateUser(userId, { verified: 1 });
        }
        await showUserPanel(chatId, userId, username);
        return;
    }

    if (!userData) {
        db.createUser(userId, username);

        await bot.sendMessage(chatId, '📨 *Twoje zgłoszenie zostało przyjęte. Oczekuj na weryfikację.*', { parse_mode: 'Markdown' });

        const keyboard = {
            inline_keyboard: [[
                { text: '✅ Zatwierdź zgłoszenie', callback_data: `accept_${userId}` },
                { text: '❌ Odrzuć zgłoszenie', callback_data: `reject_${userId}` },
            ]],
        };

        await bot.sendMessage(config.APPLICATION_GROUP_ID,
            `🆕 *Nowe zgłoszenie do systemu*\n\n` +
            `👤 Użytkownik: @${username}\n\n` +
            `🆔 ID: ${userId}\n` +
            `📅 Data zgłoszenia: ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
            { parse_mode: 'Markdown', reply_markup: keyboard }
        );
    } else {
        db.updateUser(userId, { username, last_application: new Date().toISOString() });

        if (userData.verified) {
            await showUserPanel(chatId, userId, username);
        } else if (userData.last_rejection) {
            if (db.canApplyAgain(userId)) {
                db.updateUser(userId, { last_rejection: null, last_application: new Date().toISOString() });
                await bot.sendMessage(chatId, '📨 *Twoje zgłoszenie zostało przyjęte. Oczekuj na weryfikację.*', { parse_mode: 'Markdown' });

                const keyboard = {
                    inline_keyboard: [[
                        { text: '✅ Zatwierdź zgłoszenie', callback_data: `accept_${userId}` },
                        { text: '❌ Odrzuć zgłoszenie', callback_data: `reject_${userId}` },
                    ]],
                };
                await bot.sendMessage(config.APPLICATION_GROUP_ID,
                    `🆕 *Nowe zgłoszenie do systemu*\n\n` +
                    `👤 Użytkownik: @${username}\n\n` +
                    `🆔 ID: ${userId}\n` +
                    `📅 Data zgłoszenia: ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
                    { parse_mode: 'Markdown', reply_markup: keyboard }
                );
            } else {
                await bot.sendMessage(chatId, '⏳ *Twoje poprzednie zgłoszenie zostało odrzucone. Możesz złożyć nowe za 12 godzin.*', { parse_mode: 'Markdown' });
            }
        } else {
            await bot.sendMessage(chatId, '⏳ *Twoje zgłoszenie jest w trakcie weryfikacji.*', { parse_mode: 'Markdown' });
        }
    }
});

// ═══════════════════════════════════════════════
// /admin COMMAND
// ═══════════════════════════════════════════════

bot.onText(/\/admin/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    if (isGroupChat(chatId)) {
        await bot.sendMessage(chatId, '_Aby skorzystać z panelu admina, użyj komendy bezpośrednio w czacie z botem._', { parse_mode: 'Markdown' });
        return;
    }
    if (!isAdmin(userId)) return;
    await showAdminPanel(chatId, userId);
});

// ═══════════════════════════════════════════════
// /apppanel COMMAND (Owner only)
// ═══════════════════════════════════════════════

bot.onText(/\/apppanel/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    if (isGroupChat(chatId)) return;
    if (!isOwner(userId)) return;
    await showAppPanel(chatId, userId);
});

async function showAppPanel(chatId, userId, messageId = null) {
    if (!isOwner(userId)) return;

    const connectedClients = activeSessions ? activeSessions.size : 0;
    const uptime = formatDurationShort(Math.floor(process.uptime() / 60));
    const stats = db.getTotalStats();

    const text =
        `🖥 *PANEL ZARZĄDZANIA APLIKACJĄ*\n\n` +
        `📊 *Status systemu:*\n` +
        `• Uptime: ${uptime}\n` +
        `• Klienci online: ${connectedClients}\n` +
        `• Wersja API: 2.0.0\n\n` +
        `👥 *Użytkownicy:*\n` +
        `• Łącznie: ${stats.totalUsers}\n` +
        `• Zweryfikowani: ${stats.verifiedUsers}\n\n` +
        `_Panel zarządzania aplikacją desktop (social.exe)_`;

    const keyboard = {
        inline_keyboard: [
            [
                { text: '📢 Wyślij powiadomienie', callback_data: 'app_notify_all' },
            ],
            [
                { text: '📋 Lista klientów online', callback_data: 'app_clients_list' },
                { text: '🔄 Odśwież status', callback_data: 'app_refresh' },
            ],
            [
                { text: '📤 Wyślij aktualizację', callback_data: 'app_send_update' },
                { text: '📊 Statystyki sesji', callback_data: 'app_session_stats' },
            ],
            [{ text: '🚫 Zablokuj klienta', callback_data: 'app_block_client' }],
            [{ text: '↩️ Powrót do menu', callback_data: 'menu' }],
        ],
    };

    if (messageId) {
        await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
    } else {
        await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: keyboard });
    }
}



bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    const userId = query.from.id;
    const username = query.from.username;
    const data = query.data;

    try {
        await bot.answerCallbackQuery(query.id);
    } catch (e) {}

    try {
        // ────── MENU / NAWIGACJA ──────
        if (data === 'menu') {
            clearState(userId);
            await showUserPanel(chatId, userId, username, messageId);
        }

        // ────── SUBMIT BLIK ──────
        else if (data === 'submit_code') {
            const userData = db.getUser(userId);
            if (!userData?.verified) {
                await safeEdit(chatId, messageId, '❌ *Twoje konto nie zostało zweryfikowane*', { reply_markup: backMenu() });
                return;
            }
            if (db.getSetting('blik_status') !== 'on') {
                await safeEdit(chatId, messageId, '❌ *Usługa BLIK jest obecnie wyłączona*', { reply_markup: backMenu() });
                return;
            }
            clearState(userId);
            setState(userId, 'waiting_for_amount', true);
            await safeEdit(chatId, messageId,
                `💰 *Wpisz kwotę kodu BLIK*\n\n_Podaj kwotę w PLN:_`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        // ────── WITHDRAW ──────
        else if (data === 'withdraw') {
            const userData = db.getUser(userId);
            if (!userData?.verified) {
                await safeEdit(chatId, messageId, '❌ *Twoje konto nie zostało zweryfikowane*', { reply_markup: backMenu() });
                return;
            }
            const balance = userData.balance || 0;
            if (!userData.ltc_address) {
                await safeEdit(chatId, messageId, '❌ *Nie ustawiono adresu LTC*\n\nPrzed złożeniem wniosku wypłaty musisz ustawić adres LTC.', { reply_markup: backMenu() });
                return;
            }
            if (balance <= 0) {
                await safeEdit(chatId, messageId, '❌ *Twoje saldo wynosi 0 PLN*', { reply_markup: backMenu() });
                return;
            }
            const minW = parseFloat(db.getSetting('minimum_withdrawal') || '50');
            clearState(userId);
            setState(userId, 'waiting_for_withdraw_amount', true);
            await safeEdit(chatId, messageId,
                `💸 *Złóż wniosek wypłaty*\n\n` +
                `💰 Dostępne saldo: ${balance.toFixed(2)} PLN\n` +
                `🌐 Adres LTC: ${userData.ltc_address}\n` +
                `📋 Minimalna wypłata: ${minW} PLN\n\n` +
                `Wprowadź kwotę wypłaty:`
            );
        }

        else if (data === 'confirm_withdraw') {
            const amount = getState(userId, 'withdraw_amount');
            const ltcAddr = getState(userId, 'ltc_address');
            if (!amount || !ltcAddr) { await showUserPanel(chatId, userId, username, messageId); return; }

            const wId = db.addWithdrawal(userId, amount, ltcAddr);
            if (!wId) {
                await safeEdit(chatId, messageId, '❌ *Błąd podczas przetwarzania wypłaty*');
                clearState(userId);
                return;
            }
            const userData = db.getUser(userId);
            const newBal = (userData.balance || 0) - amount;
            db.updateUser(userId, { balance: newBal });

            const userMention = username ? `<a href='tg://user?id=${userId}'>@${username}</a>` : `<code>${userId}</code>`;
            await bot.sendMessage(config.WITHDRAWAL_GROUP_ID,
                `📋 <b>Nowe zlecenie wypłaty</b>\n\n` +
                `👤 <b>Użytkownik:</b> ${userMention}\n` +
                `🆔 <b>User ID:</b> <code>${userId}</code>\n` +
                `💰 <b>Kwota:</b> <code>${formatAmount(amount)} PLN</code>\n` +
                `🌐 <b>Adres LTC:</b> <code>${ltcAddr}</code>`,
                { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Wypłata zrealizowana', callback_data: `withdrawal_done_${wId}` }]] } }
            );
            await safeEdit(chatId, messageId, '✅ *Wniosek wypłaty został złożony pomyślnie*', { reply_markup: backMenu() });
            clearState(userId);
        }

        else if (data === 'cancel_withdraw') {
            clearState(userId);
            await showUserPanel(chatId, userId, username, messageId);
        }

        // ────── SET LTC ──────
        else if (data === 'set_ltc') {
            const userData = db.getUser(userId);
            if (!userData?.verified) {
                await safeEdit(chatId, messageId, '❌ *Twoje konto nie zostało zweryfikowane*', { reply_markup: backMenu() });
                return;
            }
            clearState(userId);
            setState(userId, 'waiting_for_ltc', true);
            const current = userData.ltc_address || 'Nie ustawiony';
            await safeEdit(chatId, messageId,
                `🌐 *Ustawianie adresu LTC*\n\nAktualny adres: ${current}\n\nWprowadź nowy adres LTC:`,
                { reply_markup: backMenu() }
            );
        }

        // ────── MY TRANSACTIONS ──────
        else if (data === 'my_transactions') {
            const codes = db.getUserBlikCodes(userId, 5);
            const wds = db.getUserWithdrawals(userId, 5);
            let text = '📊 *Moje transakcje*\n\n';
            if (codes.length || wds.length) {
                if (codes.length) {
                    text += '💳 *Ostatnie kody BLIK:*\n';
                    for (const c of codes)
                        text += `• ${c.amount} PLN - ${config.BLIK_STATUSES[c.status] || c.status} (${c.created_date?.slice(0, 10)})\n`;
                    text += '\n';
                }
                if (wds.length) {
                    text += '💸 *Ostatnie wypłaty:*\n';
                    for (const w of wds) {
                        text += `• ${w.amount} PLN - ${config.WITHDRAWAL_STATUSES[w.status] || w.status} (${w.created_date?.slice(0, 10)})\n`;
                        if (w.ltc_address) text += `  Adres: ${w.ltc_address.slice(0, 10)}...\n`;
                    }
                }
            } else {
                text += '📭 *Brak transakcji*';
            }
            await safeEdit(chatId, messageId, text, { reply_markup: backMenu() });
        }

        // ────── USER INFO ──────
        else if (data === 'user_info') {
            const ud = db.getUser(userId);
            if (!ud?.verified) {
                await safeEdit(chatId, messageId, '❌ *Twoje konto nie zostało zweryfikowane*', { reply_markup: backMenu() });
                return;
            }
            let text =
                `👤 *Informacje o koncie*\n\n` +
                `*🆔 ID:* _${userId}_\n\n` +
                `*👤 Nazwa:* _@${ud.username || 'Brak'}_\n\n` +
                `*📅 Data rejestracji:* _${ud.created_date?.slice(0, 10)}_\n\n` +
                `*✅ Status:* _${ud.verified ? 'Zweryfikowany' : 'Niezweryfikowany'}_\n\n` +
                `*💰 Saldo:* _${(ud.balance || 0).toFixed(2)} PLN_\n\n` +
                `🌐 Adres LTC: ${ud.ltc_address || '*Nie ustawiony*'}`;
            if (ud.last_rejection) text += `\n⏳ Ostatnie odrzucenie: ${ud.last_rejection.slice(0, 10)}`;

            const kb = { inline_keyboard: [
                [{ text: '🌐 Ustaw adres LTC', callback_data: 'set_ltc' }],
                [{ text: '↩️ Powrót', callback_data: 'menu' }],
            ] };
            await safeEdit(chatId, messageId, text, { reply_markup: kb });
        }

        // ────── PROXY PANEL ──────
        else if (data === 'proxy_panel') {
            await showProxyPanel(chatId, userId, messageId);
        }

        else if (data === 'proxy_add') {
            clearState(userId);
            setState(userId, 'waiting_for_proxy', true);
            await safeEdit(chatId, messageId,
                '🔌 *Wpisz adres proxy SOCKS5*\n\n' +
                'Format: `host:port` lub `user:pass@host:port`\n\n' +
                '_Prefix socks5:// zostanie dodany automatycznie._\n' +
                '_Proxy zostanie przetestowane przed zapisaniem._',
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'proxy_panel' }]] } }
            );
        }

        else if (data === 'proxy_delete_list') {
            const proxies = db.getUserProxies(userId);
            if (proxies.length === 0) {
                await safeEdit(chatId, messageId, '📭 *Brak proxy do usunięcia*', { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'proxy_panel' }]] } });
                return;
            }
            const buttons = proxies.map(p => ([{
                text: `🗑 ${p.proxy_raw}`,
                callback_data: `proxy_del_${p.id}`,
            }]));
            buttons.push([{ text: '↩️ Powrót', callback_data: 'proxy_panel' }]);
            await safeEdit(chatId, messageId, '🗑 *Wybierz proxy do usunięcia:*', { reply_markup: { inline_keyboard: buttons } });
        }

        else if (data.startsWith('proxy_del_')) {
            const proxyId = parseInt(data.replace('proxy_del_', ''));
            db.deleteUserProxy(proxyId, userId);
            await bot.answerCallbackQuery(query.id, { text: '✅ Proxy usunięte!', show_alert: true }).catch(() => {});
            await showProxyPanel(chatId, userId, messageId);
        }

        // ────── ANTIDETECT PANEL ──────
        else if (data === 'antidetect_panel') {
            await safeEdit(chatId, messageId,
                '🚧 *Moduł w budowie!*\n\nTen moduł jest obecnie w trakcie przebudowy. Wrócimy wkrótce! 🔧',
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        // ────── PROFILE CREATE WIZARD ──────
        else if (data === 'profile_create_start') {
            clearState(userId);
            setState(userId, 'profile_wizard', true);
            setState(userId, 'profile_wizard_step', 'name');
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 1/5*\n\n` +
                `📝 *Podaj nazwę profilu*\n\n` +
                `Nazwa musi mieć od 3 do 10 znaków.\n` +
                `_Przykład: MojProfil_`,
                { reply_markup: { inline_keyboard: [[{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }]] } }
            );
        }

        // OS selection
        else if (data.startsWith('profile_os_')) {
            const os = data.replace('profile_os_', '').replace(/_/g, ' ');
            setState(userId, 'profile_os', os);

            // Generate UA for chosen OS
            const ua = browserManager.generateUserAgent(os);
            setState(userId, 'profile_ua', ua);

            // Step 4: User-Agent (auto-generated, can refresh)
            setState(userId, 'profile_wizard_step', 'ua');
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 4/5*\n\n` +
                `🖥 OS: *${os}*\n\n` +
                `🔀 *User-Agent (wygenerowany automatycznie):*\n\n` +
                `\`${ua}\`\n\n` +
                `Możesz odświeżyć UA lub przejść dalej:`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '🔄 Odśwież UA', callback_data: `profile_refresh_ua_${os.replace(/ /g, '_')}` }],
                    [{ text: '➡️ Dalej', callback_data: 'profile_hw_params' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        else if (data.startsWith('profile_refresh_ua_')) {
            const os = data.replace('profile_refresh_ua_', '').replace(/_/g, ' ');
            const ua = browserManager.generateUserAgent(os);
            setState(userId, 'profile_ua', ua);
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 4/5*\n\n` +
                `🖥 OS: *${os}*\n\n` +
                `🔀 *User-Agent (odświeżony):*\n\n` +
                `\`${ua}\`\n\n` +
                `Możesz odświeżyć UA lub przejść dalej:`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '🔄 Odśwież UA', callback_data: `profile_refresh_ua_${os.replace(/ /g, '_')}` }],
                    [{ text: '➡️ Dalej', callback_data: 'profile_hw_params' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        // Hardware params
        else if (data === 'profile_hw_params') {
            setState(userId, 'profile_wizard_step', 'hw');
            const webglConfig = browserManager.getRandomWebGLConfig();
            setState(userId, 'profile_webgl_vendor', webglConfig.vendor);
            setState(userId, 'profile_webgl_renderer', webglConfig.renderer);

            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 5/5*\n\n` +
                `⚙️ *Parametry sprzętowe*\n\n` +
                `Poniższe parametry zostaną skonfigurowane automatycznie:\n\n` +
                `• WebRTC: *Real*\n` +
                `• Canvas: *Noise*\n` +
                `• WebGL: *Noise*\n` +
                `• WebGL Info: *${webglConfig.vendor} / ${webglConfig.renderer}*\n` +
                `• WebGPU: *On*\n` +
                `• Client Rects: *Noise*\n` +
                `• CPU: *4 rdzenie*\n` +
                `• RAM: *8 GB*\n` +
                `• MAC: *off*\n` +
                `• DeviceName: *off*\n` +
                `• Fonts: *auto*\n\n` +
                `Kliknij *✅ Stwórz profil* aby zakończyć lub *⚙️ Edytuj* aby zmienić parametry:`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '✅ Stwórz profil', callback_data: 'profile_create_confirm' }],
                    [{ text: '⚙️ Edytuj parametry', callback_data: 'profile_hw_edit' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        // HW Edit panel
        else if (data === 'profile_hw_edit') {
            await safeEdit(chatId, messageId,
                `⚙️ *EDYCJA PARAMETRÓW*\n\nWybierz parametr do edycji:`,
                { reply_markup: { inline_keyboard: [
                    [
                        { text: 'WebRTC', callback_data: 'hw_webrtc' },
                        { text: 'Canvas', callback_data: 'hw_canvas' },
                    ],
                    [
                        { text: 'WebGL', callback_data: 'hw_webgl' },
                        { text: 'WebGPU', callback_data: 'hw_webgpu' },
                    ],
                    [
                        { text: 'CPU', callback_data: 'hw_cpu' },
                        { text: 'RAM', callback_data: 'hw_ram' },
                    ],
                    [{ text: '✅ Gotowe — stwórz profil', callback_data: 'profile_create_confirm' }],
                    [{ text: '↩️ Powrót', callback_data: 'profile_hw_params' }],
                ] } }
            );
        }

        else if (data === 'hw_webrtc') {
            await safeEdit(chatId, messageId, '⚙️ *WebRTC:*', { reply_markup: { inline_keyboard: [
                [{ text: 'Real', callback_data: 'hwset_webrtc_Real' }, { text: 'Disabled', callback_data: 'hwset_webrtc_Disabled' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }
        else if (data === 'hw_canvas') {
            await safeEdit(chatId, messageId, '⚙️ *Canvas:*', { reply_markup: { inline_keyboard: [
                [{ text: 'Noise', callback_data: 'hwset_canvas_Noise' }, { text: 'Off', callback_data: 'hwset_canvas_Off' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }
        else if (data === 'hw_webgl') {
            await safeEdit(chatId, messageId, '⚙️ *WebGL:*', { reply_markup: { inline_keyboard: [
                [{ text: 'Noise', callback_data: 'hwset_webgl_Noise' }, { text: 'Off', callback_data: 'hwset_webgl_Off' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }
        else if (data === 'hw_webgpu') {
            await safeEdit(chatId, messageId, '⚙️ *WebGPU:*', { reply_markup: { inline_keyboard: [
                [{ text: 'On', callback_data: 'hwset_webgpu_On' }, { text: 'Off', callback_data: 'hwset_webgpu_Off' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }
        else if (data === 'hw_cpu') {
            await safeEdit(chatId, messageId, '⚙️ *CPU (rdzenie):*', { reply_markup: { inline_keyboard: [
                [{ text: '2', callback_data: 'hwset_cpu_2' }, { text: '4', callback_data: 'hwset_cpu_4' }, { text: '8', callback_data: 'hwset_cpu_8' }],
                [{ text: '12', callback_data: 'hwset_cpu_12' }, { text: '16', callback_data: 'hwset_cpu_16' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }
        else if (data === 'hw_ram') {
            await safeEdit(chatId, messageId, '⚙️ *RAM (GB):*', { reply_markup: { inline_keyboard: [
                [{ text: '2', callback_data: 'hwset_ram_2' }, { text: '4', callback_data: 'hwset_ram_4' }, { text: '8', callback_data: 'hwset_ram_8' }],
                [{ text: '16', callback_data: 'hwset_ram_16' }, { text: '32', callback_data: 'hwset_ram_32' }],
                [{ text: '↩️ Powrót', callback_data: 'profile_hw_edit' }],
            ] } });
        }

        // HW set values
        else if (data.startsWith('hwset_')) {
            const parts = data.replace('hwset_', '').split('_');
            const param = parts[0];
            const value = parts.slice(1).join('_');
            const keyMap = {
                webrtc: 'profile_webrtc',
                canvas: 'profile_canvas',
                webgl: 'profile_webgl_mode',
                webgpu: 'profile_webgpu',
                cpu: 'profile_cpu',
                ram: 'profile_ram',
            };
            if (keyMap[param]) {
                setState(userId, keyMap[param], value);
            }
            await bot.answerCallbackQuery(query.id, { text: `✅ ${param.toUpperCase()} = ${value}`, show_alert: false }).catch(() => {});
            // Return to edit panel
            await safeEdit(chatId, messageId,
                `⚙️ *EDYCJA PARAMETRÓW*\n\nWybierz parametr do edycji:`,
                { reply_markup: { inline_keyboard: [
                    [
                        { text: 'WebRTC', callback_data: 'hw_webrtc' },
                        { text: 'Canvas', callback_data: 'hw_canvas' },
                    ],
                    [
                        { text: 'WebGL', callback_data: 'hw_webgl' },
                        { text: 'WebGPU', callback_data: 'hw_webgpu' },
                    ],
                    [
                        { text: 'CPU', callback_data: 'hw_cpu' },
                        { text: 'RAM', callback_data: 'hw_ram' },
                    ],
                    [{ text: '✅ Gotowe — stwórz profil', callback_data: 'profile_create_confirm' }],
                    [{ text: '↩️ Powrót', callback_data: 'profile_hw_params' }],
                ] } }
            );
        }

        // Profile Create Confirm
        else if (data === 'profile_create_confirm') {
            const profileName = getState(userId, 'profile_name');
            const proxyId = getState(userId, 'profile_proxy_id') || null;
            const os = getState(userId, 'profile_os') || 'Windows 11';
            const ua = getState(userId, 'profile_ua') || browserManager.generateUserAgent(os);
            const cookies = getState(userId, 'profile_cookies') || null;
            const webglConfig = {
                vendor: getState(userId, 'profile_webgl_vendor') || null,
                renderer: getState(userId, 'profile_webgl_renderer') || null,
            };

            if (!profileName) {
                // State was lost — restart wizard
                clearState(userId);
                setState(userId, 'profile_wizard', true);
                setState(userId, 'profile_wizard_step', 'name');
                await safeEdit(chatId, messageId,
                    `⚠️ *Sesja wygasła — podaj nazwę ponownie*\n\n` +
                    `📝 *Podaj nazwę profilu*\n\n` +
                    `Nazwa musi mieć od 3 do 10 znaków.`,
                    { reply_markup: { inline_keyboard: [[{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }]] } }
                );
                return;
            }

            try {
                const profileId = db.createProfile(userId, {
                    name: profileName,
                    proxy_id: proxyId,
                    os: os,
                    user_agent: ua,
                    cookies: cookies,
                    webrtc: getState(userId, 'profile_webrtc') || 'Real',
                    canvas: getState(userId, 'profile_canvas') || 'Noise',
                    webgl: getState(userId, 'profile_webgl_mode') || 'Noise',
                    webgl_vendor: webglConfig.vendor,
                    webgl_renderer: webglConfig.renderer,
                    webgpu: getState(userId, 'profile_webgpu') || 'On',
                    client_rects: 'Noise',
                    cpu_cores: parseInt(getState(userId, 'profile_cpu')) || 4,
                    memory_gb: parseInt(getState(userId, 'profile_ram')) || 8,
                    mac_address: 'off',
                    device_name: 'off',
                    fonts: 'auto',
                });

                clearState(userId);
                await safeEdit(chatId, messageId,
                    `✅ *Profil "${profileName}" został stworzony!*\n\n` +
                    `🆔 ID: ${profileId}\n` +
                    `🖥 OS: ${os}\n` +
                    `🔌 Proxy: ${proxyId ? 'Ustawione' : 'Brak'}\n\n` +
                    `Możesz teraz uruchomić profil z panelu.`,
                    { reply_markup: { inline_keyboard: [
                        [{ text: '📜 Przejdź do profilu', callback_data: `profile_view_${profileId}` }],
                        [{ text: '↩️ Lista profili', callback_data: 'antidetect_panel' }],
                    ] } }
                );
            } catch (e) {
                console.error('[BOT] Profile create error:', e.message);
                await safeEdit(chatId, messageId, `❌ *Błąd tworzenia profilu:* ${e.message}`, { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'antidetect_panel' }]] } });
                clearState(userId);
            }
        }

        // ────── PROFILE VIEW ──────
        else if (data.startsWith('profile_view_')) {
            const profileId = parseInt(data.replace('profile_view_', ''));
            await showProfileDetails(chatId, userId, messageId, profileId);
        }

        // ────── PROFILE CANCEL START ──────
        else if (data.startsWith('profile_cancel_start_')) {
            const profileId = parseInt(data.replace('profile_cancel_start_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            const cancelled = browserManager.cancelLaunch(profileId);
            if (cancelled) {
                await bot.answerCallbackQuery(query.id, { text: '✅ Anulowano uruchamianie', show_alert: false }).catch(() => {});
                await safeEdit(chatId, messageId,
                    `🚫 *Uruchamianie profilu "${profile.name}" anulowane.*`,
                    { reply_markup: { inline_keyboard: [
                        [{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }],
                    ] } }
                );
            } else {
                await bot.answerCallbackQuery(query.id, { text: 'Profil nie jest w trakcie uruchamiania', show_alert: false }).catch(() => {});
            }
        }

        // ────── PROFILE START ──────
        else if (data.startsWith('profile_start_')) {
            const profileId = parseInt(data.replace('profile_start_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            await safeEdit(chatId, messageId,
                `⏳ *Uruchamiam profil "${profile.name}"...*\n\n🔄 Testowanie proxy i start przeglądarki...`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '❌ Anuluj', callback_data: `profile_cancel_start_${profileId}` }],
                ] } }
            );

            try {
                const result = await browserManager.launchProfile(profileId);
                if (result.cancelled) {
                    // Already handled by cancel handler or show message
                    if (!browserManager.isLaunching(profileId)) {
                        await safeEdit(chatId, messageId,
                            `🚫 *Uruchamianie profilu "${profile.name}" anulowane.*`,
                            { reply_markup: { inline_keyboard: [
                                [{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }],
                            ] } }
                        ).catch(() => {});
                    }
                    return;
                }
                if (result.success) {
                    let text = `✅ *Profil "${profile.name}" uruchomiony!*\n\n` +
                        `🌐 Proxy: ${result.proxy}\n` +
                        `🖥 Viewport: ${result.viewport}\n` +
                        `🆔 PID: \`${result.pid || '—'}\`\n\n`;
                    
                    const buttons = [];
                    
                    // Browser access URL button
                    if (result.browserUrl) {
                        text += `🖥 *Kliknij przycisk poniżej, aby otworzyć przeglądarkę w przeglądarce — bez instalacji!*\n\n`;
                        buttons.push([{ text: '🌐 Otwórz przeglądarkę', url: result.browserUrl }]);
                    }
                    
                    if (result.fbLoggedIn) {
                        text += `📘 *Facebook wykryty!* Zalogowano na FB.\n\n` +
                            `Czy chcesz uruchomić auto-logout?`;
                        buttons.push([{ text: '🔐 Uruchom FB Auto-Logout', callback_data: `profile_fb_logout_${profileId}` }]);
                        buttons.push([{ text: '📜 Przejdź do profilu', callback_data: `profile_view_${profileId}` }]);
                        await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
                    } else {
                        buttons.push([{ text: '📜 Przejdź do profilu', callback_data: `profile_view_${profileId}` }]);
                        await safeEdit(chatId, messageId, text, { reply_markup: { inline_keyboard: buttons } });
                    }
                } else {
                    await safeEdit(chatId, messageId,
                        `❌ *Błąd uruchamiania profilu:*\n${result.error}`,
                        { reply_markup: { inline_keyboard: [
                            [{ text: '🔂 Zmień proxy', callback_data: `proxy_change_${profileId}` }],
                            [{ text: '↩️ Powrót', callback_data: `profile_view_${profileId}` }],
                        ] } }
                    );
                }
            } catch (e) {
                console.error('[BOT] Profile start error:', e.message);
                await safeEdit(chatId, messageId,
                    `❌ *Błąd uruchamiania:* ${e.message}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_view_${profileId}` }]] } }
                );
            }
        }

        // ────── PROFILE STOP ──────
        else if (data.startsWith('profile_stop_')) {
            const profileId = parseInt(data.replace('profile_stop_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            try {
                await browserManager.stopProfile(profileId);
                await safeEdit(chatId, messageId,
                    `⏹️ *Profil "${profile.name}" zatrzymany.*`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }]] } }
                );
            } catch (e) {
                await safeEdit(chatId, messageId,
                    `❌ *Błąd zatrzymywania:* ${e.message}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_view_${profileId}` }]] } }
                );
            }
        }

        // ────── PROFILE DELETE ──────
        else if (data.startsWith('profile_delete_confirm_')) {
            const profileId = parseInt(data.replace('profile_delete_confirm_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;
            // Stop if running
            if (browserManager.isProfileRunning(profileId)) {
                await browserManager.stopProfile(profileId);
            }
            db.deleteProfile(profileId, userId);
            await bot.answerCallbackQuery(query.id, { text: `✅ Profil "${profile.name}" usunięty!`, show_alert: true }).catch(() => {});
            await showAntidetectPanel(chatId, userId, messageId);
        }

        else if (data.startsWith('profile_delete_')) {
            const profileId = parseInt(data.replace('profile_delete_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;
            await safeEdit(chatId, messageId,
                `🗑 *Czy na pewno chcesz usunąć profil "${profile.name}"?*\n\n_Ta operacja jest nieodwracalna._`,
                { reply_markup: { inline_keyboard: [
                    [
                        { text: '✅ Tak, usuń', callback_data: `profile_delete_confirm_${profileId}` },
                        { text: '❌ Anuluj', callback_data: `profile_view_${profileId}` },
                    ],
                ] } }
            );
        }

        // ────── COOKIE PANEL ──────
        else if (data.startsWith('profile_cookie_')) {
            const profileId = parseInt(data.replace('profile_cookie_', ''));
            await showCookiePanel(chatId, userId, messageId, profileId);
        }

        else if (data.startsWith('cookie_export_')) {
            const profileId = parseInt(data.replace('cookie_export_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            try {
                const cookies = await browserManager.exportCookies(profileId);
                if (cookies) {
                    // Send as file
                    const tempPath = path.join(__dirname, `cookies_${profileId}_${Date.now()}.json`);
                    fs.writeFileSync(tempPath, JSON.stringify(cookies, null, 2));
                    await bot.sendDocument(chatId, tempPath, {
                        caption: `©️ *Cookie — ${profile.name}*\n\n📦 Wyeksportowano ${cookies.length} cookie.`,
                        parse_mode: 'Markdown',
                    });
                    fs.unlinkSync(tempPath);
                } else {
                    await safeEdit(chatId, messageId, `❌ *Brak cookie do eksportu*\n\n_Profil musi być uruchomiony._`,
                        { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_cookie_${profileId}` }]] } }
                    );
                }
            } catch (e) {
                await safeEdit(chatId, messageId, `❌ *Błąd eksportu:* ${e.message}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_cookie_${profileId}` }]] } }
                );
            }
        }

        else if (data.startsWith('cookie_import_')) {
            const profileId = parseInt(data.replace('cookie_import_', ''));
            clearState(userId);
            setState(userId, 'waiting_for_cookie_import', true);
            setState(userId, 'cookie_import_profile_id', profileId);
            await safeEdit(chatId, messageId,
                `📥 *IMPORTUJ COOKIE — Profil #${profileId}*\n\n` +
                `Wyślij plik .json z cookie lub wklej JSON cookie:`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Anuluj', callback_data: `profile_cookie_${profileId}` }]] } }
            );
        }

        // ────── PROFILE PROXY PANEL ──────
        else if (data === 'profile_proxy_select_none') {
            setState(userId, 'profile_proxy_id', null);
            // Go to cookie step
            setState(userId, 'profile_wizard_step', 'cookie');
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 2b/5*\n\n` +
                `©️ *Cookie (opcjonalnie)*\n\n` +
                `Możesz wkleić cookie JSON lub pominąć ten krok:`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '⏭ Pomiń', callback_data: 'profile_skip_cookie' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        else if (data.startsWith('profile_proxy_sel_')) {
            const proxyId = parseInt(data.replace('profile_proxy_sel_', ''));
            setState(userId, 'profile_proxy_id', proxyId);
            // Go to cookie step
            setState(userId, 'profile_wizard_step', 'cookie');
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 2b/5*\n\n` +
                `©️ *Cookie (opcjonalnie)*\n\n` +
                `Możesz wkleić cookie JSON lub pominąć ten krok:`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '⏭ Pomiń', callback_data: 'profile_skip_cookie' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        else if (data.startsWith('profile_proxy_')) {
            const profileId = parseInt(data.replace('profile_proxy_', ''));
            await showProfileProxyPanel(chatId, userId, messageId, profileId);
        }

        else if (data.startsWith('proxy_refresh_')) {
            const profileId = parseInt(data.replace('proxy_refresh_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            await safeEdit(chatId, messageId, `🔄 *Odświeżam proxy...*`);

            try {
                const result = await browserManager.refreshProxy(profileId);
                if (result.success) {
                    await safeEdit(chatId, messageId,
                        `✅ *Proxy odświeżone!*\n\n🌍 Nowe IP: ${result.newIp || 'Unknown'}`,
                        { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_proxy_${profileId}` }]] } }
                    );
                } else {
                    await safeEdit(chatId, messageId,
                        `❌ *Błąd odświeżania proxy:* ${result.error}`,
                        { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_proxy_${profileId}` }]] } }
                    );
                }
            } catch (e) {
                await safeEdit(chatId, messageId, `❌ *Błąd:* ${e.message}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_proxy_${profileId}` }]] } }
                );
            }
        }

        else if (data.startsWith('proxy_change_')) {
            const profileId = parseInt(data.replace('proxy_change_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;
            const proxies = db.getUserProxies(userId);

            if (proxies.length === 0) {
                await safeEdit(chatId, messageId,
                    `❌ *Brak zapisanych proxy*\n\nNajpierw dodaj proxy w panelu 🔌 PODAJ PROXY SOCKS5.`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_proxy_${profileId}` }]] } }
                );
                return;
            }

            const buttons = proxies.map(p => ([{
                text: `${p.proxy_raw} ${p.external_ip ? `(${p.external_ip})` : ''}`,
                callback_data: `proxy_assign_${profileId}_${p.id}`,
            }]));
            buttons.push([{ text: '❌ Bez proxy', callback_data: `proxy_assign_${profileId}_0` }]);
            buttons.push([{ text: '↩️ Powrót', callback_data: `profile_proxy_${profileId}` }]);

            await safeEdit(chatId, messageId,
                `🔀 *Wybierz proxy dla profilu "${profile.name}":*`,
                { reply_markup: { inline_keyboard: buttons } }
            );
        }

        else if (data.startsWith('proxy_assign_')) {
            const parts = data.replace('proxy_assign_', '').split('_');
            const profileId = parseInt(parts[0]);
            const proxyId = parseInt(parts[1]);
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            db.updateProfile(profileId, { proxy_id: proxyId || null });
            const proxy = proxyId ? db.getProxy(proxyId) : null;
            await bot.answerCallbackQuery(query.id, {
                text: proxy ? `✅ Proxy zmienione na ${proxy.proxy_raw}` : '✅ Proxy usunięte',
                show_alert: true,
            }).catch(() => {});
            await showProfileProxyPanel(chatId, userId, messageId, profileId);
        }

        // ────── FB AUTO-LOGOUT ──────
        else if (data.startsWith('profile_fb_logout_confirm_')) {
            const profileId = parseInt(data.replace('profile_fb_logout_confirm_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            await safeEdit(chatId, messageId,
                `🔐 *FB AUTO-LOGOUT — ${profile.name}*\n\n⏳ Uruchamiam skrypt...\nTo może potrwać kilka minut.`
            );

            try {
                await browserManager.runFbAutoLogout(profileId, async (update) => {
                    try {
                        await safeEdit(chatId, messageId,
                            `🔐 *FB AUTO-LOGOUT — ${profile.name}*\n\n${update}`
                        );
                    } catch (e) { /* ignore edit errors */ }
                });

                await safeEdit(chatId, messageId,
                    `✅ *FB Auto-Logout zakończony!*\n\nProfil: ${profile.name}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót do profilu', callback_data: `profile_view_${profileId}` }]] } }
                );
            } catch (e) {
                await safeEdit(chatId, messageId,
                    `❌ *Błąd FB Auto-Logout:* ${e.message}`,
                    { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_view_${profileId}` }]] } }
                );
            }
        }

        else if (data.startsWith('profile_fb_logout_')) {
            const profileId = parseInt(data.replace('profile_fb_logout_', ''));
            const profile = db.getProfile(profileId);
            if (!profile || profile.user_id !== userId) return;

            await safeEdit(chatId, messageId,
                `🔐 *FB AUTO-LOGOUT*\n\n` +
                `Profil: *${profile.name}*\n\n` +
                `Skrypt automatycznie wyloguje wszystkie sesje z Facebooka/Messengera.\n\n` +
                `⚠️ *Upewnij się, że profil jest uruchomiony i zalogowany na FB!*\n\n` +
                `Kontynuować?`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '✅ Tak, uruchom', callback_data: `profile_fb_logout_confirm_${profileId}` }],
                    [{ text: '❌ Anuluj', callback_data: `profile_view_${profileId}` }],
                ] } }
            );
        }

        else if (data === 'profile_skip_cookie') {
            // Go to OS selection
            setState(userId, 'profile_wizard_step', 'os');
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Krok 3/5*\n\n` +
                `🖥 *Wybierz system operacyjny:*`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '🪟 Windows 11', callback_data: 'profile_os_Windows_11' }],
                    [{ text: '🪟 Windows 10', callback_data: 'profile_os_Windows_10' }],
                    [{ text: '🍎 MacOS', callback_data: 'profile_os_MacOS' }],
                    [{ text: '🐧 Linux', callback_data: 'profile_os_Linux' }],
                    [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                ] } }
            );
        }

        else if (data === 'profile_add_proxy_wizard') {
            // Adding new proxy from the wizard — preserve wizard state
            const savedName = getState(userId, 'profile_name');
            const savedCookies = getState(userId, 'profile_cookies');
            setState(userId, 'profile_wizard_step', 'add_proxy');
            setState(userId, 'waiting_for_proxy_wizard', true);
            // Restore preserved values
            if (savedName) setState(userId, 'profile_name', savedName);
            if (savedCookies) setState(userId, 'profile_cookies', savedCookies);
            await safeEdit(chatId, messageId,
                `📶 *TWORZENIE PROFILU — Dodaj proxy*\n\n` +
                `🔌 Wpisz nowe proxy SOCKS5:\n\n` +
                'Format: `host:port` lub `user:pass@host:port`',
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Bez proxy', callback_data: 'profile_proxy_select_none' }]] } }
            );
        }

        // ────── RETRY BUTTONS ──────
        else if (data === 'retry_amount') {
            clearState(userId);
            setState(userId, 'waiting_for_amount', true);
            await safeEdit(chatId, messageId,
                `💰 *Wpisz kwotę kodu BLIK*\n\n_Podaj kwotę w PLN:_`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        // ────── STATUS MESSAGE BUTTONS (zostawiają wiadomość statusową, otwierają nowy panel) ──────
        else if (data === 'status_menu') {
            try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }); } catch {}
            await showUserPanel(chatId, userId, username, null);
        }

        else if (data === 'status_retry') {
            try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }); } catch {}
            clearState(userId);
            setState(userId, 'waiting_for_amount', true);
            await bot.sendMessage(chatId,
                `💰 *Wpisz kwotę kodu BLIK*\n\n_Podaj kwotę w PLN:_`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        else if (data === 'retry_code') {
            setState(userId, 'waiting_for_code', true);
            const amt = getState(userId, 'amount');
            await safeEdit(chatId, messageId,
                `💷 *Wpisz kod BLIK*\n\n_Kwota: ${formatAmount(amt || 0)} PLN_`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        // ────── APP PANEL ──────
        else if (data === 'app_refresh') {
            if (!isOwner(userId)) return;
            await showAppPanel(chatId, userId, messageId);
        }

        else if (data === 'app_clients_list') {
            if (!isOwner(userId)) return;
            const clients = [];
            if (activeSessions) {
                for (const [token, sess] of activeSessions) {
                    clients.push({
                        prefix: token.substring(0, 8),
                        hwid: sess.hwid ? sess.hwid.substring(0, 12) + '...' : 'N/A',
                        key: sess.key ? sess.key.substring(0, 9) + '***' : 'N/A',
                        lastSeen: sess.lastSeen ? sess.lastSeen.slice(11, 16) : '—',
                        expiresAt: sess.expiresAt ? new Date(sess.expiresAt).toLocaleDateString('pl-PL') : '—',
                    });
                }
            }
            let text = `📋 *KLIENCI ONLINE (${clients.length})*\n\n`;
            if (clients.length === 0) {
                text += '_Brak połączonych klientów._';
            } else {
                for (const c of clients) {
                    text += `🖥 Token: \`${c.prefix}...\`\n`;
                    text += `🆔 HWID: \`${c.hwid}\`\n`;
                    text += `🔑 Klucz: \`${c.key}\`\n`;
                    text += `🕒 Ostatni ping: ${c.lastSeen}\n`;
                    text += `📅 Wygasa: ${c.expiresAt}\n`;
                    text += `────────────────\n`;
                }
            }
            await safeEdit(chatId, messageId, text, {
                reply_markup: { inline_keyboard: [
                    [{ text: '🔄 Odśwież', callback_data: 'app_clients_list' }],
                    [{ text: '↩️ Powrót do panelu', callback_data: 'app_refresh' }],
                ] },
            });
        }

        else if (data === 'app_notify_all') {
            if (!isOwner(userId)) return;
            clearState(userId);
            setState(userId, 'waiting_for_app_notification', true);
            await safeEdit(chatId, messageId,
                `📢 *POWIADOMIENIE DO KLIENTÓW*\n\n` +
                `Wpisz treść powiadomienia, które zostanie wysłane do wszystkich podłączonych klientów (social.exe):`,
                { reply_markup: { inline_keyboard: [[{ text: '❌ Anuluj', callback_data: 'app_refresh' }]] } }
            );
        }

        else if (data === 'app_send_update') {
            if (!isOwner(userId)) return;
            clearState(userId);
            setState(userId, 'waiting_for_update_url', true);
            await safeEdit(chatId, messageId,
                `📤 *WYŚLIJ AKTUALIZACJĘ*\n\n` +
                `Podaj URL do nowej wersji aplikacji (np. https://example.com/social_v2.1.exe):\n\n` +
                `_Aktualizacja zostanie rozesłana do wszystkich podłączonych klientów._`,
                { reply_markup: { inline_keyboard: [[{ text: '❌ Anuluj', callback_data: 'app_refresh' }]] } }
            );
        }

        else if (data === 'app_session_stats') {
            if (!isOwner(userId)) return;
            const stats = db.getTotalStats();
            const connectedClients = activeSessions ? activeSessions.size : 0;
            const uptime = Math.floor(process.uptime());
            const uptimeFmt = formatDurationPL(Math.floor(uptime / 60));
            const text =
                `📊 *STATYSTYKI SESJI*\n\n` +
                `🖥 *Serwer API:*\n` +
                `• Port: 3000\n` +
                `• Uptime: ${uptimeFmt}\n` +
                `• Klienci online: ${connectedClients}\n\n` +
                `👥 *Użytkownicy systemu:*\n` +
                `• Łącznie: ${stats.totalUsers}\n` +
                `• Zweryfikowani: ${stats.verifiedUsers}\n` +
                `• Saldo systemu: ${stats.totalBalance.toFixed(2)} PLN\n\n` +
                `💰 *Finanse:*\n` +
                `• Wpłaty: ${stats.totalDeposits.toFixed(2)} PLN\n` +
                `• Wypłaty: ${stats.totalWithdrawals.toFixed(2)} PLN`;
            await safeEdit(chatId, messageId, text, {
                reply_markup: { inline_keyboard: [
                    [{ text: '🔄 Odśwież', callback_data: 'app_session_stats' }],
                    [{ text: '↩️ Powrót', callback_data: 'app_refresh' }],
                ] },
            });
        }

        else if (data === 'app_block_client') {
            if (!isOwner(userId)) return;
            clearState(userId);
            setState(userId, 'waiting_for_block_hwid', true);
            await safeEdit(chatId, messageId,
                `🚫 *ZABLOKUJ KLIENTA*\n\n` +
                `Wpisz HWID lub Token klienta, którego chcesz rozłączyć:`,
                { reply_markup: { inline_keyboard: [[{ text: '❌ Anuluj', callback_data: 'app_refresh' }]] } }
            );
        }


        // ────── ADMIN PANEL ──────
        else if (data === 'admin_panel' || data === 'back_to_admin') {
            await showAdminPanel(chatId, userId, messageId);
        }

        // ────── NOOP ──────
        else if (data === 'noop') {
            // do nothing
        }

        // ────── ANNOUNCEMENT ──────
        else if (data === 'announcement') {
            if (!isAdmin(userId)) return;
            clearState(userId);
            setState(userId, 'waiting_for_announcement', true);
            await safeEdit(chatId, messageId,
                '📢 *Wprowadź treść komunikatu:*\n\n_Komunikat zostanie wysłany do wszystkich zweryfikowanych użytkowników._'
            );
        }

        // ────── TOGGLE BLIK ──────
        else if (data === 'toggle_blik') {
            if (!isAdmin(userId)) return;
            const cur = db.getSetting('blik_status');
            const nw = cur === 'on' ? 'off' : 'on';
            db.updateSetting('blik_status', nw);
            db.logAdminAction(userId, 'toggle_blik', `${cur} → ${nw}`);
            await showAdminPanel(chatId, userId, messageId);
        }

        // ────── SET LIMIT ──────
        else if (data === 'set_limit') {
            if (!isAdmin(userId)) return;
            clearState(userId);
            setState(userId, 'waiting_for_limit', true);
            const cur = db.getSetting('blik_limit');
            await safeEdit(chatId, messageId,
                `📈 *Ustawianie limitu transakcji BLIK*\n\nAktualny limit: ${cur} PLN\n\nWprowadź nową kwotę limitu:`
            );
        }

        // ────── STATS PANEL ──────
        else if (data === 'stats_panel' || data === 'refresh_stats') {
            if (!isAdmin(userId)) return;
            if (data === 'refresh_stats') db.updateStatistics();
            const stats = db.getTotalStats();
            const blikStats = db.getBlikStatsByStatus();
            const wStats = db.getWithdrawalStatsByStatus();

            let text = `📊 *STATY Z BOTA*\n\n` +
                `👥 *Użytkownicy:*\n\n` +
                `• Łącznie: ${stats.totalUsers}\n` +
                `• Zweryfikowani: ${stats.verifiedUsers}\n` +
                `• Saldo systemu: ${stats.totalBalance.toFixed(2)} PLN\n\n` +
                `💰 *Finanse:*\n\n` +
                `• Łączne wpłaty: ${stats.totalDeposits.toFixed(2)} PLN\n` +
                `• Łączne wypłaty: ${stats.totalWithdrawals.toFixed(2)} PLN\n\n`;

            if (blikStats.length) {
                text += '💳 *Transakcje BLIK:*\n\n';
                for (const s of blikStats)
                    text += `• ${config.BLIK_STATUSES[s.status] || s.status}: ${s.count} (${s.total_amount.toFixed(2)} PLN)\n`;
                text += '\n';
            }
            if (wStats.length) {
                text += '💸 *Wypłaty:*\n\n';
                for (const s of wStats)
                    text += `• ${config.WITHDRAWAL_STATUSES[s.status] || s.status}: ${s.count} (${s.total_amount.toFixed(2)} PLN)\n`;
            }

            const kb = { inline_keyboard: [
                [{ text: '🔄 Odśwież', callback_data: 'refresh_stats' }],
                [{ text: '↩️ Powrót do panelu', callback_data: 'admin_panel' }],
            ] };
            await safeEdit(chatId, messageId, text, { reply_markup: kb });
        }

        // ────── LOGS ──────
        else if (data === 'logs_panel') {
            if (!isAdmin(userId)) return;
            const logs = db.getRecentAdminLogs(15);
            let text = '📝 *OSTATNIE LOGI ADMINISTRATORÓW*\n\n';
            if (!logs.length) {
                text += '_Brak logów._';
            } else {
                const actionNames = {
                    send_announcement: '📢 Wysłano komunikat',
                    toggle_blik: '🔘 Zmieniono status BLIK',
                    set_limit: '📈 Ustawiono limit',
                    user_verified: '✅ Zweryfikowano użytkownika',
                    user_rejected: '❌ Odrzucono użytkownika',
                    withdrawal_processed: '💸 Przetworzono wypłatę',
                    edit_balance: '💰 Edytowano saldo',
                    generate_keys: '🔑 Wygenerowano klucze',
                };
                for (const log of logs) {
                    const ts = new Date(log.created_date);
                    const timeStr = `${ts.getHours().toString().padStart(2,'0')}:${ts.getMinutes().toString().padStart(2,'0')} ${ts.getDate().toString().padStart(2,'0')}.${(ts.getMonth()+1).toString().padStart(2,'0')}`;
                    text += `🕒 *${timeStr}*\n`;
                    text += `👤 ${log.username ? '@' + log.username : 'ID:' + log.admin_id}\n`;
                    text += `📋 ${actionNames[log.action] || log.action}\n`;
                    if (log.details) text += `📝 ${log.details}\n`;
                    text += '──────────────────────────────\n';
                }
            }
            await safeEdit(chatId, messageId, text, {
                reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót do panelu', callback_data: 'admin_panel' }]] },
            });
        }

        // ────── CHECK EXPIRED ──────
        else if (data === 'check_expired') {
            if (!isAdmin(userId)) return;
            const cnt = db.checkExpiredBlikCodes();
            await bot.answerCallbackQuery(query.id, { text: `✅ Oznaczono ${cnt} wygasłych kodów.`, show_alert: true }).catch(() => {});
            await showAdminPanel(chatId, userId, messageId);
        }

        // ────── ACCEPT/REJECT USER APPLICATION ──────
        else if (data.startsWith('accept_')) {
            if (!isAdmin(userId)) { await bot.answerCallbackQuery(query.id, { text: '❌ Brak uprawnień!', show_alert: true }); return; }
            const targetId = parseInt(data.split('_')[1]);
            db.updateUser(targetId, { verified: 1, last_rejection: null });
            db.logAdminAction(userId, 'user_verified', `User ${targetId}`);
            const origText = query.message.text || query.message.caption || '';
            await safeEdit(chatId, messageId, origText + `\n\n✅ *ZGŁOSZENIE ZATWIERDZONE*\n👤 Admin: @${username}`);
            await bot.sendMessage(targetId, '🎉 *Twoje zgłoszenie zostało zatwierdzone!*\n\nTeraz masz dostęp do wszystkich funkcji systemu.', { parse_mode: 'Markdown' }).catch(() => {});
        }

        else if (data.startsWith('reject_')) {
            if (!isAdmin(userId)) { await bot.answerCallbackQuery(query.id, { text: '❌ Brak uprawnień!', show_alert: true }); return; }
            const targetId = parseInt(data.split('_')[1]);
            db.updateUser(targetId, { verified: 0, last_rejection: new Date().toISOString() });
            db.logAdminAction(userId, 'user_rejected', `User ${targetId}`);
            const origText = query.message.text || query.message.caption || '';
            await safeEdit(chatId, messageId, origText + `\n\n❌ *ZGŁOSZENIE ODRZUCONE*\n👤 Admin: @${username}`);
            await bot.sendMessage(targetId, '❌ *Twoje zgłoszenie zostało odrzucone.*\n\nMożesz złożyć ponowne zgłoszenie za 12 godzin.', { parse_mode: 'Markdown' }).catch(() => {});
        }

        // ────── TAKE BLIK CODE ──────
        else if (data.startsWith('take_code_')) {
            const codeId = parseInt(data.replace('take_code_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) { await bot.answerCallbackQuery(query.id, { text: '❌ Kod nie znaleziony!', show_alert: true }); return; }
            if (codeData.status !== 'pending') { await bot.answerCallbackQuery(query.id, { text: '❌ Kod został już zabrany!', show_alert: true }); return; }

            db.updateBlikCodeStatus(codeId, 'taken', userId);
            const codeUser = db.getUser(codeData.user_id);
            const cashUsername = username || `ID:${userId}`;
            const codeUsername = codeUser?.username || codeData.user_id;

            // Powiadom usera
            await bot.sendMessage(codeData.user_id,
                `🔒 *Twój kod został zajęty*\n\n` +
                `_Cashouter pracuje nad Twoim kodem..._`,
                { parse_mode: 'Markdown' }
            ).catch(() => {});

            // Edytuj oryginalną wiadomość w grupie na "KOD ZAJĘTY"
            const userMentionGroup = codeUser?.username
                ? `<a href='tg://user?id=${codeData.user_id}'>@${codeUser.username}</a>`
                : `<code>${codeData.user_id}</code>`;
            const cashMentionGroup = `<a href='tg://user?id=${userId}'>@${cashUsername}</a>`;
            await safeEdit(chatId, messageId,
                `🔒 <b>K O D   Z A J Ę T Y</b> 🔒\n\n` +
                `Kod użytkownika ${userMentionGroup} został zajęty przez cashoutera ${cashMentionGroup}\n\n` +
                `🧾 <b>Kwota:</b> ${formatAmount(codeData.amount)} PLN\n` +
                `🏷 <b>Kod:</b> <code>*** ***</code>`,
                { parse_mode: 'HTML' }
            );

            // DM do cashoutera — nowy styl
            await bot.sendMessage(userId,
                `🔖 *Oznacz prawidłowy status transakcji użytkownika @${codeUsername}*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                    [{ text: '📲 Do zaakceptowania w banku', callback_data: `code_to_accept_${codeId}` }],
                    [{ text: '🚫 Kod nieprawidłowy', callback_data: `code_invalid_${codeId}` }],
                ] } }
            );
        }

        // ────── CODE TO ACCEPT ──────
        else if (data.startsWith('code_to_accept_')) {
            const codeId = parseInt(data.replace('code_to_accept_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            const codeUser = db.getUser(codeData.user_id);

            await bot.sendMessage(codeData.user_id,
                `📲 Transakcja oczekuje na zatwierdzenie!\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN\n\n` +
                `_Po zatwierdzeniu środki automatycznie zostaną przetworzone!_`,
                { parse_mode: 'Markdown' }
            ).catch(() => {});

            await safeEdit(chatId, messageId,
                `🔖 *Oznacz prawidłowy status transakcji użytkownika @${codeUser?.username || codeData.user_id}*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '✅ Kod zaakceptowany!', callback_data: `code_accepted_${codeId}` }],
                    [{ text: '⛔️ Odrzucona', callback_data: `code_rejected_${codeId}` }],
                    [{ text: '⭕️ Brak środków/limit', callback_data: `code_no_funds_${codeId}` }],
                    [{ text: '📵 Niezaakceptowana', callback_data: `code_not_accepted_${codeId}` }],
                ] } }
            );
        }

        // ────── CODE STATUS (with confirm step) ──────
        else if (data.startsWith('code_accepted_confirm_')) {
            const codeId = parseInt(data.replace('code_accepted_confirm_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            db.updateBlikCodeStatus(codeId, 'completed');
            const codeUser = db.getUser(codeData.user_id);
            if (codeUser) {
                const newBal = (codeUser.balance || 0) + (codeData.amount * 0.7);
                db.updateUser(codeData.user_id, { balance: newBal });
                await bot.sendMessage(codeData.user_id,
                    `✅ Płatność została potwierdzona przez cashoutera!\n\n` +
                    `🏷 \`${codeData.code}\`\n` +
                    `💸 ${formatAmount(codeData.amount)} PLN\n\n` +
                    `💰 *+${(codeData.amount * 0.7).toFixed(2)} PLN* na saldo`,
                    {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[
                                { text: '↩️ Wróć do menu', callback_data: 'status_menu' },
                                { text: '🔁 Spróbuj ponownie', callback_data: 'status_retry' },
                            ]],
                        },
                    }
                ).catch(() => {});
            }
            const cashouter = codeData.cashouter_id ? db.getUser(codeData.cashouter_id) : null;
            const acceptedGroupText =
                `<b>✅ @${cashouter?.username || (username || userId)}  oznaczył kod @${codeUser?.username || codeData.user_id} jako zaakceptowany!</b>\n\n` +
                `🏷 <code>${codeData.code}</code>\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`;
            await bot.sendMessage(config.CASHOUT_GROUP_ID, acceptedGroupText, { parse_mode: 'HTML' });
            await safeEdit(chatId, messageId,
                `✅ *Zaakceptowałeś płatność użytkownika @${codeUser?.username || codeData.user_id}!*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Menu', callback_data: 'status_menu' }]] } }
            );
        }

        else if (data.startsWith('code_rejected_confirm_')) {
            const codeId = parseInt(data.replace('code_rejected_confirm_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            db.updateBlikCodeStatus(codeId, 'rejected');
            const codeUser = db.getUser(codeData.user_id);
            if (codeUser) {
                await bot.sendMessage(codeData.user_id,
                    `⛔️ Podany kod został *ODRZUCONY!*\n\n` +
                    `🏷 \`${codeData.code}\`\n` +
                    `💸 ${formatAmount(codeData.amount)} PLN`,
                    {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[
                                { text: '↩️ Wróć do menu', callback_data: 'status_menu' },
                                { text: '🔁 Spróbuj ponownie', callback_data: 'status_retry' },
                            ]],
                        },
                    }
                ).catch(() => {});
            }
            const cashouter = codeData.cashouter_id ? db.getUser(codeData.cashouter_id) : null;
            const rejectedGroupText =
                `⛔️ @${cashouter?.username || (username || userId)}  oznaczył kod @${codeUser?.username || codeData.user_id} jako <b>ODRZUCONY!</b>\n\n` +
                `🏷 <code>${codeData.code}</code>\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`;
            await bot.sendMessage(config.CASHOUT_GROUP_ID, rejectedGroupText, { parse_mode: 'HTML' });
            await safeEdit(chatId, messageId,
                `⛔️ *Odrzuciłeś kod użytkownika @${codeUser?.username || codeData.user_id}*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Menu', callback_data: 'status_menu' }]] } }
            );
        }

        else if (data.startsWith('code_no_funds_confirm_')) {
            const codeId = parseInt(data.replace('code_no_funds_confirm_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            db.updateBlikCodeStatus(codeId, 'no_funds');
            const codeUser = db.getUser(codeData.user_id);
            if (codeUser) {
                await bot.sendMessage(codeData.user_id,
                    `*⭕️ Brak środków lub limit na koncie*\n\n` +
                    `🏷 \`${codeData.code}\`\n` +
                    `💸 ${formatAmount(codeData.amount)} PLN`,
                    {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[
                                { text: '↩️ Wróć do menu', callback_data: 'status_menu' },
                                { text: '🔁 Spróbuj ponownie', callback_data: 'status_retry' },
                            ]],
                        },
                    }
                ).catch(() => {});
            }
            const cashouter = codeData.cashouter_id ? db.getUser(codeData.cashouter_id) : null;
            const noFundsGroupText =
                `<b>⭕️@${cashouter?.username || (username || userId)} oznaczył kod @${codeUser?.username || codeData.user_id} jako  limit/brak środków</b>\n\n` +
                `🏷 <code>${codeData.code}</code>\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`;
            await bot.sendMessage(config.CASHOUT_GROUP_ID, noFundsGroupText, { parse_mode: 'HTML' });
            await safeEdit(chatId, messageId,
                `⭕️ *Oznaczyłeś że użytkownik @${codeUser?.username || codeData.user_id} nie ma środków lub ma limit!*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Menu', callback_data: 'status_menu' }]] } }
            );
        }

        else if (data.startsWith('code_not_accepted_confirm_')) {
            const codeId = parseInt(data.replace('code_not_accepted_confirm_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            db.updateBlikCodeStatus(codeId, 'not_accepted');
            const codeUser = db.getUser(codeData.user_id);
            if (codeUser) {
                await bot.sendMessage(codeData.user_id,
                    `*📵 Podany kod nie został został zaakceptowany!*\n\n` +
                    `🏷 \`${codeData.code}\`\n` +
                    `💸 ${formatAmount(codeData.amount)} PLN`,
                    {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[
                                { text: '↩️ Wróć do menu', callback_data: 'status_menu' },
                                { text: '🔁 Spróbuj ponownie', callback_data: 'status_retry' },
                            ]],
                        },
                    }
                ).catch(() => {});
            }
            const cashouter = codeData.cashouter_id ? db.getUser(codeData.cashouter_id) : null;
            const notAcceptedGroupText =
                `<b>📵 @${cashouter?.username || (username || userId)} oznaczył kod @${codeUser?.username || codeData.user_id} jako niezaakceptowany!</b>\n\n` +
                `🏷 <code>${codeData.code}</code>\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`;
            await bot.sendMessage(config.CASHOUT_GROUP_ID, notAcceptedGroupText, { parse_mode: 'HTML' });
            await safeEdit(chatId, messageId,
                `📵 *Użytkownik @${codeUser?.username || codeData.user_id} niezaakceptował transakcji w aplikacji bankowej*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Menu', callback_data: 'status_menu' }]] } }
            );
        }

        // ── Confirm step (before final status) ──
        else if (data.startsWith('code_accepted_')) {
            const codeId = parseInt(data.replace('code_accepted_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            await safeEdit(chatId, messageId,
                `🃏 *Oznacz prawidłowy status!!!* 🃏\n\n` +
                `💼 *Kod:* \`${codeData.code}\`\n` +
                `💷 *Kwota:* ${formatAmount(codeData.amount)} PLN\n\n` +
                `*Potwierdzasz że transakcja została zatwierdzona?*`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '🔰 Jestem pewny', callback_data: `code_accepted_confirm_${codeId}` }],
                    [{ text: '🔁 Powrót do statusów', callback_data: `code_back_to_statuses_${codeId}` }],
                ] } }
            );
        }

        else if (data.startsWith('code_rejected_')) {
            const codeId = parseInt(data.replace('code_rejected_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            await safeEdit(chatId, messageId,
                `🃏 *Oznacz prawidłowy status!!!* 🃏\n\n` +
                `💼 *Kod:* \`${codeData.code}\`\n` +
                `💷 *Kwota:* ${formatAmount(codeData.amount)} PLN\n\n` +
                `*Potwierdzasz że kod został odrzucony?*`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '📝 Jestem pewny', callback_data: `code_rejected_confirm_${codeId}` }],
                    [{ text: '🔁 Powrót do statusów', callback_data: `code_back_to_statuses_${codeId}` }],
                ] } }
            );
        }

        else if (data.startsWith('code_no_funds_')) {
            const codeId = parseInt(data.replace('code_no_funds_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            await safeEdit(chatId, messageId,
                `🃏 *Oznacz prawidłowy status!!!* 🃏\n\n` +
                `💼 *Kod:* \`${codeData.code}\`\n` +
                `💷 *Kwota:* ${formatAmount(codeData.amount)} PLN\n\n` +
                `*Potwierdzasz brak środków/limit?*`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '📝 Jestem pewny', callback_data: `code_no_funds_confirm_${codeId}` }],
                    [{ text: '🔁 Powrót do statusów', callback_data: `code_back_to_statuses_${codeId}` }],
                ] } }
            );
        }

        else if (data.startsWith('code_not_accepted_')) {
            const codeId = parseInt(data.replace('code_not_accepted_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            await safeEdit(chatId, messageId,
                `🃏 *Oznacz prawidłowy status!!!* 🃯\n\n` +
                `💼 *Kod:* \`${codeData.code}\`\n` +
                `💷 *Kwota:* ${formatAmount(codeData.amount)} PLN\n\n` +
                `*Potwierdzasz że transakcja nie została zaakceptowana?*`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '📝 Jestem pewny', callback_data: `code_not_accepted_confirm_${codeId}` }],
                    [{ text: '🔁 Powrót do statusów', callback_data: `code_back_to_statuses_${codeId}` }],
                ] } }
            );
        }

        else if (data.startsWith('code_back_to_statuses_')) {
            const codeId = parseInt(data.replace('code_back_to_statuses_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            const codeUser = db.getUser(codeData.user_id);
            await safeEdit(chatId, messageId,
                `🔖 *Oznacz prawidłowy status transakcji użytkownika @${codeUser?.username || codeData.user_id}*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '✅ Kod zaakceptowany!', callback_data: `code_accepted_${codeId}` }],
                    [{ text: '⛔️ Odrzucona', callback_data: `code_rejected_${codeId}` }],
                    [{ text: '⭕️ Brak środków/limit', callback_data: `code_no_funds_${codeId}` }],
                    [{ text: '📵 Niezaakceptowana', callback_data: `code_not_accepted_${codeId}` }],
                ] } }
            );
        }

        // ────── CODE INVALID ──────
        else if (data.startsWith('code_invalid_')) {
            const codeId = parseInt(data.replace('code_invalid_', ''));
            const codeData = db.getBlikCode(codeId);
            if (!codeData) return;
            db.updateBlikCodeStatus(codeId, 'invalid');
            const codeUser = db.getUser(codeData.user_id);
            const cashouter = codeData.cashouter_id ? db.getUser(codeData.cashouter_id) : null;
            await bot.sendMessage(codeData.user_id,
                `🚫 Podany kod jest *NIEPRAWIDŁOWY!*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '↩️ Wróć do menu', callback_data: 'status_menu' },
                            { text: '🔁 Spróbuj ponownie', callback_data: 'status_retry' },
                        ]],
                    },
                }
            ).catch(() => {});
            const invalidGroupText =
                `🚫 @${cashouter?.username || (username || userId)}  oznaczył kod @${codeUser?.username || codeData.user_id} jako <b>NIEPRAWIDŁOWY!</b>\n\n` +
                `🏷 <code>${codeData.code}</code>\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`;
            await bot.sendMessage(config.CASHOUT_GROUP_ID, invalidGroupText, { parse_mode: 'HTML' });
            await safeEdit(chatId, messageId,
                `🚫 *Kod użytkownika @${codeUser?.username || codeData.user_id} oznaczyłeś jako nieprawidłowy!*\n\n` +
                `🏷 \`${codeData.code}\`\n` +
                `💸 ${formatAmount(codeData.amount)} PLN`,
                { reply_markup: { inline_keyboard: [[{ text: '↩️ Menu', callback_data: 'status_menu' }]] } }
            );
        }

        // ────── WITHDRAWAL DONE ──────
        else if (data.startsWith('withdrawal_done_')) {
            const wId = parseInt(data.replace('withdrawal_done_', ''));
            const wd = db.getWithdrawal(wId);
            if (!wd) { await bot.answerCallbackQuery(query.id, { text: '❌ Nie znaleziono wypłaty!', show_alert: true }); return; }
            if (wd.status !== 'pending') { await bot.answerCallbackQuery(query.id, { text: '⚠️ Wypłata została już zrealizowana!', show_alert: true }); return; }

            db.updateWithdrawalStatus(wId, 'completed', userId);
            const wUser = db.getUser(wd.user_id);
            db.logAdminAction(userId, 'withdrawal_processed', `Withdrawal ${wId}: ${wd.amount} PLN to ${wUser?.username || wd.user_id}`);

            await bot.sendMessage(wd.user_id,
                `✅ *Twoja wypłata została zrealizowana!*\n\n💰 Kwota: ${wd.amount} PLN\n📫 Adres LTC: ${wd.ltc_address}\n\n_Środki powinny dotrzeć w ciągu kilku minut_`,
                { parse_mode: 'Markdown', reply_markup: backMenu() }
            ).catch(() => {});

            const origText = query.message.text || query.message.caption || '';
            await safeEdit(chatId, messageId,
                origText + `\n\n✅ *WYPŁATA ZREALIZOWANA*\n👤 Operator: @${username}\n🕒 Czas: ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`
            );
            await bot.answerCallbackQuery(query.id, { text: '✅ Wypłata oznaczona jako zrealizowana!', show_alert: true }).catch(() => {});
        }

        // ────── USER DETAILS (admin) ──────
        else if (data.startsWith('user_details_')) {
            if (!isAdmin(userId)) return;
            const targetId = parseInt(data.replace('user_details_', ''));
            const ud = db.getUser(targetId);
            if (!ud) { await safeEdit(chatId, messageId, '❌ *Użytkownik nie istnieje*'); return; }

            const codes = db.getUserBlikCodes(targetId);
            const wds = db.getUserWithdrawals(targetId);
            const totalDep = codes.filter(c => c.status === 'completed').reduce((s, c) => s + c.amount, 0);
            const totalWd = wds.filter(w => w.status === 'completed').reduce((s, w) => s + w.amount, 0);

            let text =
                `👤 *Szczegóły użytkownika*\n\n` +
                `🆔 ID: ${ud.user_id}\n` +
                `👤 Nazwa: @${ud.username || 'Brak'}\n` +
                `📅 Data rejestracji: ${ud.created_date}\n` +
                `✅ Status: ${ud.verified ? 'Zweryfikowany' : 'Niezweryfikowany'}\n` +
                `💰 Saldo: ${(ud.balance || 0).toFixed(2)} PLN\n` +
                `🌐 Adres LTC: ${ud.ltc_address || 'Brak'}\n\n` +
                `📊 *Statystyki:*\n` +
                `• Wpłaty: ${totalDep.toFixed(2)} PLN\n` +
                `• Wypłaty: ${totalWd.toFixed(2)} PLN\n` +
                `• Transakcje BLIK: ${codes.length}\n` +
                `• Wypłaty: ${wds.length}`;

            const kb = { inline_keyboard: [
                [
                    { text: '📊 Transakcje', callback_data: `user_transactions_${targetId}` },
                    { text: '💰 Edytuj saldo', callback_data: `edit_balance_${targetId}` },
                ],
                [{ text: '↩️ Powrót', callback_data: 'admin_panel' }],
            ] };
            await safeEdit(chatId, messageId, text, { reply_markup: kb });
        }

        // ────── USER TRANSACTIONS (admin) ──────
        else if (data.startsWith('user_transactions_')) {
            if (!isAdmin(userId)) return;
            const targetId = parseInt(data.replace('user_transactions_', ''));
            const ud = db.getUser(targetId);
            if (!ud) { await safeEdit(chatId, messageId, '❌ *Użytkownik nie istnieje*'); return; }

            const codes = db.getUserBlikCodes(targetId, 20);
            const wds = db.getUserWithdrawals(targetId, 20);
            let text = `📊 *Transakcje użytkownika @${ud.username || 'Brak'}*\n\n`;
            if (codes.length) {
                text += '💳 *Transakcje BLIK:*\n';
                for (const c of codes)
                    text += `• ${c.amount} PLN - ${config.BLIK_STATUSES[c.status] || c.status} (${c.created_date?.slice(0, 10)})\n`;
                text += '\n';
            }
            if (wds.length) {
                text += '💸 *Wypłaty:*\n';
                for (const w of wds) {
                    text += `• ${w.amount} PLN - ${config.WITHDRAWAL_STATUSES[w.status] || w.status} (${w.created_date?.slice(0, 10)})\n`;
                    if (w.ltc_address) text += `  Adres: ${w.ltc_address}\n`;
                }
            }
            if (!codes.length && !wds.length) text += '📭 *Brak transakcji*';

            const kb = { inline_keyboard: [
                [{ text: '👤 Szczegóły użytkownika', callback_data: `user_details_${targetId}` }],
                [{ text: '↩️ Powrót do panelu', callback_data: 'admin_panel' }],
            ] };
            await safeEdit(chatId, messageId, text, { reply_markup: kb });
        }

        // ────── EDIT BALANCE (admin) ──────
        else if (data.startsWith('edit_balance_')) {
            if (!isAdmin(userId)) return;
            const targetId = parseInt(data.replace('edit_balance_', ''));
            const ud = db.getUser(targetId);
            if (!ud) { await safeEdit(chatId, messageId, '❌ *Użytkownik nie istnieje*'); return; }
            clearState(userId);
            setState(userId, 'waiting_for_balance_edit', true);
            setState(userId, 'editing_user_id', targetId);
            await safeEdit(chatId, messageId,
                `💰 *Edycja salda użytkownika @${ud.username || 'Brak'}*\n\nAktualne saldo: ${(ud.balance || 0).toFixed(2)} PLN\n\nWprowadź nowe saldo:`
            );
        }

        else {
            console.warn('[BOT] Unknown callback:', data);
        }

    } catch (err) {
        console.error('[BOT] Callback error:', err.message);
    }
});

// ═══════════════════════════════════════════════
// TEXT MESSAGE HANDLER
// ═══════════════════════════════════════════════

bot.on('message', async (msg) => {
    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const text = msg.text.trim();

    try {
        // ── AMOUNT ──
        if (getState(userId, 'waiting_for_amount')) {
            const [ok, amount] = safeFloat(text);
            if (!ok) { await bot.sendMessage(chatId, '❌ *Proszę podać poprawną kwotę*', { parse_mode: 'Markdown' }); return; }
            const limit = parseFloat(db.getSetting('blik_limit'));
            const minDep = parseFloat(db.getSetting('minimum_deposit') || '200');
            if (amount > limit) {
                await bot.sendMessage(chatId, `🔀 *Podana kwota jest zbyt wysoka!*\n\n\n📶 Obecny limit to: *${limit}* PLN`, {
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '🔂 Spróbuj ponownie', callback_data: 'retry_amount' }]] },
                });
                return;
            }
            if (amount < minDep) {
                await bot.sendMessage(chatId, `🔀 *Podana kwota jest zbyt niska!*\n\n\n📶 Obecny limit to: *${minDep}* PLN`, {
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '🔂 Spróbuj ponownie', callback_data: 'retry_amount' }]] },
                });
                return;
            }
            setState(userId, 'amount', amount);
            setState(userId, 'waiting_for_code', true);
            delete userState[userId].waiting_for_amount;
            await bot.sendMessage(chatId,
                `💷 *Wpisz kod BLIK*\n\n_Kwota: ${formatAmount(amount)} PLN_`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'menu' }]] } }
            );
        }

        // ── CODE ──
        else if (getState(userId, 'waiting_for_code')) {
            const code = text;
            const amount = getState(userId, 'amount') || 0;
            const user = msg.from;

            if (db.getSetting('blik_status') !== 'on') {
                await bot.sendMessage(chatId, '❌ *Usługa BLIK jest obecnie wyłączona*', { parse_mode: 'Markdown', reply_markup: backMenu() });
                clearState(userId);
                return;
            }
            const userData = db.getUser(userId);
            if (!userData?.verified) {
                await bot.sendMessage(chatId, '❌ *Twoje konto nie zostało zweryfikowane*', { parse_mode: 'Markdown', reply_markup: backMenu() });
                clearState(userId);
                return;
            }

            let normalizedCode;
            if (/^\d{6}$/.test(code)) {
                normalizedCode = code;
            } else if (/^\d{3}\s\d{3}$/.test(code)) {
                normalizedCode = code.replace(/\s/g, '');
            } else if (code.includes(' ')) {
                await bot.sendMessage(chatId,
                    `🛑 *BŁĄD W FORMATOWANIU TWOJEGO KODU* 🛑\n\n\n〽️Kwota kodu blik: *${amount}* PLN`,
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔧 Podaj jeszcze raz', callback_data: 'retry_code' }]] } }
                );
                return;
            } else if (!/^\d+$/.test(code.replace(/\s/g, ''))) {
                await bot.sendMessage(chatId, '🛑 *BŁĄD* 🛑\n\n\n〽️Kod może zawierać tylko cyfry!', {
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '🔧 Podaj jeszcze raz', callback_data: 'retry_code' }]] },
                });
                return;
            } else if (code.length < 6) {
                await bot.sendMessage(chatId,
                    `🛠 *Twój kod jest za krótki, spróbuj ponownie*\n\n\n〽️Kwota kodu blik: *${amount}* PLN`,
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔧 Podaj jeszcze raz', callback_data: 'retry_code' }]] } }
                );
                return;
            } else if (code.length === 7) {
                await bot.sendMessage(chatId,
                    `🛠 *Twój kod jest za długi, spróbuj ponownie*\n\n\n〽️Kwota kodu blik: *${amount}* PLN`,
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔧 Podaj jeszcze raz', callback_data: 'retry_code' }]] } }
                );
                return;
            } else if (code.length >= 8) {
                await bot.sendMessage(chatId, '🛑 *BŁĄD* 🛑', { parse_mode: 'Markdown' });
                clearState(userId);
                return;
            } else {
                await bot.sendMessage(chatId, '🛑 *BŁĄD* 🛑\n\n\n〽️Nieprawidłowy format kodu', {
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '🔧 Podaj jeszcze raz', callback_data: 'retry_code' }]] },
                });
                return;
            }

            const codeId = db.addBlikCode(userId, amount, normalizedCode);
            if (!codeId) {
                await bot.sendMessage(chatId, '❌ *Błąd zapisu kodu*\n\nSpróbuj ponownie za chwilę.', { parse_mode: 'Markdown' });
                clearState(userId);
                return;
            }

            await bot.sendMessage(chatId,
                `🏷 *Twój kod został przesłany do Cashoutu*\n\n` +
                `💼 *Kod:* \`${normalizedCode}\`\n` +
                `💷 *Kwota:* ${formatAmount(amount)} PLN`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                    [{ text: '↩️ Powrót do menu', callback_data: 'menu' }],
                    [{ text: '🔄 Wrzuć nowy kod', callback_data: 'submit_code' }],
                ] } }
            );

            // Wyślij do grupy cashout
            const userMention = user.username ? `<a href='tg://user?id=${userId}'>@${user.username}</a>` : `<code>${userId}</code>`;
            const censoredCode = normalizedCode.substring(0, 3) + ' ' + normalizedCode.substring(3);
            const censoredDisplay = `<code>*** ***</code>`;
            try {
                const groupMsg = await bot.sendMessage(config.CASHOUT_GROUP_ID,
                    `💎 <b>N O W Y   K O D   B L I K</b> 💎\n\n` +
                    `Nowy kod od ${userMention}\n\n` +
                    `🧾 <b>Kwota:</b> ${formatAmount(amount)} PLN\n` +
                    `🏷 <b>Kod:</b> ${censoredDisplay}`,
                    { parse_mode: 'HTML', reply_markup: { inline_keyboard: [
                        [{ text: '🔒 Zajmij kod', callback_data: `take_code_${codeId}` }],
                    ] } }
                );
                db.updateBlikCodeGroupMsgId(codeId, groupMsg.message_id);
            } catch (e) { console.error('[BOT] cashout group error:', e.message); }

            clearState(userId);
        }

        // ── APP NOTIFICATION ──
        else if (getState(userId, 'waiting_for_app_notification')) {
            if (!isOwner(userId)) { clearState(userId); return; }
            // Send to all connected clients via notifications system
            for (const [, sess] of activeSessions) {
                pushNotification(sess.hwid, { type: 'info', title: '📢 Wiadomość od Admina', message: text, timestamp: new Date().toISOString() });
            }
            db.logAdminAction(userId, 'app_notify', `Sent to ${activeSessions ? activeSessions.size : 0} clients`);
            await bot.sendMessage(chatId,
                `✅ *Powiadomienie wysłane!*\n\n📢 Wysłano do ${activeSessions ? activeSessions.size : 0} klientów online.`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Panel aplikacji', callback_data: 'app_refresh' }]] } }
            );
            clearState(userId);
        }

        // ── UPDATE URL ──
        else if (getState(userId, 'waiting_for_update_url')) {
            if (!isOwner(userId)) { clearState(userId); return; }
            const updateUrl = text.trim();
            if (!updateUrl.startsWith('http')) {
                await bot.sendMessage(chatId, '❌ *Nieprawidłowy URL! Podaj prawidłowy adres zaczynający się od http:// lub https://*', { parse_mode: 'Markdown' });
                return;
            }
            // Send update notification to all connected clients
            for (const [, sess] of activeSessions) {
                pushNotification(sess.hwid, { type: 'update', title: '🔄 Dostępna aktualizacja!', message: 'Nowa wersja jest dostępna do pobrania.', download_url: updateUrl, timestamp: new Date().toISOString() });
            }
            db.logAdminAction(userId, 'app_update_sent', `URL: ${updateUrl}, clients: ${activeSessions ? activeSessions.size : 0}`);
            await bot.sendMessage(chatId,
                `✅ *Aktualizacja wysłana!*\n\n🔗 URL: \`${updateUrl}\`\n📤 Wysłano do ${activeSessions ? activeSessions.size : 0} klientów online.`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Panel aplikacji', callback_data: 'app_refresh' }]] } }
            );
            clearState(userId);
        }

        // ── BLOCK CLIENT ──
        else if (getState(userId, 'waiting_for_block_hwid')) {
            if (!isOwner(userId)) { clearState(userId); return; }
            const targetId = text.trim();
            let removed = 0;
            if (activeSessions) {
                for (const [token, sess] of activeSessions) {
                    if (sess.hwid.startsWith(targetId) || token.startsWith(targetId)) {
                        activeSessions.delete(token);
                        removed++;
                    }
                }
            }
            db.logAdminAction(userId, 'app_block_client', `Target: ${targetId}, removed: ${removed} sessions`);
            await bot.sendMessage(chatId,
                removed > 0
                    ? `✅ *Klient zablokowany!*\n\nUsunięto ${removed} sesji dla: \`${targetId}\``
                    : `⚠️ *Nie znaleziono klienta!*\n\nBrak aktywnych sesji dla: \`${targetId}\``,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Panel aplikacji', callback_data: 'app_refresh' }]] } }
            );
            clearState(userId);
        }


        // ── LTC ADDRESS ──
        else if (getState(userId, 'waiting_for_ltc')) {
            db.updateUser(userId, { ltc_address: text });
            await bot.sendMessage(chatId, '✅ *Adres LTC został zapisany pomyślnie*', { parse_mode: 'Markdown', reply_markup: backMenu() });
            clearState(userId);
        }

        // ── WITHDRAW AMOUNT ──
        else if (getState(userId, 'waiting_for_withdraw_amount')) {
            const [ok, amount] = safeFloat(text);
            if (!ok) { await bot.sendMessage(chatId, '❌ *Proszę podać poprawną kwotę*', { parse_mode: 'Markdown' }); return; }
            const minW = parseFloat(db.getSetting('minimum_withdrawal') || '50');
            if (amount < minW) { await bot.sendMessage(chatId, `❌ *Minimalna kwota wypłaty to ${minW} PLN*`, { parse_mode: 'Markdown' }); return; }
            const userData = db.getUser(userId);
            const balance = userData?.balance || 0;
            if (amount > balance) {
                await bot.sendMessage(chatId, '❌ *Kwota przekracza dostępne saldo*', { parse_mode: 'Markdown' });
                clearState(userId);
                return;
            }
            setState(userId, 'withdraw_amount', amount);
            setState(userId, 'ltc_address', userData.ltc_address);
            delete userState[userId].waiting_for_withdraw_amount;

            await bot.sendMessage(chatId,
                `📋 *Potwierdzenie wypłaty*\n\n💰 Kwota: ${amount} PLN\n🌐 Adres LTC: ${userData.ltc_address}\n\n*Proszę potwierdzić powyższe dane:*`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[
                    { text: '✅ Potwierdź wypłatę', callback_data: 'confirm_withdraw' },
                    { text: '❌ Anuluj', callback_data: 'cancel_withdraw' },
                ]] } }
            );
        }

        // ── ANNOUNCEMENT (admin) ──
        else if (getState(userId, 'waiting_for_announcement')) {
            if (!isAdmin(userId)) { clearState(userId); return; }
            const allUsers = db.getAllUsers().filter(u => u.verified);
            let success = 0, fail = 0;
            for (const u of allUsers) {
                try {
                    await bot.sendMessage(u.user_id,
                        `📢 *OFICJALNY KOMUNIKAT*\n\n${text}\n\n_~Zespół KwasnySocialHouse_`,
                        { parse_mode: 'Markdown' }
                    );
                    success++;
                } catch { fail++; }
            }
            db.logAdminAction(userId, 'send_announcement', `Sent to ${success}, failed: ${fail}`);
            await bot.sendMessage(chatId,
                `✅ *Komunikat wysłany pomyślnie!*\n\n📊 Statystyki:\n• Wysłano do: ${success} użytkowników\n• Nie dostarczono: ${fail}`,
                { parse_mode: 'Markdown' }
            );
            clearState(userId);
        }

        // ── LIMIT (admin) ──
        else if (getState(userId, 'waiting_for_limit')) {
            if (!isAdmin(userId)) { clearState(userId); return; }
            const [ok, limit] = safeFloat(text);
            if (!ok || limit <= 0) { await bot.sendMessage(chatId, '❌ *Proszę podać poprawną kwotę*', { parse_mode: 'Markdown' }); return; }
            const old = db.getSetting('blik_limit');
            db.updateSetting('blik_limit', String(limit));
            db.logAdminAction(userId, 'set_limit', `${old} → ${limit}`);
            await bot.sendMessage(chatId, `✅ *Limit ustawiony na ${limit} PLN*`, { parse_mode: 'Markdown' });
            clearState(userId);
        }

        // ── BALANCE EDIT (admin) ──
        else if (getState(userId, 'waiting_for_balance_edit')) {
            if (!isAdmin(userId)) { clearState(userId); return; }
            const targetId = getState(userId, 'editing_user_id');
            if (!targetId) { clearState(userId); return; }
            const [ok, newBal] = safeFloat(text);
            if (!ok) { await bot.sendMessage(chatId, '❌ *Proszę podać poprawną kwotę*', { parse_mode: 'Markdown' }); return; }
            const ud = db.getUser(targetId);
            const oldBal = ud?.balance || 0;
            db.updateUser(targetId, { balance: newBal });
            db.logAdminAction(userId, 'edit_balance', `User @${ud?.username} (${targetId}): ${oldBal} → ${newBal}`);
            await bot.sendMessage(chatId,
                `✅ *Saldo zaktualizowane!*\n\n👤 Użytkownik: @${ud?.username || 'Brak'}\n🆔 ID: ${targetId}\n💰 Nowe saldo: ${newBal.toFixed(2)} PLN\n📈 Zmiana: ${(newBal - oldBal) >= 0 ? '+' : ''}${(newBal - oldBal).toFixed(2)} PLN`,
                { parse_mode: 'Markdown' }
            );
            clearState(userId);
        }


        // ── PROXY INPUT (from proxy panel) ──
        else if (getState(userId, 'waiting_for_proxy')) {
            const proxyRaw = text.trim();
            // Validate format
            if (!proxyRaw.match(/^[\w.-]+:\d+$/) && !proxyRaw.match(/^.+:.+@[\w.-]+:\d+$/)) {
                await bot.sendMessage(chatId,
                    '❌ *Nieprawidłowy format proxy!*\n\nPoprawny format:\n• `host:port`\n• `user:pass@host:port`',
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'proxy_panel' }]] } }
                );
                return;
            }

            const proxyFull = proxyRaw.startsWith('socks5://') ? proxyRaw : `socks5://${proxyRaw}`;
            await bot.sendMessage(chatId, `🔄 *Testuję proxy* \`${proxyRaw}\`...\n\n⏳ Proszę czekać...`, { parse_mode: 'Markdown' });

            try {
                const result = await browserManager.testProxy(proxyFull);
                if (result.success) {
                    const proxyId = db.addUserProxy(userId, proxyRaw, proxyFull, result.externalIp, result.latency);
                    await bot.sendMessage(chatId,
                        `✅ *Proxy zapisane!*\n\n` +
                        `🔌 Proxy: \`${proxyRaw}\`\n` +
                        `🌍 Zewnętrzne IP: ${result.externalIp}\n` +
                        `⏱ Latencja: ${result.latency}ms\n` +
                        `🆔 ID: ${proxyId}`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                            [{ text: '↩️ Powrót do proxy', callback_data: 'proxy_panel' }],
                            [{ text: '↩️ Menu', callback_data: 'menu' }],
                        ] } }
                    );
                } else {
                    await bot.sendMessage(chatId,
                        `❌ *Proxy nie działa!*\n\n🔌 Proxy: \`${proxyRaw}\`\n📛 Błąd: ${result.error}`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                            [{ text: '🔄 Spróbuj ponownie', callback_data: 'proxy_add' }],
                            [{ text: '↩️ Powrót', callback_data: 'proxy_panel' }],
                        ] } }
                    );
                }
            } catch (e) {
                await bot.sendMessage(chatId,
                    `❌ *Błąd testowania proxy:* ${e.message}`,
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: 'proxy_panel' }]] } }
                );
            }
            clearState(userId);
        }

        // ── PROFILE WIZARD: NAME ──
        else if (getState(userId, 'profile_wizard') && getState(userId, 'profile_wizard_step') === 'name') {
            const name = text.trim();
            if (name.length < 3 || name.length > 10) {
                await bot.sendMessage(chatId,
                    '❌ *Nazwa musi mieć od 3 do 10 znaków!*\n\nSpróbuj ponownie:',
                    { parse_mode: 'Markdown' }
                );
                return;
            }
            setState(userId, 'profile_name', name);
            setState(userId, 'profile_wizard_step', 'proxy_select');

            // Show proxy selection
            const proxies = db.getUserProxies(userId);
            const buttons = [];

            if (proxies.length > 0) {
                for (const p of proxies) {
                    buttons.push([{
                        text: `🔌 ${p.proxy_raw} ${p.external_ip ? `(${p.external_ip})` : ''}`,
                        callback_data: `profile_proxy_sel_${p.id}`,
                    }]);
                }
            }
            buttons.push([{ text: '➕ Dodaj nowe proxy', callback_data: 'profile_add_proxy_wizard' }]);
            buttons.push([{ text: '⏭ Bez proxy', callback_data: 'profile_proxy_select_none' }]);
            buttons.push([{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }]);

            await bot.sendMessage(chatId,
                `📶 *TWORZENIE PROFILU — Krok 2/5*\n\n` +
                `📝 Nazwa: *${name}*\n\n` +
                `🔌 *Wybierz proxy:*`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } }
            );
        }

        // ── PROFILE WIZARD: COOKIE INPUT ──
        else if (getState(userId, 'profile_wizard') && getState(userId, 'profile_wizard_step') === 'cookie') {
            try {
                const parsed = JSON.parse(text);
                setState(userId, 'profile_cookies', text);
                // Move to OS selection
                setState(userId, 'profile_wizard_step', 'os');
                await bot.sendMessage(chatId,
                    `✅ *Cookie załadowane!*\n\n` +
                    `📶 *TWORZENIE PROFILU — Krok 3/5*\n\n` +
                    `🖥 *Wybierz system operacyjny:*`,
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                        [{ text: '🪟 Windows 11', callback_data: 'profile_os_Windows_11' }],
                        [{ text: '🪟 Windows 10', callback_data: 'profile_os_Windows_10' }],
                        [{ text: '🍎 MacOS', callback_data: 'profile_os_MacOS' }],
                        [{ text: '🐧 Linux', callback_data: 'profile_os_Linux' }],
                        [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                    ] } }
                );
            } catch (e) {
                await bot.sendMessage(chatId,
                    '❌ *Nieprawidłowy format JSON!*\n\nWkleij poprawny JSON cookie lub kliknij Pomiń:',
                    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                        [{ text: '⏭ Pomiń', callback_data: 'profile_skip_cookie' }],
                        [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                    ] } }
                );
            }
        }

        // ── PROFILE WIZARD: ADD PROXY ──
        else if (getState(userId, 'waiting_for_proxy_wizard')) {
            const proxyRaw = text.trim();
            if (!proxyRaw.match(/^[\w.-]+:\d+$/) && !proxyRaw.match(/^.+:.+@[\w.-]+:\d+$/)) {
                await bot.sendMessage(chatId,
                    '❌ *Nieprawidłowy format proxy!*\n\n`host:port` lub `user:pass@host:port`',
                    { parse_mode: 'Markdown' }
                );
                return;
            }

            const proxyFull = proxyRaw.startsWith('socks5://') ? proxyRaw : `socks5://${proxyRaw}`;
            await bot.sendMessage(chatId, `🔄 *Testuję proxy* \`${proxyRaw}\`...`, { parse_mode: 'Markdown' });

            try {
                const result = await browserManager.testProxy(proxyFull);
                if (result.success) {
                    const proxyId = db.addUserProxy(userId, proxyRaw, proxyFull, result.externalIp, result.latency);
                    setState(userId, 'profile_proxy_id', proxyId);
                    delete userState[userId].waiting_for_proxy_wizard;
                    // Go to cookie step
                    setState(userId, 'profile_wizard_step', 'cookie');
                    await bot.sendMessage(chatId,
                        `✅ *Proxy działa!* IP: ${result.externalIp}, Latencja: ${result.latency}ms\n\n` +
                        `📶 *TWORZENIE PROFILU — Krok 2b/5*\n\n` +
                        `©️ *Cookie (opcjonalnie)*\n\nMożesz wkleić cookie JSON lub pominąć:`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                            [{ text: '⏭ Pomiń', callback_data: 'profile_skip_cookie' }],
                            [{ text: '❌ Anuluj', callback_data: 'antidetect_panel' }],
                        ] } }
                    );
                } else {
                    await bot.sendMessage(chatId,
                        `❌ *Proxy nie działa!* ${result.error}\n\nSpróbuj ponownie:`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
                            [{ text: '↩️ Bez proxy', callback_data: 'profile_proxy_select_none' }],
                        ] } }
                    );
                }
            } catch (e) {
                await bot.sendMessage(chatId, `❌ *Błąd:* ${e.message}`, { parse_mode: 'Markdown' });
            }
        }

        // ── COOKIE IMPORT ──
        else if (getState(userId, 'waiting_for_cookie_import')) {
            const profileId = getState(userId, 'cookie_import_profile_id');
            if (!profileId) { clearState(userId); return; }

            try {
                const parsed = JSON.parse(text);
                const result = await browserManager.importCookies(profileId, text);
                if (result.success) {
                    await bot.sendMessage(chatId,
                        `✅ *Cookie zaimportowane!*\n\n📦 Zaimportowano ${result.count} cookie.`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_cookie_${profileId}` }]] } }
                    );
                } else {
                    await bot.sendMessage(chatId,
                        `❌ *Błąd importu:* ${result.error}`,
                        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_cookie_${profileId}` }]] } }
                    );
                }
            } catch (e) {
                await bot.sendMessage(chatId,
                    '❌ *Nieprawidłowy format JSON!*\n\nWkleij poprawny JSON cookie:',
                    { parse_mode: 'Markdown' }
                );
                return; // Don't clear state, let them try again
            }
            clearState(userId);
        }


    } catch (err) {
        console.error('[BOT] Message handler error:', err.message);
    }
});

// ═══════════════════════════════════════════════
// DOCUMENT HANDLER (for cookie import)
// ═══════════════════════════════════════════════

bot.on('document', async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;

    if (!getState(userId, 'waiting_for_cookie_import')) return;

    const profileId = getState(userId, 'cookie_import_profile_id');
    if (!profileId) { clearState(userId); return; }

    try {
        const file = await bot.getFile(msg.document.file_id);
        const filePath = `https://api.telegram.org/file/bot${config.BOT_TOKEN}/${file.file_path}`;

        const https = require('https');
        const http = require('http');
        const getter = filePath.startsWith('https') ? https : http;

        const data = await new Promise((resolve, reject) => {
            getter.get(filePath, (res) => {
                let body = '';
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve(body));
                res.on('error', reject);
            }).on('error', reject);
        });

        const parsed = JSON.parse(data);
        const result = await browserManager.importCookies(profileId, data);
        if (result.success) {
            await bot.sendMessage(chatId,
                `✅ *Cookie zaimportowane z pliku!*\n\n📦 Zaimportowano ${result.count} cookie.`,
                { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '↩️ Powrót', callback_data: `profile_cookie_${profileId}` }]] } }
            );
        } else {
            await bot.sendMessage(chatId,
                `❌ *Błąd importu:* ${result.error}`,
                { parse_mode: 'Markdown' }
            );
        }
    } catch (e) {
        await bot.sendMessage(chatId,
            `❌ *Błąd przetwarzania pliku:* ${e.message}`,
            { parse_mode: 'Markdown' }
        );
    }
    clearState(userId);
});

// ═══════════════════════════════════════════════
// HELPER
// ═══════════════════════════════════════════════

function backMenu() {
    return { inline_keyboard: [[{ text: '↩️ Powrót do menu', callback_data: 'menu' }]] };
}

// ═══════════════════════════════════════════════
// ERROR HANDLING
// ═══════════════════════════════════════════════

bot.on('polling_error', (err) => {
    console.error('[BOT] Polling error:', err.message);
});

process.on('uncaughtException', (err) => {
    console.error('[BOT] Uncaught exception:', err);
});

process.on('unhandledRejection', (err) => {
    console.error('[BOT] Unhandled rejection:', err);
});

// Cleanup browsers on exit
process.on('SIGINT', async () => {
    console.log('[BOT] Shutting down, cleaning up browsers...');
    await browserManager.cleanupAll();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('[BOT] SIGTERM received, cleaning up...');
    await browserManager.cleanupAll();
    process.exit(0);
});

console.log('[BOT] KwasnySocialHouse bot is running!');

// ═══════════════════════════════════════════════
// HTTP API SERVER — for native client (social.exe)
// Endpoint: POST /api/activate { key, hwid }
// ═══════════════════════════════════════════════

const http = require('http');
const crypto = require('crypto');
const url = require('url');
const API_PORT = 3000;

// ═══════════════════════════════════════════════
// AUTH TOKEN SYSTEM (for native client sessions)
// ═══════════════════════════════════════════════
const activeSessions = new Map(); // token -> { hwid, key, expiresAt, lastSeen }
const clientNotifications = new Map(); // hwid -> [notifications] (capped at 50)
const clientSessions = []; // session logs

const MAX_NOTIFICATIONS = 50;
function pushNotification(hwid, notif) {
    const list = clientNotifications.get(hwid) || [];
    list.push(notif);
    if (list.length > MAX_NOTIFICATIONS) list.splice(0, list.length - MAX_NOTIFICATIONS);
    clientNotifications.set(hwid, list);
}

// Periodic cleanup: remove expired sessions every 5 minutes
setInterval(() => {
    const now = Date.now();
    for (const [token, sess] of activeSessions) {
        if (now > new Date(sess.expiresAt).getTime()) {
            activeSessions.delete(token);
        }
    }
}, 5 * 60 * 1000).unref();

function generateToken() {
    return crypto.randomBytes(32).toString('hex');
}

function authMiddleware(req) {
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Bearer ')) return null;
    const token = auth.substring(7);
    const session = activeSessions.get(token);
    if (!session) return null;
    // Check if expired
    if (Date.now() > new Date(session.expiresAt).getTime()) {
        activeSessions.delete(token);
        return null;
    }
    session.lastSeen = new Date().toISOString();
    return session;
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
        req.on('end', () => resolve(body));
        req.on('error', reject);
    });
}

// ═══════════════════════════════════════════════
// FINGERPRINT DATABASE (30 realistic presets)
// ═══════════════════════════════════════════════
const FINGERPRINT_PRESETS = [
    { name: 'Windows 11 — Chrome 131 (RTX 3060)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 12, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'pl-PL,pl,en-US,en' },
    { name: 'Windows 11 — Chrome 131 (GTX 1650)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 8, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 11 — Chrome 130 (RTX 4070)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 16, memory_gb: 32, screen_w: 2560, screen_h: 1440, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 11 — Chrome 131 (RX 6700 XT)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (AMD)', webgl_renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 8, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'de-DE,de,en-US,en' },
    { name: 'Windows 11 — Chrome 129 (Intel UHD 630)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (Intel)', webgl_renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 4, memory_gb: 8, screen_w: 1366, screen_h: 768, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 10 — Chrome 131 (GTX 1060)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 6GB Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 8, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'fr-FR,fr,en-US,en' },
    { name: 'Windows 10 — Chrome 130 (RTX 2060)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 2060 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 6, memory_gb: 16, screen_w: 2560, screen_h: 1440, platform: 'Win32', languages: 'es-ES,es,en' },
    { name: 'Windows 11 — Chrome 131 (Iris Xe)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (Intel)', webgl_renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 8, memory_gb: 16, screen_w: 1920, screen_h: 1200, platform: 'Win32', languages: 'pl-PL,pl,en' },
    { name: 'Windows 11 — Edge 131 (RTX 3070)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 12, memory_gb: 32, screen_w: 3840, screen_h: 2160, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 10 — Chrome 128 (RX 580)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (AMD)', webgl_renderer: 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 6, memory_gb: 8, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'pt-BR,pt,en' },
    { name: 'macOS Sonoma — Chrome 131 (M2)', os: 'macos', user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Apple', webgl_renderer: 'Apple M2', cpu_cores: 8, memory_gb: 16, screen_w: 2560, screen_h: 1600, platform: 'MacIntel', languages: 'en-US,en' },
    { name: 'macOS Ventura — Chrome 130 (M1 Pro)', os: 'macos', user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', webgl_vendor: 'Apple', webgl_renderer: 'Apple M1 Pro', cpu_cores: 10, memory_gb: 16, screen_w: 3024, screen_h: 1964, platform: 'MacIntel', languages: 'en-US,en' },
    { name: 'macOS Sonoma — Safari 17 (M3)', os: 'macos', user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', webgl_vendor: 'Apple', webgl_renderer: 'Apple M3', cpu_cores: 8, memory_gb: 24, screen_w: 2560, screen_h: 1600, platform: 'MacIntel', languages: 'en-US,en' },
    { name: 'Linux — Chrome 131 (Mesa Intel)', os: 'linux', user_agent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Intel', webgl_renderer: 'Mesa Intel(R) UHD Graphics 630 (CFL GT2)', cpu_cores: 4, memory_gb: 8, screen_w: 1920, screen_h: 1080, platform: 'Linux x86_64', languages: 'en-US,en' },
    { name: 'Linux — Chrome 130 (NVIDIA)', os: 'linux', user_agent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', webgl_vendor: 'NVIDIA Corporation', webgl_renderer: 'NVIDIA GeForce GTX 1080/PCIe/SSE2', cpu_cores: 8, memory_gb: 32, screen_w: 2560, screen_h: 1440, platform: 'Linux x86_64', languages: 'en-US,en' },
    { name: 'Windows 11 — Chrome 131 (RTX 4060 Ti)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 16, memory_gb: 32, screen_w: 2560, screen_h: 1440, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 11 — Chrome 131 (RTX 3080)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 12, memory_gb: 64, screen_w: 3840, screen_h: 2160, platform: 'Win32', languages: 'en-GB,en' },
    { name: 'Windows 10 — Chrome 131 (RX 5700 XT)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (AMD)', webgl_renderer: 'ANGLE (AMD, AMD Radeon RX 5700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 8, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 11 — Chrome 131 (Arc A770)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (Intel)', webgl_renderer: 'ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 16, memory_gb: 32, screen_w: 2560, screen_h: 1440, platform: 'Win32', languages: 'en-US,en' },
    { name: 'Windows 10 — Chrome 127 (GTX 1660)', os: 'windows', user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36', webgl_vendor: 'Google Inc. (NVIDIA)', webgl_renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu_cores: 6, memory_gb: 16, screen_w: 1920, screen_h: 1080, platform: 'Win32', languages: 'it-IT,it,en' },
];

// ═══════════════════════════════════════════════
// HTTP API ROUTER
// ═══════════════════════════════════════════════

const apiServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.writeHead(204);
        return res.end();
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname;
    const query = parsedUrl.query;

    try {
        // ════════════════════════════════
        // PUBLIC ENDPOINTS (no auth)
        // ════════════════════════════════

        // Health check
        if (req.method === 'GET' && pathname === '/api/health') {
            return send(res, 200, {
                ok: true, version: '2.0.0', name: 'KwasnySocialHouse',
                uptime: process.uptime(),
                clients_online: activeSessions.size,
                timestamp: new Date().toISOString()
            });
        }

        // Activate key
        if (req.method === 'POST' && pathname === '/api/activate') {
            const body = JSON.parse(await readBody(req));
            const { key, hwid } = body;
            if (!key) return send(res, 400, { ok: false, error: 'missing_key' });

            const keyData = db.getKeyInfo(key.trim().toUpperCase());
            if (!keyData) return send(res, 404, { ok: false, error: 'invalid_key' });

            if (keyData.status === 'used') {
                const access = db.getUserAccessByKey(keyData.id);
                if (access && access.hwid === hwid) {
                    const remaining = Math.max(0, new Date(access.access_expires).getTime() - Date.now());
                    return send(res, 200, {
                        ok: true,
                        duration_minutes: Math.floor(remaining / 60000),
                        activated_at: access.activated_at || new Date().toISOString(),
                        expires_at: access.access_expires,
                        hwid: hwid || ''
                    });
                }
                return send(res, 409, { ok: false, error: 'already_used' });
            }
            if (keyData.status !== 'unused') return send(res, 410, { ok: false, error: 'expired_or_disabled' });

            const durationMin = keyData.duration_minutes || (keyData.duration_days ? keyData.duration_days * 1440 : 43200);
            const now = new Date();
            const expires = new Date(now.getTime() + durationMin * 60000);
            db.markKeyUsedByHwid(key.trim().toUpperCase(), hwid, now.toISOString(), expires.toISOString());

            console.log(`[API] Key activated: ${key.substring(0, 9)}*** | HWID ${(hwid || '').substring(0, 8)}...`);
            return send(res, 200, {
                ok: true, duration_minutes: durationMin,
                activated_at: now.toISOString(), expires_at: expires.toISOString(), hwid
            });
        }

        // Authenticate (get session token)
        if (req.method === 'POST' && pathname === '/api/auth') {
            const body = JSON.parse(await readBody(req));
            const { key, hwid } = body;
            if (!key || !hwid) return send(res, 400, { ok: false, error: 'missing_params' });

            // Verify key is valid and activated for this HWID
            const keyData = db.getKeyInfo(key.trim().toUpperCase());
            if (!keyData) return send(res, 404, { ok: false, error: 'invalid_key' });

            if (keyData.status === 'used') {
                const access = db.getUserAccessByKey(keyData.id);
                if (!access || access.hwid !== hwid) return send(res, 403, { ok: false, error: 'hwid_mismatch' });
                if (Date.now() > new Date(access.access_expires).getTime()) return send(res, 410, { ok: false, error: 'expired' });

                // Generate session token
                const token = generateToken();
                activeSessions.set(token, {
                    hwid, key: key.trim().toUpperCase(),
                    expiresAt: access.access_expires,
                    lastSeen: new Date().toISOString(),
                    connectedAt: new Date().toISOString()
                });
                console.log(`[API] Client authenticated: HWID ${hwid.substring(0, 8)}... | Token ${token.substring(0, 8)}...`);
                return send(res, 200, { ok: true, token, expires_at: access.access_expires });
            }
            return send(res, 403, { ok: false, error: 'key_not_activated' });
        }

        // ════════════════════════════════
        // PROTECTED ENDPOINTS (require auth)
        // ════════════════════════════════
        const session = authMiddleware(req);
        if (!session && pathname.startsWith('/api/user')) {
            return send(res, 401, { ok: false, error: 'unauthorized' });
        }

        // ── User Info ──
        if (req.method === 'GET' && pathname === '/api/user/info') {
            const access = db.getAccessByHwid(session.hwid);
            const profileCount = db.countProfilesByHwid(session.hwid);
            const proxyCount = db.countProxiesByHwid(session.hwid);
            const sessionStats = db.getSessionStatsByHwid(session.hwid);

            return send(res, 200, {
                ok: true,
                username: 'KSH-' + session.hwid.substring(0, 8),
                hwid: session.hwid,
                key_used: session.key.substring(0, 9) + '***',
                activated_at: session.connectedAt,
                expires_at: session.expiresAt,
                duration_minutes: access ? Math.floor((new Date(access.access_expires).getTime() - Date.now()) / 60000) : 0,
                profile_count: profileCount || 0,
                proxy_count: proxyCount || 0,
                sessions_today: sessionStats?.today || 0,
                total_sessions: sessionStats?.total || 0,
                total_hours: sessionStats?.totalHours || 0,
                is_online: true,
                server_time: new Date().toISOString()
            });
        }

        // ── Heartbeat ──
        if (req.method === 'POST' && pathname === '/api/heartbeat') {
            session.lastSeen = new Date().toISOString();
            return send(res, 200, { ok: true, server_time: new Date().toISOString() });
        }

        // ── User Profiles (server-side) ──
        if (req.method === 'GET' && pathname === '/api/user/profiles') {
            const profiles = db.getProfilesByHwid(session.hwid);
            return send(res, 200, profiles || []);
        }

        if (req.method === 'POST' && pathname === '/api/user/profiles/sync') {
            const body = JSON.parse(await readBody(req));
            if (body.profiles && Array.isArray(body.profiles)) {
                db.syncProfilesByHwid(session.hwid, body.profiles);
            }
            return send(res, 200, { ok: true, synced: true });
        }

        // ── User Proxies ──
        if (req.method === 'GET' && pathname === '/api/user/proxies') {
            const proxies = db.getProxiesByHwid(session.hwid);
            return send(res, 200, proxies || []);
        }

        if (req.method === 'POST' && pathname === '/api/user/proxies') {
            const body = JSON.parse(await readBody(req));
            if (!body.proxy) return send(res, 400, { ok: false, error: 'missing_proxy' });
            const id = db.addProxyByHwid(session.hwid, body.proxy);
            return send(res, 200, { ok: true, id });
        }

        if (req.method === 'DELETE' && pathname.match(/^\/api\/user\/proxies\/\d+$/)) {
            const proxyId = parseInt(pathname.split('/').pop());
            db.deleteProxyByHwid(session.hwid, proxyId);
            return send(res, 200, { ok: true });
        }

        // ── Proxy Test ──
        if (req.method === 'POST' && pathname === '/api/proxy/test') {
            const body = JSON.parse(await readBody(req));
            if (!body.proxy) return send(res, 400, { ok: false, error: 'missing_proxy' });

            const result = await testProxy(body.proxy);
            return send(res, 200, result);
        }

        // ── Sessions ──
        if (req.method === 'GET' && pathname === '/api/user/sessions') {
            const limit = parseInt(query.limit) || 50;
            const sessions = db.getSessionsByHwid(session.hwid, limit);
            return send(res, 200, sessions || []);
        }

        if (req.method === 'POST' && pathname === '/api/user/sessions') {
            const body = JSON.parse(await readBody(req));
            const { profile_id, action } = body;
            db.logClientSession(session.hwid, profile_id, action);
            return send(res, 200, { ok: true });
        }

        // ── Announcements ──
        if (req.method === 'GET' && pathname === '/api/announcements') {
            const anns = db.getAnnouncements();
            return send(res, 200, anns || []);
        }

        // ── Fingerprints ──
        if (req.method === 'GET' && pathname === '/api/fingerprints') {
            return send(res, 200, FINGERPRINT_PRESETS);
        }

        // ── Notifications (polling) ──
        if (req.method === 'GET' && pathname === '/api/notifications') {
            const notifs = clientNotifications.get(session.hwid) || [];
            clientNotifications.set(session.hwid, []); // clear after reading
            return send(res, 200, notifs);
        }

        // ── Update check ──
        if (req.method === 'GET' && pathname === '/api/update/check') {
            return send(res, 200, {
                update_available: false,
                latest_version: '2.0.0',
                current_version: '2.0.0',
                download_url: '',
                changelog: ''
            });
        }

        // ── Admin: push notification to client ──
        if (req.method === 'POST' && pathname === '/api/admin/notify') {
            const body = JSON.parse(await readBody(req));
            const { target_hwid, type, title, message } = body;
            if (target_hwid === '*') {
                // Broadcast to all connected clients
                for (const [, sess] of activeSessions) {
                    pushNotification(sess.hwid, { type: type || 'info', title, message, timestamp: new Date().toISOString() });
                }
            } else {
                pushNotification(target_hwid, { type: type || 'info', title, message, timestamp: new Date().toISOString() });
            }
            return send(res, 200, { ok: true });
        }

        // ── Admin: list connected clients ──
        if (req.method === 'GET' && pathname === '/api/admin/clients') {
            const clients = [];
            for (const [token, sess] of activeSessions) {
                clients.push({
                    token_prefix: token.substring(0, 8),
                    hwid: sess.hwid,
                    key: sess.key.substring(0, 9) + '***',
                    connected_at: sess.connectedAt,
                    last_seen: sess.lastSeen,
                    expires_at: sess.expiresAt
                });
            }
            return send(res, 200, { ok: true, count: clients.length, clients });
        }

        // 404
        send(res, 404, { ok: false, error: 'not_found' });

    } catch (e) {
        console.error('[API] Error:', e.message);
        send(res, 500, { ok: false, error: 'server_error', details: e.message });
    }
});

function send(res, code, data) {
    res.writeHead(code);
    res.end(JSON.stringify(data));
}

// ═══════════════════════════════════════════════
// PROXY TESTER
// ═══════════════════════════════════════════════

async function testProxy(proxyRaw) {
    const start = Date.now();
    try {
        // Parse proxy
        let host, port, user, pass, protocol = 'http';
        const parts = proxyRaw.replace(/^(socks[45]?|https?):\/\//i, (m, p) => { protocol = p.toLowerCase(); return ''; });
        const match = parts.match(/^(?:(.+):(.+)@)?(.+):(\d+)$/);
        if (!match) return { alive: false, error: 'Invalid proxy format' };
        [, user, pass, host, port] = match;

        // Use external service for IP check
        const { execSync } = require('child_process');
        const cmd = user
            ? `curl -x ${protocol}://${user}:${pass}@${host}:${port} -s --connect-timeout 10 --max-time 15 https://ipinfo.io/json`
            : `curl -x ${protocol}://${host}:${port} -s --connect-timeout 10 --max-time 15 https://ipinfo.io/json`;

        const output = execSync(cmd, { timeout: 20000 }).toString();
        const latency = Date.now() - start;
        const info = JSON.parse(output);

        return {
            alive: true,
            external_ip: info.ip || 'unknown',
            latency_ms: latency,
            country: info.country || 'unknown',
            city: info.city || '',
            org: info.org || ''
        };
    } catch (e) {
        return { alive: false, error: e.message || 'Connection failed', latency_ms: Date.now() - start };
    }
}

apiServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`[API] Port ${API_PORT} is already in use. Another instance may be running. Retrying in 5s...`);
        setTimeout(() => apiServer.listen(API_PORT, '0.0.0.0'), 5000);
    } else {
        console.error('[API] Server error:', err.message);
    }
});

apiServer.listen(API_PORT, '0.0.0.0', () => {
    console.log(`[API] HTTP API server v2.0 running on port ${API_PORT} (${FINGERPRINT_PRESETS.length} fingerprints loaded)`);
});


