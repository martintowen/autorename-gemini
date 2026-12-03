importScripts('../shared/constants.js', '../shared/timestamp.js', '../shared/storage.js');

(function () {
    'use strict';

    const { storage } = globalThis.GeminiExt;

    // 串行化写入队列，防止多标签页同时上报时互相覆盖 chrome.storage
    let writeQueue = Promise.resolve();
    function enqueueWrite(fn) {
        writeQueue = writeQueue.then(fn).catch((err) => {
            console.warn('[GeminiExt SW] write error:', err);
        });
        return writeQueue;
    }

    async function openOrFocusDashboard() {
        const dashboardUrl = chrome.runtime.getURL('src/dashboard/index.html');
        const tabs = await chrome.tabs.query({ url: dashboardUrl });
        if (tabs && tabs.length > 0 && tabs[0].id) {
            await chrome.tabs.update(tabs[0].id, { active: true });
            if (tabs[0].windowId) {
                await chrome.windows.update(tabs[0].windowId, { focused: true });
            }
            return tabs[0];
        }
        return chrome.tabs.create({ url: dashboardUrl });
    }

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || typeof msg !== 'object') return false;

        if (msg.type === 'UPSERT_CHATS') {
            enqueueWrite(() =>
                storage.upsertChats(msg.records || [], {
                    topOrderedIds: Array.isArray(msg.topOrderedIds) ? msg.topOrderedIds : null,
                })
            )
                .then(() => sendResponse({ ok: true }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        if (msg.type === 'RECONCILE_CHATS') {
            enqueueWrite(() =>
                storage.reconcileChats(msg.records || [], msg.liveIds || [], {
                    pruneMissing: Boolean(msg.pruneMissing),
                    topOrderedIds: Array.isArray(msg.topOrderedIds) ? msg.topOrderedIds : null,
                })
            )
                .then((res) => sendResponse({ ok: true, removedCount: res?.removedCount || 0 }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        if (msg.type === 'DELETE_CHATS') {
            enqueueWrite(() => storage.deleteChats(msg.ids))
                .then(() => sendResponse({ ok: true }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        if (msg.type === 'MARK_PROCESSED') {
            enqueueWrite(() => storage.markChatsProcessed(msg.ids))
                .then(() => sendResponse({ ok: true }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        if (msg.type === 'UNMARK_PROCESSED') {
            enqueueWrite(() => storage.unmarkChatProcessed(msg.ids))
                .then(() => sendResponse({ ok: true }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        if (msg.type === 'OPEN_DASHBOARD') {
            openOrFocusDashboard()
                .then((tab) => sendResponse({ ok: true, tabId: tab?.id }))
                .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
            return true;
        }

        return false;
    });
})();
