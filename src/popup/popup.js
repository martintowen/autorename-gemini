(function () {
    'use strict';

    const { FORMAT_PRESETS, DEFAULT_SETTINGS } = globalThis.GeminiExt;
    const { formatTimestamp } = globalThis.GeminiExt.timestamp;
    const { getSettings, saveSettings, getChatsMap, getArchivedIds } = globalThis.GeminiExt.storage;

    const els = {
        statsLine: document.getElementById('stats-line'),
        statusMsg: document.getElementById('status-msg'),
        btnOpenDashboard: document.getElementById('btn-open-dashboard'),
        btnRenameCurrent: document.getElementById('btn-rename-current'),
        btnSyncNow: document.getElementById('btn-sync-now'),
        optEnabled: document.getElementById('opt-enabled'),
        optPreferCaptured: document.getElementById('opt-prefer-captured'),
        optHideArchived: document.getElementById('opt-hide-archived'),
        optFloating: document.getElementById('opt-floating'),
        optDebug: document.getElementById('opt-debug'),
        optFormat: document.getElementById('opt-format'),
        customWrap: document.getElementById('custom-wrap'),
        optCustom: document.getElementById('opt-custom'),
        previewText: document.getElementById('preview-text'),
        optDelay: document.getElementById('opt-delay'),
    };

    function setStatus(text) {
        els.statusMsg.textContent = text || '';
    }

    async function refreshStats() {
        const [chatsMap, archivedIds] = await Promise.all([getChatsMap(), getArchivedIds()]);
        const total = Object.keys(chatsMap).length;
        const archived = archivedIds.length;
        els.statsLine.textContent = `已索引 ${total} 条对话 · 已归档 ${archived} 条`;
    }

    async function getActiveGeminiTab() {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const active = tabs[0];
        if (active && active.url && active.url.startsWith('https://gemini.google.com/')) {
            return active;
        }
        const allGemini = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        return allGemini[0] || null;
    }

    function sendTabMessage(tabId, msg) {
        return new Promise((resolve) => {
            chrome.tabs.sendMessage(tabId, msg, (res) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message });
                    return;
                }
                resolve(res || { ok: true });
            });
        });
    }

    function updatePreview() {
        const key = els.optFormat.value;
        els.customWrap.style.display = key === 'custom' ? 'flex' : 'none';
        const tpl =
            key === 'custom'
                ? els.optCustom.value || DEFAULT_SETTINGS.customTemplate
                : (FORMAT_PRESETS[key] || FORMAT_PRESETS.bracket_hm).template;
        els.previewText.textContent = `${formatTimestamp(new Date(), tpl)}量子力学基础介绍`;
    }

    async function persistAllSettings() {
        const delay = Math.max(500, Math.min(15000, Number(els.optDelay.value) || 2500));
        await saveSettings({
            enabled: els.optEnabled.checked,
            preferCapturedTime: els.optPreferCaptured.checked,
            hideArchivedInSidebar: els.optHideArchived.checked,
            showFloatingButton: els.optFloating.checked,
            debug: els.optDebug.checked,
            formatKey: els.optFormat.value,
            customTemplate: els.optCustom.value || DEFAULT_SETTINGS.customTemplate,
            stabilizeDelayMs: delay,
        });
        setStatus('设置已保存');
    }

    async function init() {
        for (const [key, item] of Object.entries(FORMAT_PRESETS)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.optFormat.appendChild(opt);
        }

        const settings = await getSettings();
        els.optEnabled.checked = settings.enabled;
        els.optPreferCaptured.checked = settings.preferCapturedTime;
        els.optHideArchived.checked = settings.hideArchivedInSidebar;
        els.optFloating.checked = settings.showFloatingButton;
        els.optDebug.checked = settings.debug;
        els.optFormat.value = settings.formatKey;
        els.optCustom.value = settings.customTemplate || DEFAULT_SETTINGS.customTemplate;
        els.optDelay.value = String(settings.stabilizeDelayMs || 2500);
        updatePreview();
        await refreshStats();

        for (const input of [
            els.optEnabled,
            els.optPreferCaptured,
            els.optHideArchived,
            els.optFloating,
            els.optDebug,
            els.optFormat,
        ]) {
            input.addEventListener('change', () => {
                updatePreview();
                persistAllSettings();
            });
        }
        els.optCustom.addEventListener('input', () => {
            updatePreview();
            persistAllSettings();
        });
        els.optDelay.addEventListener('change', persistAllSettings);

        els.btnOpenDashboard.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (tab?.id) {
                await sendTabMessage(tab.id, { type: 'SYNC_NOW' });
            }
            chrome.runtime.sendMessage({ type: 'OPEN_DASHBOARD' }, () => {
                window.close();
            });
        });

        els.btnRenameCurrent.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在触发补加时间戳…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_RENAME_CURRENT' });
            if (res?.ok) {
                setStatus(res.skipped ? '当前标题已有时间戳' : `已重命名：${res.newTitle || '成功'}`);
            } else {
                setStatus('未能在当前标签页重命名，请切换到具体对话页面');
            }
        });

        els.btnSyncNow.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('未找到打开的 Gemini 标签页');
                return;
            }
            await sendTabMessage(tab.id, { type: 'SYNC_NOW' });
            await refreshStats();
            setStatus('已从 Gemini 页面同步最新对话列表');
        });
    }

    init();
})();
