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
        btnRemoveCurrentTs: document.getElementById('btn-remove-current-ts'),
        btnAllAddTs: document.getElementById('btn-all-add-ts'),
        btnAllRemoveTs: document.getElementById('btn-all-remove-ts'),
        actionTagSelect: document.getElementById('action-tag-select'),
        btnTagCurrent: document.getElementById('btn-tag-current'),
        btnRemoveCurrentTag: document.getElementById('btn-remove-current-tag'),
        btnAllAddTag: document.getElementById('btn-all-add-tag'),
        btnAllRemoveTag: document.getElementById('btn-all-remove-tag'),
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
        const prevActionTag = els.actionTagSelect.value;

        els.optDefaultTag.textContent = '';
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '不附加标签（仅时间戳）';
        els.optDefaultTag.appendChild(emptyOpt);

        els.actionTagSelect.textContent = '';
        if (tags.length === 0) {
            const noTagOpt = document.createElement('option');
            noTagOpt.value = '';
            noTagOpt.textContent = '（请先在下方添加标签）';
            els.actionTagSelect.appendChild(noTagOpt);
        }

        for (const tag of tags) {
            const opt = document.createElement('option');
            opt.value = tag;
            opt.textContent = tag;
            els.optDefaultTag.appendChild(opt);

            const actOpt = document.createElement('option');
            actOpt.value = tag;
            actOpt.textContent = tag;
            els.actionTagSelect.appendChild(actOpt);
        }
        els.optDefaultTag.value = tags.includes(prevVal) ? prevVal : '';
        if (prevActionTag && tags.includes(prevActionTag)) {
            els.actionTagSelect.value = prevActionTag;
        } else if (prevVal && tags.includes(prevVal)) {
            els.actionTagSelect.value = prevVal;
        } else if (tags.length > 0) {
            els.actionTagSelect.value = tags[0];
        }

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
            useDefaultTag: true,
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
                await sendTabMessage(tab.id, { type: 'SYNC_NOW', rpcFullIfReady: true });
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
            setStatus('正在给当前对话添加时间戳…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_RENAME_CURRENT' });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? '当前标题已有时间戳' : `已添加时间戳：${res.newTitle || '成功'}`);
            } else {
                setStatus('未能在当前标签页操作，请切换到具体对话页面');
            }
        });

        els.btnRemoveCurrentTs.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在移除当前对话时间戳…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_REMOVE_CURRENT', alsoRemoveTags: false });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? '当前标题未检测到时间戳' : `已移除时间戳：${res.newTitle || '成功'}`);
            } else {
                setStatus('未能移除时间戳，请切换到具体对话页面');
            }
        });

        els.btnAllAddTs.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在全部添加时间戳（未加时间戳对话）…');
            const res = await sendTabMessage(tab.id, {
                type: 'BATCH_OPERATION',
                action: 'add_timestamp',
                scope: 'untimestamped',
            });
            await refreshStats();
            if (res?.ok) {
                setStatus(`全部添加时间戳完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
            } else {
                setStatus('操作未能启动，请确认页面已加载完成');
            }
        });

        els.btnAllRemoveTs.addEventListener('click', async () => {
            const chatsMap = await getChatsMap();
            const storedTargets = Object.values(chatsMap).filter(
                (c) => hasTimestamp(c.title, currentSettings) || Boolean(c.localTimestamp)
            );
            const needsGeminiRename = storedTargets.some((c) => hasTimestamp(c.title, currentSettings));

            const tab = await getActiveGeminiTab();
            if (tab?.id) {
                setStatus('正在全部移除时间戳（保留标签）…');
                const res = await sendTabMessage(tab.id, {
                    type: 'BATCH_OPERATION',
                    action: 'remove_timestamp',
                    scope: 'all_timestamped',
                    alsoRemoveTags: false,
                });
                await refreshStats();
                if (res?.ok) {
                    setStatus(`全部移除时间戳完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
                    return;
                }
            }

            if (!needsGeminiRename && storedTargets.length > 0) {
                const records = storedTargets.map((c) => ({
                    id: c.id,
                    localTimestamp: null,
                    lastRename: null,
                }));
                await new Promise((r) => chrome.runtime.sendMessage({ type: 'UPSERT_CHATS', records }, r));
                await new Promise((r) =>
                    chrome.runtime.sendMessage({ type: 'UNMARK_PROCESSED', ids: storedTargets.map((c) => c.id) }, r)
                );
                await refreshStats();
                setStatus(`已全部移除 ${storedTargets.length} 条对话的扩展内时间戳`);
                return;
            }

            setStatus(tab?.id ? '全部移除未能启动，请确认页面已加载完成' : '请先打开 https://gemini.google.com/ 页面');
        });

        els.btnTagCurrent.addEventListener('click', async () => {
            const tag = (els.actionTagSelect.value || '').trim();
            if (!tag) {
                setStatus('请先选择一个标签（或先添加自定义标签）');
                return;
            }
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus(`正在添加标签「${tag}」…`);
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_TAG_CURRENT', tag });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? `当前已包含标签「${tag}」` : `已添加标签「${tag}」`);
            } else {
                setStatus('未能添加标签，请切换到具体对话页面');
            }
        });

        els.btnRemoveCurrentTag.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus('正在移除当前对话标签…');
            const res = await sendTabMessage(tab.id, { type: 'TRIGGER_TAG_CURRENT', tag: '' });
            if (res?.ok) {
                await refreshStats();
                setStatus(res.skipped ? '当前对话没有可移除的标签' : '已移除当前对话标签');
            } else {
                setStatus('未能移除标签，请切换到具体对话页面');
            }
        });

        els.btnAllAddTag.addEventListener('click', async () => {
            const tag = (els.actionTagSelect.value || '').trim();
            if (!tag) {
                setStatus('请先选择一个标签（或先添加自定义标签）');
                return;
            }
            if (currentSettings.tagSyncMode === 'local_only') {
                const chatsMap = await getChatsMap();
                const allIds = Object.keys(chatsMap);
                if (allIds.length > 0) {
                    const records = allIds.map((id) => ({ id, localTags: [tag] }));
                    await new Promise((r) => chrome.runtime.sendMessage({ type: 'UPSERT_CHATS', records }, r));
                    await refreshStats();
                    setStatus(`已全部添加标签「${tag}」至 ${allIds.length} 条对话`);
                    return;
                }
            }
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('请先打开 https://gemini.google.com/ 页面');
                return;
            }
            setStatus(`正在全部添加标签「${tag}」…`);
            const res = await sendTabMessage(tab.id, {
                type: 'BATCH_OPERATION',
                action: 'set_tag',
                scope: 'all',
                tag,
            });
            await refreshStats();
            if (res?.ok) {
                setStatus(`全部添加标签完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
            } else {
                setStatus('操作未能启动，请确认页面已加载完成');
            }
        });

        els.btnAllRemoveTag.addEventListener('click', async () => {
            const chatsMap = await getChatsMap();
            const storedTagged = Object.values(chatsMap).filter(
                (c) =>
                    extractTagsFromTitle(c.title, currentSettings, c.appliedTags).length > 0 ||
                    (Array.isArray(c.localTags) && c.localTags.length > 0)
            );
            const needsGeminiRename = storedTagged.some(
                (c) => extractTagsFromTitle(c.title, currentSettings, c.appliedTags).length > 0
            );

            const tab = await getActiveGeminiTab();
            if (tab?.id) {
                setStatus('正在全部移除标签（保留时间戳）…');
                const res = await sendTabMessage(tab.id, {
                    type: 'BATCH_OPERATION',
                    action: 'set_tag',
                    scope: 'all_tagged',
                    tag: '',
                });
                await refreshStats();
                if (res?.ok) {
                    setStatus(`全部移除标签完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，失败 ${res.failed || 0}`);
                    return;
                }
            }

            if (!needsGeminiRename && storedTagged.length > 0) {
                const records = storedTagged.map((c) => ({
                    id: c.id,
                    localTags: [],
                    appliedTags: null,
                }));
                await new Promise((r) => chrome.runtime.sendMessage({ type: 'UPSERT_CHATS', records }, r));
                await refreshStats();
                setStatus(`已全部移除 ${storedTagged.length} 条对话的标签`);
                return;
            }

            setStatus(tab?.id ? '全部移除标签未能启动，请确认页面已加载完成' : '请先打开 https://gemini.google.com/ 页面');
        });

        els.btnSyncNow.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (!tab?.id) {
                setStatus('未找到打开的 Gemini 标签页');
                return;
            }
            setStatus('正在全量同步对话列表…');
            const res = await sendTabMessage(tab.id, { type: 'SYNC_NOW', fullReconcile: true });
            await refreshStats();
            const countText = typeof res?.count === 'number' ? `（共 ${res.count} 条` : '（';
            const modeText = res?.usedRpc ? 'RPC 接口全量）' : '侧边栏扫描）';
            setStatus(`已全量同步${countText}，${modeText}`);
        });
    }

    init();
})();
