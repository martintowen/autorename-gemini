(function () {
    'use strict';

    const { STORAGE_KEYS, FORMAT_PRESETS, TAG_STYLES, POSITION_OPTIONS, TAG_SYNC_MODES, DEFAULT_SETTINGS } =
        globalThis.GeminiExt;
    const {
        escapeRegExp,
        formatShortDate,
        formatDisplayDate,
        parseTitleMeta,
        buildFormattedTitle,
        getTagList,
    } = globalThis.GeminiExt.timestamp;
    const { getChatsMap, getSettings, saveSettings } = globalThis.GeminiExt.storage;
    const { serializeChat, buildExportFilename, getFormatMeta } = globalThis.GeminiExt.exporter;
    const { createZipBytes } = globalThis.GeminiExt.zip;

    const state = {
        allChats: [],
        settings: { ...DEFAULT_SETTINGS },
        searchQuery: '',
        filter: 'all', // 'all' | 'timestamped' | 'untimestamped' | 'untagged' | 'tag:<name>'
        sortKey: 'updatedAt',
        sortDir: 'desc',
        selectedIds: new Set(),
        viewingChatId: null,
        activeBatchJobId: null,
    };

    const els = {
        btnTheme: document.getElementById('btn-theme'),
        searchInput: document.getElementById('search-input'),
        exportFormat: document.getElementById('export-format'),
        optChat: document.getElementById('opt-chat'),
        optThinking: document.getElementById('opt-thinking'),
        optMetadata: document.getElementById('opt-metadata'),
        btnExportAll: document.getElementById('btn-export-all'),
        showingCount: document.getElementById('showing-count'),
        filterTabs: document.getElementById('filter-tabs'),
        btnManageTags: document.getElementById('btn-manage-tags'),
        btnHydrateMissing: document.getElementById('btn-hydrate-missing'),
        btnSyncTabs: document.getElementById('btn-sync-tabs'),
        bulkBar: document.getElementById('bulk-bar'),
        selectedLabel: document.getElementById('selected-label'),
        bulkTagSelect: document.getElementById('bulk-tag-select'),
        btnBulkAddTs: document.getElementById('btn-bulk-add-ts'),
        btnBulkRemoveTs: document.getElementById('btn-bulk-remove-ts'),
        btnBulkSetTag: document.getElementById('btn-bulk-set-tag'),
        btnBulkClearTags: document.getElementById('btn-bulk-clear-tags'),
        btnBulkHydrate: document.getElementById('btn-bulk-hydrate'),
        btnBulkDelete: document.getElementById('btn-bulk-delete'),
        batchBanner: document.getElementById('batch-banner'),
        batchBannerText: document.getElementById('batch-banner-text'),
        btnStopBatch: document.getElementById('btn-stop-batch'),
        selectAllCheckbox: document.getElementById('select-all-checkbox'),
        chatTbody: document.getElementById('chat-tbody'),
        emptyState: document.getElementById('empty-state'),
        modalBackdrop: document.getElementById('view-modal-backdrop'),
        modalTitle: document.getElementById('modal-chat-title'),
        modalMeta: document.getElementById('modal-chat-meta'),
        modalOpenLink: document.getElementById('modal-open-link'),
        modalExportBtn: document.getElementById('modal-export-btn'),
        modalCloseBtn: document.getElementById('modal-close-btn'),
        modalMessages: document.getElementById('modal-messages'),
        tagModalBackdrop: document.getElementById('tag-modal-backdrop'),
        tagModalClose: document.getElementById('tag-modal-close'),
        cfgFormat: document.getElementById('cfg-format'),
        cfgPosition: document.getElementById('cfg-position'),
        cfgTagStyle: document.getElementById('cfg-tag-style'),
        cfgDefaultTag: document.getElementById('cfg-default-tag'),
        cfgTagSyncMode: document.getElementById('cfg-tag-sync-mode'),
        cfgCustomWrap: document.getElementById('cfg-custom-wrap'),
        cfgCustomTemplate: document.getElementById('cfg-custom-template'),
        cfgPreview: document.getElementById('cfg-preview'),
        cfgNewTag: document.getElementById('cfg-new-tag'),
        cfgAddTagBtn: document.getElementById('cfg-add-tag-btn'),
        cfgTagList: document.getElementById('cfg-tag-list'),
        toastBar: document.getElementById('toast-bar'),
    };

    function showToast(text) {
        els.toastBar.textContent = text;
        els.toastBar.classList.add('show');
        clearTimeout(showToast._timer);
        showToast._timer = setTimeout(() => els.toastBar.classList.remove('show'), 2800);
    }

    function sendRuntimeMessage(msg) {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: true }));
        });
    }

    async function getActiveGeminiTab() {
        const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        if (!tabs.length) return null;
        return tabs.find((t) => t.active) || tabs[0];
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

    function triggerDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function getExportOptions() {
        return {
            format: els.exportFormat.value,
            includeChat: els.optChat.checked,
            includeThinking: els.optThinking.checked,
            includeMetadata: els.optMetadata.checked,
        };
    }

    async function exportSingleChat(chat) {
        await syncFromOpenGeminiTabs({ silent: true });
        const latest = state.allChats.find((c) => c.id === chat.id) || chat;
        const opts = getExportOptions();
        const content = serializeChat(latest, opts);
        const filename = buildExportFilename(latest, opts.format);
        const { mime } = getFormatMeta(opts.format);
        triggerDownload(new Blob([content], { type: mime }), filename);
        if (opts.includeChat && (!latest.messages || latest.messages.length === 0)) {
            showToast(`已导出（该对话正文尚未同步，可点击「补全缺失正文」）：${filename}`);
        } else {
            showToast(`已导出：${filename}`);
        }
    }

    async function exportMultipleChats(chats) {
        if (!chats.length) {
            showToast('当前没有可导出的对话');
            return;
        }
        await syncFromOpenGeminiTabs({ silent: true });
        const byId = new Map(state.allChats.map((c) => [c.id, c]));
        const latestChats = chats.map((c) => byId.get(c.id) || c);

        if (latestChats.length === 1) {
            exportSingleChat(latestChats[0]);
            return;
        }
        const opts = getExportOptions();
        const files = latestChats.map((chat) => ({
            name: buildExportFilename(chat, opts.format),
            content: serializeChat(chat, opts),
            date: new Date(chat.updatedAt || chat.createdAt || Date.now()),
        }));
        const zipBytes = createZipBytes(files);
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(
            new Blob([zipBytes], { type: 'application/zip' }),
            `gemini-chats-${stamp}-${latestChats.length}.zip`
        );
        const missingCount = latestChats.filter((c) => !c.messages || c.messages.length === 0).length;
        if (opts.includeChat && missingCount > 0) {
            showToast(`已导出 ${latestChats.length} 条（其中 ${missingCount} 条暂无正文，可点「补全缺失正文」）`);
        } else {
            showToast(`已打包导出 ${latestChats.length} 条对话`);
        }
    }

    // =========================================================================
    // 搜索与关键词高亮预览
    // =========================================================================

    function getSearchTerms(query) {
        return String(query || '')
            .trim()
            .split(/\s+/)
            .map((t) => t.trim())
            .filter(Boolean);
    }

    function appendHighlightedText(container, text, terms) {
        const str = String(text || '');
        if (!terms.length || !str) {
            container.appendChild(document.createTextNode(str));
            return;
        }
        const pattern = terms.map(escapeRegExp).join('|');
        const re = new RegExp(`(${pattern})`, 'gi');
        let lastIndex = 0;
        let match;
        while ((match = re.exec(str)) !== null) {
            if (match.index > lastIndex) {
                container.appendChild(document.createTextNode(str.slice(lastIndex, match.index)));
            }
            const mark = document.createElement('mark');
            mark.className = 'search-hit';
            mark.textContent = match[0];
            container.appendChild(mark);
            lastIndex = re.lastIndex;
            if (match[0].length === 0) break;
        }
        if (lastIndex < str.length) {
            container.appendChild(document.createTextNode(str.slice(lastIndex)));
        }
    }

    function countKeywordHits(text, terms) {
        if (!text || !terms.length) return 0;
        const re = new RegExp(terms.map(escapeRegExp).join('|'), 'gi');
        const matches = String(text).match(re);
        return matches ? matches.length : 0;
    }

    function buildSnippetAroundMatch(text, terms, radius = 38) {
        const clean = String(text || '').replace(/\s+/g, ' ').trim();
        if (!clean) return '';
        const re = new RegExp(terms.map(escapeRegExp).join('|'), 'i');
        const m = re.exec(clean);
        if (!m) return clean.slice(0, radius * 2);
        const start = Math.max(0, m.index - radius);
        const end = Math.min(clean.length, m.index + m[0].length + radius);
        const prefix = start > 0 ? '…' : '';
        const suffix = end < clean.length ? '…' : '';
        return `${prefix}${clean.slice(start, end)}${suffix}`;
    }

    function analyzeSearchMatch(chat, terms) {
        if (!terms.length) return { matched: true, totalHits: 0, snippets: [] };

        const haystackParts = [
            chat.title || '',
            chat.id || '',
            ...(chat.tags || []),
            ...(Array.isArray(chat.messages)
                ? chat.messages.flatMap((m) => [m.content || '', m.thinking || ''])
                : []),
        ];
        const fullLower = haystackParts.join('\n').toLowerCase();
        const allTermsPresent = terms.every((t) => fullLower.includes(t.toLowerCase()));
        if (!allTermsPresent) {
            return { matched: false, totalHits: 0, snippets: [] };
        }

        let totalHits = countKeywordHits(chat.title, terms);
        const snippets = [];
        const messages = Array.isArray(chat.messages) ? chat.messages : [];

        for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            const contentHits = countKeywordHits(m.content, terms);
            const thinkingHits = countKeywordHits(m.thinking, terms);
            totalHits += contentHits + thinkingHits;

            if (contentHits > 0 && snippets.length < 3) {
                snippets.push({
                    roleLabel: m.role === 'user' ? 'User' : 'Gemini',
                    text: buildSnippetAroundMatch(m.content, terms),
                    msgIndex: i,
                });
            }
            if (thinkingHits > 0 && snippets.length < 3) {
                snippets.push({
                    roleLabel: 'Thinking',
                    text: buildSnippetAroundMatch(m.thinking, terms),
                    msgIndex: i,
                });
            }
        }

        return { matched: true, totalHits, snippets };
    }

    // =========================================================================
    // 过滤、标签分类与排序
    // =========================================================================

    function getFilteredSortedChats() {
        const terms = getSearchTerms(state.searchQuery);
        const results = [];

        for (const chat of state.allChats) {
            if (state.filter === 'timestamped' && !chat.hasTimestamp) continue;
            if (state.filter === 'untimestamped' && chat.hasTimestamp) continue;
            if (state.filter === 'untagged' && chat.tags.length > 0) continue;
            if (state.filter.startsWith('tag:')) {
                const targetTag = state.filter.slice(4);
                if (!chat.tags.includes(targetTag)) continue;
            }

            const searchInfo = analyzeSearchMatch(chat, terms);
            if (!searchInfo.matched) continue;
            results.push({ chat, searchInfo });
        }

        const dir = state.sortDir === 'asc' ? 1 : -1;
        results.sort((a, b) => {
            if (state.sortKey === 'title') {
                return a.chat.title.localeCompare(b.chat.title, 'zh-CN') * dir;
            }
            const av = a.chat[state.sortKey] || a.chat.firstSeenAt || 0;
            const bv = b.chat[state.sortKey] || b.chat.firstSeenAt || 0;
            return (av - bv) * dir;
        });

        return results;
    }

    function renderFilterTabs() {
        const tagList = getTagList(state.settings);
        const total = state.allChats.length;
        const tsCount = state.allChats.filter((c) => c.hasTimestamp).length;
        const untsCount = total - tsCount;
        const untaggedCount = state.allChats.filter((c) => c.tags.length === 0).length;

        const tabs = [
            { id: 'all', label: '全部', count: total, isTag: false },
            { id: 'timestamped', label: '已加时间戳', count: tsCount, isTag: false },
            { id: 'untimestamped', label: '未加时间戳', count: untsCount, isTag: false },
            { id: 'untagged', label: '无标签', count: untaggedCount, isTag: false },
            ...tagList.map((tag) => ({
                id: `tag:${tag}`,
                label: `🏷️ ${tag}`,
                count: state.allChats.filter((c) => c.tags.includes(tag)).length,
                isTag: true,
            })),
        ];

        if (!tabs.some((t) => t.id === state.filter)) {
            state.filter = 'all';
        }

        els.filterTabs.textContent = '';
        for (const tab of tabs) {
            const btn = document.createElement('button');
            btn.className = `tab-btn${tab.isTag ? ' tag-tab' : ''}${state.filter === tab.id ? ' active' : ''}`;
            btn.dataset.filter = tab.id;

            const labelSpan = document.createElement('span');
            labelSpan.textContent = tab.label;

            const countSpan = document.createElement('span');
            countSpan.className = 'tab-count';
            countSpan.textContent = String(tab.count);

            btn.append(labelSpan, countSpan);
            els.filterTabs.appendChild(btn);
        }
    }

    function renderBulkTagSelect() {
        const tags = getTagList(state.settings);
        const prev = els.bulkTagSelect.value;
        els.bulkTagSelect.textContent = '';

        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = '（不附带标签）';
        els.bulkTagSelect.appendChild(noneOpt);

        for (const t of tags) {
            const opt = document.createElement('option');
            opt.value = t;
            opt.textContent = t;
            els.bulkTagSelect.appendChild(opt);
        }

        if (prev && tags.includes(prev)) {
            els.bulkTagSelect.value = prev;
        } else if (state.settings.defaultTag && tags.includes(state.settings.defaultTag)) {
            els.bulkTagSelect.value = state.settings.defaultTag;
        } else {
            els.bulkTagSelect.value = '';
        }
    }

    function updateCountsAndButtons(visibleItems) {
        const total = state.allChats.length;
        els.showingCount.textContent = `Showing ${visibleItems.length} of ${total}`;

        const visibleSelected = visibleItems.filter((item) => state.selectedIds.has(item.chat.id));
        if (visibleSelected.length > 0) {
            els.btnExportAll.textContent = `Export Selected (${visibleSelected.length})`;
        } else {
            els.btnExportAll.textContent = 'Export All';
        }

        if (state.selectedIds.size > 0) {
            els.bulkBar.style.display = 'flex';
            els.selectedLabel.textContent = `已选 ${state.selectedIds.size} 项`;
        } else {
            els.bulkBar.style.display = 'none';
        }

        els.selectAllCheckbox.checked =
            visibleItems.length > 0 && visibleItems.every((item) => state.selectedIds.has(item.chat.id));

        const missingBodyCount = state.allChats.filter((c) => !c.messages || c.messages.length === 0).length;
        els.btnHydrateMissing.textContent =
            missingBodyCount > 0 ? `📥 补全缺失正文 (${missingBodyCount})` : '📥 正文已完整';
    }

    function renderSortIndicators() {
        for (const th of document.querySelectorAll('th.sortable')) {
            const arrow = th.querySelector('.sort-arrow');
            if (!arrow) continue;
            if (th.dataset.sort === state.sortKey) {
                arrow.textContent = state.sortDir === 'asc' ? '↑' : '↓';
            } else {
                arrow.textContent = '';
            }
        }
    }

    // =========================================================================
    // 预览弹窗（支持关键词高亮与定位）
    // =========================================================================

    function openViewModal(chat, focusMsgIndex = -1) {
        state.viewingChatId = chat.id;
        const terms = getSearchTerms(state.searchQuery);

        els.modalTitle.textContent = chat.title;
        const tagPart = chat.tags.length > 0 ? ` · Tags: ${chat.tags.join(', ')}` : '';
        els.modalMeta.textContent = `ID: ${chat.id} · Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)} · Updated: ${formatDisplayDate(chat.updatedAt)}${tagPart}`;
        els.modalOpenLink.href = chat.url;
        els.modalMessages.textContent = '';

        const messages = Array.isArray(chat.messages) ? chat.messages : [];
        let scrollTarget = null;

        if (messages.length === 0) {
            const p = document.createElement('p');
            p.style.color = 'var(--muted)';
            p.textContent =
                '尚未同步到该对话的正文消息。可在列表上方点击「📥 补全缺失正文」，或点击右上角「在 Gemini 中打开」进入一次该对话。';
            els.modalMessages.appendChild(p);
        } else {
            messages.forEach((m, idx) => {
                const card = document.createElement('div');
                card.className = `msg-card ${m.role === 'user' ? 'user' : 'model'}`;
                if (idx === focusMsgIndex) {
                    scrollTarget = card;
                }

                const role = document.createElement('div');
                role.className = 'msg-role';
                role.textContent = m.role === 'user' ? 'User' : 'Gemini';
                card.appendChild(role);

                if (m.thinking) {
                    const details = document.createElement('details');
                    details.className = 'msg-thinking';
                    if (terms.length > 0 && countKeywordHits(m.thinking, terms) > 0) {
                        details.open = true;
                    }
                    const summary = document.createElement('summary');
                    summary.textContent = 'Thinking';
                    const pre = document.createElement('pre');
                    appendHighlightedText(pre, m.thinking, terms);
                    details.append(summary, pre);
                    card.appendChild(details);
                }

                const content = document.createElement('pre');
                content.className = 'msg-content';
                appendHighlightedText(content, m.content || '', terms);
                card.appendChild(content);

                els.modalMessages.appendChild(card);
            });
        }

        els.modalBackdrop.style.display = 'flex';
        if (scrollTarget) {
            requestAnimationFrame(() => scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center' }));
        } else if (terms.length > 0) {
            const firstHit = els.modalMessages.querySelector('mark.search-hit');
            if (firstHit) {
                requestAnimationFrame(() => firstHit.scrollIntoView({ behavior: 'smooth', block: 'center' }));
            }
        }
    }

    // =========================================================================
    // 表格渲染
    // =========================================================================

    function renderTable() {
        renderFilterTabs();
        renderBulkTagSelect();
        const visibleItems = getFilteredSortedChats();
        updateCountsAndButtons(visibleItems);
        renderSortIndicators();
        els.chatTbody.textContent = '';

        if (visibleItems.length === 0) {
            els.emptyState.style.display = 'block';
            return;
        }
        els.emptyState.style.display = 'none';

        const terms = getSearchTerms(state.searchQuery);
        const frag = document.createDocumentFragment();

        for (const { chat, searchInfo } of visibleItems) {
            const tr = document.createElement('tr');

            // TITLE + 标签徽章 + 搜索关键词预览
            const tdTitle = document.createElement('td');
            const titleWrap = document.createElement('div');
            titleWrap.className = 'title-cell';

            const link = document.createElement('a');
            link.className = 'title-link';
            link.href = chat.url;
            link.target = '_blank';
            link.rel = 'noreferrer';
            appendHighlightedText(link, chat.title, terms);
            titleWrap.appendChild(link);

            for (const tag of chat.tags) {
                const tagBadge = document.createElement('span');
                tagBadge.className = 'pill pill-tag';
                tagBadge.textContent = `#${tag}`;
                tagBadge.title = `点击筛选「${tag}」`;
                tagBadge.addEventListener('click', () => {
                    state.filter = `tag:${tag}`;
                    renderTable();
                });
                titleWrap.appendChild(tagBadge);
            }

            if (chat.messageCount > 0) {
                const msgBadge = document.createElement('span');
                msgBadge.className = 'pill pill-msgs';
                msgBadge.textContent = `${chat.messageCount} 条消息`;
                titleWrap.appendChild(msgBadge);
            } else {
                const emptyBadge = document.createElement('span');
                emptyBadge.className = 'pill pill-empty-body';
                emptyBadge.textContent = '正文待同步';
                titleWrap.appendChild(emptyBadge);
            }
            tdTitle.appendChild(titleWrap);

            // 对话名下的搜索关键词预览
            if (terms.length > 0) {
                const previewList = document.createElement('div');
                previewList.className = 'search-preview-list';

                const metaLine = document.createElement('div');
                metaLine.className = 'search-preview-meta';
                if (searchInfo.snippets.length > 0) {
                    metaLine.textContent = `正文命中（共 ${searchInfo.totalHits} 处）`;
                } else if (chat.messageCount === 0) {
                    metaLine.textContent = '命中标题/标签（正文尚未同步）';
                } else {
                    metaLine.textContent = '命中标题/标签';
                }
                previewList.appendChild(metaLine);

                for (const snip of searchInfo.snippets) {
                    const row = document.createElement('div');
                    row.className = 'search-snippet';
                    row.title = '点击查看命中上下文';
                    const roleBadge = document.createElement('span');
                    roleBadge.className = 'snippet-role';
                    roleBadge.textContent = snip.roleLabel;
                    row.appendChild(roleBadge);
                    appendHighlightedText(row, snip.text, terms);
                    row.addEventListener('click', () => openViewModal(chat, snip.msgIndex));
                    previewList.appendChild(row);
                }

                tdTitle.appendChild(previewList);
            }

            // CREATED
            const tdCreated = document.createElement('td');
            tdCreated.className = 'col-date';
            const createdTs = chat.createdAt || chat.firstSeenAt;
            tdCreated.textContent = formatShortDate(createdTs);
            tdCreated.title = `${formatDisplayDate(createdTs)} (${chat.timestampSource || 'observed'})`;

            // UPDATED
            const tdUpdated = document.createElement('td');
            tdUpdated.className = 'col-date';
            tdUpdated.textContent = formatShortDate(chat.updatedAt);
            tdUpdated.title = formatDisplayDate(chat.updatedAt);

            // ACTIONS
            const tdActions = document.createElement('td');
            tdActions.className = 'col-actions';
            const actionsWrap = document.createElement('div');
            actionsWrap.className = 'row-actions';

            const btnExport = document.createElement('button');
            btnExport.className = 'btn-row-export';
            btnExport.textContent = 'Export';
            btnExport.addEventListener('click', () => exportSingleChat(chat));

            const btnView = document.createElement('button');
            btnView.className = 'btn-row-link';
            btnView.textContent = 'View';
            btnView.addEventListener('click', () => openViewModal(chat));

            const btnTsToggle = document.createElement('button');
            btnTsToggle.className = 'btn-row-link';
            if (chat.hasTimestamp) {
                btnTsToggle.textContent = '↩️ 撤回';
                btnTsToggle.title = '撤回/移除该对话的时间戳';
                btnTsToggle.addEventListener('click', () =>
                    runBatchInGeminiTab({
                        action: 'remove_timestamp',
                        chatIds: [chat.id],
                    })
                );
            } else {
                btnTsToggle.textContent = '🕒 加时间';
                btnTsToggle.title = '给该对话补加时间戳';
                btnTsToggle.addEventListener('click', () =>
                    runBatchInGeminiTab({
                        action: 'add_timestamp',
                        chatIds: [chat.id],
                        tag: els.bulkTagSelect.value,
                    })
                );
            }

            actionsWrap.append(btnExport, btnView, btnTsToggle);
            tdActions.appendChild(actionsWrap);

            // CHECKBOX
            const tdCheck = document.createElement('td');
            tdCheck.className = 'col-check';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = state.selectedIds.has(chat.id);
            cb.addEventListener('change', () => {
                if (cb.checked) state.selectedIds.add(chat.id);
                else state.selectedIds.delete(chat.id);
                updateCountsAndButtons(visibleItems);
            });
            tdCheck.appendChild(cb);

            tr.append(tdTitle, tdCreated, tdUpdated, tdActions, tdCheck);
            frag.appendChild(tr);
        }

        els.chatTbody.appendChild(frag);
    }

    // =========================================================================
    // 数据加载与跨标签页批量调度
    // =========================================================================

    async function loadData() {
        const [chatsMap, settings] = await Promise.all([getChatsMap(), getSettings()]);
        state.settings = settings;
        state.allChats = Object.values(chatsMap).map((c) => {
            const meta = parseTitleMeta(c.title, settings);
            let tags = meta.tags;
            if (Array.isArray(c.localTags)) {
                tags =
                    settings.tagSyncMode === 'local_only'
                        ? c.localTags
                        : Array.from(new Set([...meta.tags, ...c.localTags]));
            }
            return {
                ...c,
                cleanTitle: meta.cleanTitle,
                hasTimestamp: meta.hasTimestamp,
                tags,
            };
        });
        renderTable();
    }

    async function syncFromOpenGeminiTabs({ silent = false } = {}) {
        const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        if (!tabs.length) {
            if (!silent) showToast('未检测到已打开的 Gemini 标签页');
            return;
        }
        await Promise.all(tabs.map((t) => sendTabMessage(t.id, { type: 'SYNC_NOW' })));
        await loadData();
        if (!silent) {
            showToast(`已从 ${tabs.length} 个 Gemini 标签页同步最新记录`);
        }
    }

    async function runBatchInGeminiTab(payload) {
        const tab = await getActiveGeminiTab();
        if (!tab?.id) {
            showToast('请先在浏览器中打开一个 https://gemini.google.com/ 标签页');
            return;
        }

        const jobId = `job_${Date.now()}`;
        state.activeBatchJobId = jobId;
        els.batchBanner.style.display = 'flex';
        els.batchBannerText.textContent = `正在处理 0 / ${payload.chatIds?.length || 0}…`;

        const res = await sendTabMessage(tab.id, {
            type: 'BATCH_OPERATION',
            jobId,
            ...payload,
        });

        els.batchBanner.style.display = 'none';
        state.activeBatchJobId = null;

        if (res?.ok) {
            if (payload.action !== 'hydrate') {
                state.selectedIds.clear();
            }
            await loadData();
            if (payload.action === 'hydrate') {
                showToast(`正文同步完成：成功 ${res.succeeded || 0}，未找到 ${res.failed || 0}`);
            } else {
                showToast(
                    `操作完成：成功 ${res.succeeded || 0}，跳过 ${res.skipped || 0}，未找到/失败 ${res.failed || 0}`
                );
            }
        } else {
            showToast('批量操作未能执行，请刷新 Gemini 标签页后重试');
        }
    }

    // =========================================================================
    // 标签与命名设置弹窗
    // =========================================================================

    function updateTagModalPreview() {
        const draft = {
            ...state.settings,
            formatKey: els.cfgFormat.value,
            position: els.cfgPosition.value,
            tagStyle: els.cfgTagStyle.value,
            tagSyncMode: els.cfgTagSyncMode.value || 'sync_title',
            defaultTag: els.cfgDefaultTag.value,
            customTemplate: els.cfgCustomTemplate.value || DEFAULT_SETTINGS.customTemplate,
        };
        els.cfgCustomWrap.style.display = draft.formatKey === 'custom' ? 'flex' : 'none';
        const previewTitle = buildFormattedTitle({
            rawTitle: '量子力学基础介绍',
            timestampMs: Date.now(),
            settings: draft,
            tag: draft.tagSyncMode === 'local_only' ? '' : undefined,
        });
        els.cfgPreview.textContent =
            draft.tagSyncMode === 'local_only' && draft.defaultTag
                ? `${previewTitle}（本地标签：${draft.defaultTag}）`
                : previewTitle;
    }

    function renderTagManagerModal() {
        const tags = getTagList(state.settings);

        els.cfgDefaultTag.textContent = '';
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = '不附加标签（仅时间戳）';
        els.cfgDefaultTag.appendChild(noneOpt);
        for (const t of tags) {
            const opt = document.createElement('option');
            opt.value = t;
            opt.textContent = t;
            els.cfgDefaultTag.appendChild(opt);
        }

        els.cfgFormat.value = state.settings.formatKey || 'bracket_hm';
        els.cfgPosition.value = state.settings.position || 'prefix';
        els.cfgTagStyle.value = state.settings.tagStyle || 'bracket';
        els.cfgTagSyncMode.value = state.settings.tagSyncMode || 'sync_title';
        els.cfgDefaultTag.value = tags.includes(state.settings.defaultTag) ? state.settings.defaultTag : '';
        els.cfgCustomTemplate.value = state.settings.customTemplate || DEFAULT_SETTINGS.customTemplate;

        els.cfgTagList.textContent = '';
        for (const tag of tags) {
            const chip = document.createElement('span');
            chip.className = 'cfg-tag-chip';
            const text = document.createElement('span');
            text.textContent = tag;
            const del = document.createElement('button');
            del.type = 'button';
            del.title = `删除标签「${tag}」`;
            del.textContent = '×';
            del.addEventListener('click', async () => {
                const nextList = getTagList(state.settings).filter((x) => x !== tag);
                const nextDefault = state.settings.defaultTag === tag ? '' : state.settings.defaultTag;
                state.settings = await saveSettings({ tagList: nextList, defaultTag: nextDefault });
                renderTagManagerModal();
                await loadData();
                showToast(`已删除标签「${tag}」`);
            });
            chip.append(text, del);
            els.cfgTagList.appendChild(chip);
        }

        updateTagModalPreview();
    }

    async function persistModalSettings() {
        state.settings = await saveSettings({
            formatKey: els.cfgFormat.value,
            position: els.cfgPosition.value,
            tagStyle: els.cfgTagStyle.value,
            tagSyncMode: els.cfgTagSyncMode.value || 'sync_title',
            defaultTag: els.cfgDefaultTag.value,
            customTemplate: els.cfgCustomTemplate.value || DEFAULT_SETTINGS.customTemplate,
        });
        updateTagModalPreview();
        await loadData();
    }

    async function addCustomTagFromModal() {
        const val = (els.cfgNewTag.value || '').trim().replace(/\s+/g, '');
        if (!val) return;
        const list = getTagList(state.settings);
        if (list.includes(val)) {
            showToast(`标签「${val}」已存在`);
            els.cfgNewTag.value = '';
            return;
        }
        list.push(val);
        state.settings = await saveSettings({ tagList: list });
        els.cfgNewTag.value = '';
        renderTagManagerModal();
        await loadData();
        showToast(`已添加标签「${val}」`);
    }

    // =========================================================================
    // 事件绑定
    // =========================================================================

    function bindEvents() {
        const savedTheme = localStorage.getItem('gemini_dashboard_theme');
        if (savedTheme === 'dark') {
            document.body.classList.add('dark');
            els.btnTheme.textContent = '🌙';
        }
        els.btnTheme.addEventListener('click', () => {
            const isDark = document.body.classList.toggle('dark');
            els.btnTheme.textContent = isDark ? '🌙' : '☀️';
            localStorage.setItem('gemini_dashboard_theme', isDark ? 'dark' : 'light');
        });

        for (const [key, item] of Object.entries(FORMAT_PRESETS)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.cfgFormat.appendChild(opt);
        }
        for (const [key, item] of Object.entries(POSITION_OPTIONS)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.cfgPosition.appendChild(opt);
        }
        for (const [key, item] of Object.entries(TAG_STYLES)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.cfgTagStyle.appendChild(opt);
        }
        for (const [key, item] of Object.entries(TAG_SYNC_MODES)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = item.label;
            els.cfgTagSyncMode.appendChild(opt);
        }

        els.searchInput.addEventListener('input', () => {
            state.searchQuery = els.searchInput.value.trim();
            renderTable();
        });

        els.filterTabs.addEventListener('click', (e) => {
            const btn = e.target.closest('.tab-btn');
            if (!btn) return;
            state.filter = btn.dataset.filter || 'all';
            renderTable();
        });

        for (const th of document.querySelectorAll('th.sortable')) {
            th.addEventListener('click', () => {
                const key = th.dataset.sort;
                if (state.sortKey === key) {
                    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
                } else {
                    state.sortKey = key;
                    state.sortDir = key === 'title' ? 'asc' : 'desc';
                }
                renderTable();
            });
        }

        els.selectAllCheckbox.addEventListener('change', () => {
            const visible = getFilteredSortedChats();
            if (els.selectAllCheckbox.checked) {
                visible.forEach((item) => state.selectedIds.add(item.chat.id));
            } else {
                visible.forEach((item) => state.selectedIds.delete(item.chat.id));
            }
            renderTable();
        });

        els.btnExportAll.addEventListener('click', () => {
            const visible = getFilteredSortedChats().map((item) => item.chat);
            const selectedVisible = visible.filter((c) => state.selectedIds.has(c.id));
            exportMultipleChats(selectedVisible.length > 0 ? selectedVisible : visible);
        });

        // 批量操作
        els.btnBulkAddTs.addEventListener('click', () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            runBatchInGeminiTab({
                action: 'add_timestamp',
                chatIds: ids,
                tag: els.bulkTagSelect.value,
                forceReapply: false,
            });
        });

        els.btnBulkRemoveTs.addEventListener('click', () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            runBatchInGeminiTab({
                action: 'remove_timestamp',
                chatIds: ids,
                alsoRemoveTags: false,
            });
        });

        els.btnBulkSetTag.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            const tag = els.bulkTagSelect.value;
            if (!tag) {
                showToast('请先在左侧「操作标签」下拉框选择一个标签');
                return;
            }
            if (state.settings.tagSyncMode === 'local_only') {
                await sendRuntimeMessage({
                    type: 'UPSERT_CHATS',
                    records: ids.map((id) => ({ id, localTags: [tag] })),
                });
                state.selectedIds.clear();
                await loadData();
                showToast(`已为 ${ids.length} 条对话本地设置标签「${tag}」`);
                return;
            }
            runBatchInGeminiTab({
                action: 'set_tag',
                chatIds: ids,
                tag,
            });
        });

        els.btnBulkClearTags.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            if (state.settings.tagSyncMode === 'local_only') {
                await sendRuntimeMessage({
                    type: 'UPSERT_CHATS',
                    records: ids.map((id) => ({ id, localTags: [] })),
                });
                state.selectedIds.clear();
                await loadData();
                showToast(`已清除 ${ids.length} 条对话的本地标签`);
                return;
            }
            runBatchInGeminiTab({
                action: 'set_tag',
                chatIds: ids,
                tag: '',
            });
        });

        els.btnBulkHydrate.addEventListener('click', () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            runBatchInGeminiTab({
                action: 'hydrate',
                chatIds: ids,
            });
        });

        els.btnBulkDelete.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            await sendRuntimeMessage({ type: 'DELETE_CHATS', ids });
            state.selectedIds.clear();
            await loadData();
            showToast(`已从本地索引移除 ${ids.length} 条记录`);
        });

        els.btnHydrateMissing.addEventListener('click', () => {
            const missingIds = state.allChats
                .filter((c) => !c.messages || c.messages.length === 0)
                .map((c) => c.id);
            if (!missingIds.length) {
                showToast('所有已索引对话都已有正文内容');
                return;
            }
            runBatchInGeminiTab({
                action: 'hydrate',
                chatIds: missingIds,
            });
        });

        els.btnSyncTabs.addEventListener('click', () => syncFromOpenGeminiTabs({ silent: false }));

        els.btnStopBatch.addEventListener('click', async () => {
            const tab = await getActiveGeminiTab();
            if (tab?.id) {
                await sendTabMessage(tab.id, { type: 'CANCEL_BATCH' });
            }
            showToast('正在停止批量任务…');
        });

        // View Modal
        const closeModal = () => {
            els.modalBackdrop.style.display = 'none';
            state.viewingChatId = null;
        };
        els.modalCloseBtn.addEventListener('click', closeModal);
        els.modalBackdrop.addEventListener('click', (e) => {
            if (e.target === els.modalBackdrop) closeModal();
        });
        els.modalExportBtn.addEventListener('click', () => {
            const chat = state.allChats.find((c) => c.id === state.viewingChatId);
            if (chat) exportSingleChat(chat);
        });

        // Tag & Naming Modal
        els.btnManageTags.addEventListener('click', () => {
            renderTagManagerModal();
            els.tagModalBackdrop.style.display = 'flex';
        });
        els.tagModalClose.addEventListener('click', () => {
            els.tagModalBackdrop.style.display = 'none';
        });
        els.tagModalBackdrop.addEventListener('click', (e) => {
            if (e.target === els.tagModalBackdrop) els.tagModalBackdrop.style.display = 'none';
        });
        for (const el of [els.cfgFormat, els.cfgPosition, els.cfgTagStyle, els.cfgTagSyncMode, els.cfgDefaultTag]) {
            el.addEventListener('change', persistModalSettings);
        }
        els.cfgCustomTemplate.addEventListener('input', persistModalSettings);
        els.cfgAddTagBtn.addEventListener('click', addCustomTagFromModal);
        els.cfgNewTag.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                addCustomTagFromModal();
            }
        });

        // 实时接收批量进度 & 存储变化 & 页面回焦自动同步
        chrome.runtime.onMessage.addListener((msg) => {
            if (msg?.type === 'BATCH_PROGRESS') {
                const actionLabel =
                    msg.action === 'hydrate'
                        ? '正在补全正文'
                        : msg.action === 'remove_timestamp'
                          ? '正在移除时间戳'
                          : msg.action === 'set_tag'
                            ? '正在设置标签'
                            : '正在批量加时间戳';
                els.batchBanner.style.display = msg.done ? 'none' : 'flex';
                els.batchBannerText.textContent = `${actionLabel}：${msg.current} / ${msg.total}（成功 ${msg.succeeded || 0}）`;
            }
        });

        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && (changes[STORAGE_KEYS.CHATS] || changes[STORAGE_KEYS.SETTINGS])) {
                loadData();
            }
        });

        window.addEventListener('focus', () => {
            syncFromOpenGeminiTabs({ silent: true });
        });
    }

    bindEvents();
    loadData().then(() => syncFromOpenGeminiTabs({ silent: true }));
})();
