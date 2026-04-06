// -*- coding: utf-8 -*-
// config.js — KwasnySocialHouse Bot (Node.js)
'use strict';

module.exports = {
    // ═══════════════════════════════════════════════
    // TELEGRAM BOT
    // ═══════════════════════════════════════════════
    BOT_TOKEN: '8439648497:AAGu9kdO0PboODMO9eHZ1ddh4seRL23-5VE',
    APPLICATION_GROUP_ID: -1003091941499,   // Podania od nowych ludzi
    CASHOUT_GROUP_ID: -1002918240127,       // Grupa dla cashouterów (BLIK)
    WITHDRAWAL_GROUP_ID: -1003280557684,    // Grupa dla wypłat
    ADMIN_USER_IDS: [8105956770, 7980368713],
    OWNER_ID: 8105956770,

    // ═══════════════════════════════════════════════
    // DATABASE
    // ═══════════════════════════════════════════════
    DATABASE_NAME: 'kwasnysocialhouse.db',

    // ═══════════════════════════════════════════════
    // BLIK STATUSES
    // ═══════════════════════════════════════════════
    BLIK_STATUSES: {
        pending:      '⏳ Oczekuje na realizację',
        taken:        '🔒 Zajęty przez cashoutera',
        processing:   '🔄 W trakcie przetwarzania',
        completed:    '✅ Zakończony sukcesem',
        rejected:     '🚫 Odrzucono',
        expired:      '⌛ Kod wygasł',
        invalid:      '❌ Kod nieprawidłowy',
        no_funds:     '💲 Brak środków/Limit',
        not_accepted: '📵 Nie zaakceptowano',
    },

    WITHDRAWAL_STATUSES: {
        pending:    '⏳ Oczekuje na realizację',
        processing: '🔄 W trakcie realizacji',
        completed:  '✅ Wypłacono pomyślnie',
        rejected:   '❌ Wypłata odrzucona',
    },

    // ═══════════════════════════════════════════════
    // KWASNE CYTATY
    // ═══════════════════════════════════════════════
    KWASNE_CYTATY: [
        '💎 _Dzień Dobry! Jak mija dzionek? :DD_',
        '🔥 _Cześć! Miło cie widzieć_',
    ],

    // ═══════════════════════════════════════════════
    // BANNER
    // ═══════════════════════════════════════════════
    BANNER_PATH: __dirname + '/banner.jpg',
};
