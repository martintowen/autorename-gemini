(function () {
    'use strict';

    const { FORMAT_PRESETS, TAG_STYLES, POSITION_OPTIONS, TAG_SYNC_MODES, DEFAULT_SETTINGS } = globalThis.GeminiExt;
    const { buildFormattedTitle, hasTimestamp, extractTagsFromTitle, getTagList } = globalThis.GeminiExt.timestamp;
    const { getSettings, saveSettings, getChatsMap } = globalThis.GeminiExt.storage;

    const els = {
        statsLine: document.getElementById('stats-line'),
        statusMsg: document.getElementById('status-msg'),
        btnOpenDashboard: document.getElementById('btn-open-dashboard'),
        btnRenameCurrent: document.getElementById('btn-rename-current'),
        btnRemoveCurrent: document.getElementById('btn-remove-current'),
        btnBatchUntimestamped: document.getElementById('btn-batch-untimestamped'),
        btnBatchRemoveAll: document.getElementById('btn-batch-remove-all'),
        btnSyncNow: document.getElementById('btn-sync-now'),
        optEnabled: document.getElementById('opt-enabled'),
        optPreferCaptured: document.getElementById('opt-prefer-captured'),
        optFloating: document.getElementById('opt-floating'),
        optDebug: document.getElementById('opt-debug'),
        optFormat: document.getElementById('opt-format'),
        optPosition: document.getElementById('opt-position'),
        customWrap: document.getElementById('custom-wrap'),
        optCustom: document.getElementById('opt-custom'),
        optDefaultTag: document.getElementById('opt-default-tag'),
        optTagStyle: document.getElementById('opt-tag-style'),
        optTagSyncMode: document.getElementById('opt-tag-sync-mode'),
        newTagInput: document.getElementById('new-tag-input'),
        btnAddTag: document.getElementById('btn-add-tag'),
        tagChips: document.getElementById('tag-chips'),
        previewText: document.getElementById('preview-text'),
        optDelay: document.getElementById('opt-delay'),
    };

    let currentSettings = { ...DEFAULT_SETTINGS };

    function setStatus(text) {
        els.statusMsg.textContent = text || '';
    }

    async function refreshStats() {
        const chatsMap = await getChatsMap();
        const list = Object.values(chatsMap);
        const total = list.length;
        const tsCount = list.filter((c) => hasTimestamp(c.title, currentSettings) || Boolean(c.localTimestamp)).length;
        const bodyCount = list.filter((c) => Array.isArray(c.messages) && c.messages.length > 0).length;
        els.statsLine.textContent = `已索引 ${total} 条 · 已加时间戳 ${tsCount} 条 · 有正文 ${bodyCount} 条`;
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

    function renderTagOptionsAndChips() {
        const tags = getTagList(currentSettings);
        const prevVal = currentSettings.defaultTag || '';

        els.optDefaultTag.textContent = '';
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '不附加标签（仅时间戳）';
        els.optDefaultTag.appendChild(emptyOpt);

        for (const tag of tags) {
            const opt = document.createElement('option');
            opt.value = tag;
            opt.textContent = tag;
            els.optDefaultTag.appendChild(opt);
        }
        els.optDefaultTag.value = tags.includes(prevVal) ? prevVal : '';

        els.tagChips.textContent = '';
        for (const tag of tags) {
            const chip = document.createElement('span');
            chip.className = 'tag-chip';
            const label = document.createElement('span');
            label.textContent = tag;
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.title = `删除标签「${tag}」`;
            delBtn.textContent = '×';
            delBtn.addEventListener('click', async () => {
                const nextList = getTagList(currentSettings).filter((t) => t !== tag);
                const nextDefault = currentSettings.defaultTag === tag ? '' : currentSettings.defaultTag;
                currentSettings = await saveSettings({ tagList: nextList, defaultTag: nextDefault });
                renderTagOptionsAndChips();
                updatePreview();
                setStatus(`已删除标签「${tag}」`);
            });
            chip.append(label, delBtn);
            els.tagChips.appendChild(chip);
        }
    }

    function getDraftSettings() {
        const delay = Math.max(500, Math.min(15000, Number(els.optDelay.value) || 2500));
        return {
            ...currentSettings,
            enabled: els.optEnabled.checked,
            preferCapturedTime: els.optPreferCaptured.checked,
            showFloatingButton: els.optFloating.checked,
            debug: els.optDebug.checked,
            formatKey: els.optFormat.value,
            customTemplate: els.optCustom.value || DEFAULT_SETTINGS.customTemplate,
            position: els.optPosition.value || 'prefix',
            tagStyle: els.optTagStyle.value || 'bracket',
            tagSyncMode: els.optTagSyncMode.value || 'sync_title',
            defaultTag: els.optDefaultTag.value || '',
            stabilizeDelayMs: delay,
        };
    }

    function updatePreview() {
        const draft = getDraftSettings();
        els.customWrap.style.display = draft.formatKey === 'custom' ? 'flex' : 'none';
        const previewTitle = buildFormattedTitle({
            rawTitle: '量子力学基础介绍',
            timestampMs: Date.now(),
            settings: draft,
        });
        els.previewText.textContent =
            draft.tagSyncMode === 'local_only'
                ? `${previewTitle}（仅扩展内显示，不改 Gemini 标题）`
                : previewTitle;
    }

    async function persistAllSettings() {
        const draft = getDraftSettings();
        currentSettings = await saveSettings(draft);
        setStatus('设置已保存');
    }

    async function handleAddTag() {
        const val = (els.newTagInput.value || '').trim().replace(/\s+/g, '');
        if (!val) return;
        const list = getTagList(currentSettings);
        if (list.includes(val)) {
            setStatus(`标签「${val}」已存在`);
            els.newTagInput.value = '';
            return;
        }
        list.push(val);
        currentSettings = await saveSettings({ tagList: list });
        els.newTagInput.value = '';
        renderTagOptionsAndChips();
        updatePreview();
        setStatus(`已添加标签「${val}」`);
    }

    async function init() {
        for (const [key, item] of Object.entries(FORMAT_PRESETS)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.optFormat.appendChild(opt);
        }
        for (const [key, item] of Object.entries(POSITION_OPTIONS)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.optPosition.appendChild(opt);
        }
        for (const [key, item] of Object.entries(TAG_STYLES)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.optTagStyle.appendChild(opt);
        }
        for (const [key, item] of Object.entries(TAG_SYNC_MODES)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.optTagSyncMode.appendChild(opt);
        }

        currentSettings = await getSettings();
        els.optEnabled.checked = currentSettings.enabled;
        els.optPreferCaptured.checked = currentSettings.preferCapturedTime;
        els.optFloating.checked = currentSettings.showFloatingButton;
        els.optDebug.checked = currentSettings.debug;
        els.optFormat.value = currentSettings.formatKey;
        els.optPosition.value = currentSettings.position || 'prefix';
        els.optTagStyle.value = currentSettings.tagStyle || 'bracket';
        els.optTagSyncMode.value = currentSettings.tagSyncMode || 'sync_title';
        els.optCustom.value = currentSettings.customTemplate || DEFAULT_SETTINGS.customTemplate;
        els.optDelay.value = String(currentSettings.stabilizeDelayMs || 2500);

        renderTagOptionsAndChips();
        updatePreview();
        await refreshStats();

        for (const input of [
            els.optEnabled,
            els.optPreferCaptured,
            els.optFloating,
            els.optDebug,
            els.optFormat,
            els.optPosition,
            els.optTagStyle,
            els.optTagSyncMode,
            els.optDefaultTag,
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

        els.btnAddTag.addEventListener('click', handleAddTag);
        els.newTagInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleAddTag();
            }
        });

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
            setStatus('正在补加时间戳…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_RENAME_CURRENT' });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? '当前标题已有时间戳' : `已重命名：${res.newTitle || '成功'}`);
            } else {
                setStatus('未能在当前标签页重命名，请切换到具体对话页面');
            }
        });

        els.btnRemoveCurrent.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在移除时间戳与标签…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_REMOVE_CURRENT', alsoRemoveTags: true });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? '当前标题未检测到时间戳或标签' : `已移除：${res.newTitle || '成功'}`);
            } else {
                setStatus('未能移除，请切换到具体对话页面');
            }
        });

        els.btnBatchUntimestamped.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在批量补加侧边栏未加时间戳对话…');
            const res = await sendTabMessage(tab.id, {
                type: 'BATCH_OPERATION',
                action: 'add_timestamp',
                scope: 'untimestamped',
            });
            await refreshStats();
            if (res?.ok) {
                setStatus(`批量完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
            } else {
                setStatus('批量执行未能启动，请确认页面已加载完成');
            }
        });

        els.btnBatchRemoveAll.addEventListener('click', async () => {
            const chatsMap = await getChatsMap();
            const targets = Object.values(chatsMap).filter(
                (c) =>
                    hasTimestamp(c.title, currentSettings) ||
                    extractTagsFromTitle(c.title, currentSettings, c.appliedTags).length > 0 ||
                    Boolean(c.localTimestamp) ||
                    (Array.isArray(c.localTags) && c.localTags.length > 0)
            );
            if (!targets.length) {
                setStatus('当前没有带时间戳或标签的对话');
                return;
            }
            const needsGeminiRename = targets.some(
                (c) =>
                    hasTimestamp(c.title, currentSettings) ||
                    extractTagsFromTitle(c.title, currentSettings, c.appliedTags).length > 0
            );

            if (!needsGeminiRename) {
                const records = targets.map((c) => ({
                    id: c.id,
                    localTimestamp: null,
                    localTags: [],
                    appliedTags: null,
                    lastRename: null,
                }));
                await new Promise((r) => chrome.runtime.sendMessage({ type: 'UPSERT_CHATS', records }, r));
                await new Promise((r) =>
                    chrome.runtime.sendMessage({ type: 'UNMARK_PROCESSED', ids: targets.map((c) => c.id) }, r)
                );
                await refreshStats();
                setStatus(`已移除 ${targets.length} 条对话的扩展内时间戳与标签`);
                return;
            }

            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            const targetIds = targets.map((c) => c.id);
            setStatus(`正在批量移除 ${targetIds.length} 条对话的时间戳与标签…`);
            const res = await sendTabMessage(tab.id, {
                type: 'BATCH_OPERATION',
                action: 'remove_timestamp',
                chatIds: targetIds,
                alsoRemoveTags: true,
            });
            await refreshStats();
            if (res?.ok) {
                setStatus(`批量移除完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
            } else {
                setStatus('批量移除未能启动，请确认页面已加载完成');
            }
        });

        els.btnSyncNow.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('未找到打开的 Gemini 标签页');
                return;
            }
            setStatus('正在全量同步对话列表…');
            await sendTabMessage(tab.id, { type: 'SYNC_NOW', fullReconcile: true });
            await refreshStats();
            setStatus('已全量同步并清理已删除对话');
        });
    }

    init();
})();
