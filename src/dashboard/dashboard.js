(function () {
    'use strict';

    const { STORAGE_KEYS, FORMAT_PRESETS, TAG_STYLES, POSITION_OPTIONS, TAG_SYNC_MODES, DEFAULT_SETTINGS } =
        globalThis.GeminiExt;
    const {
        escapeRegExp,
        formatShortDate,
        formatDisplayDate,
        formatTimestamp,
        getActiveTemplate,
        hasTimestamp,
        extractTagsFromTitle,
        parseTitleMeta,
        buildFormattedTitle,
        buildDisplayTitleFromRecord,
        getTagList,
    } = globalThis.GeminiExt.timestamp;
    const { getChatsMap, getSettings, saveSettings } = globalThis.GeminiExt.storage;
    const {
        serializeChat,
        buildExportFilename,
        getFormatMeta,
        renderMarkdownToHtml,
        markdownToPlainText,
        buildTitleBackupPayload,
        parseTitleBackupJson,
        buildTitleRestorePlan,
    } = globalThis.GeminiExt.exporter;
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
        modalViewMode: 'auto', // 'auto' | 'source' | 'rendered'
        pendingBackup: null, // { filename, backup }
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
        syncModeDot: document.getElementById('sync-mode-dot'),
        subbarSyncMode: document.getElementById('subbar-sync-mode'),
        btnQuickBatchAdd: document.getElementById('btn-quick-batch-add'),
        btnQuickBatchRemove: document.getElementById('btn-quick-batch-remove'),
        subbarTagSelect: document.getElementById('subbar-tag-select'),
        btnQuickTagAdd: document.getElementById('btn-quick-tag-add'),
        btnQuickTagRemove: document.getElementById('btn-quick-tag-remove'),
        btnManageTags: document.getElementById('btn-manage-tags'),
        btnHydrateMissing: document.getElementById('btn-hydrate-missing'),
        btnSyncTabs: document.getElementById('btn-sync-tabs'),
        btnBackupTitles: document.getElementById('btn-backup-titles'),
        btnRestoreTitles: document.getElementById('btn-restore-titles'),
        restoreFileInput: document.getElementById('restore-file-input'),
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
        modalViewToggle: document.getElementById('modal-view-toggle'),
        btnModalSource: document.getElementById('btn-modal-source'),
        btnModalRendered: document.getElementById('btn-modal-rendered'),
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
        restoreModalBackdrop: document.getElementById('restore-modal-backdrop'),
        restoreModalMeta: document.getElementById('restore-modal-meta'),
        restoreModalClose: document.getElementById('restore-modal-close'),
        restoreModeSelect: document.getElementById('restore-mode-select'),
        restoreStatsGrid: document.getElementById('restore-stats-grid'),
        restoreDiffCaption: document.getElementById('restore-diff-caption'),
        restoreDiffList: document.getElementById('restore-diff-list'),
        btnCancelRestore: document.getElementById('btn-cancel-restore'),
        btnConfirmRestore: document.getElementById('btn-confirm-restore'),
        toastBar: document.getElementById('toast-bar'),
    };

    function showToast(text, durationMs = 2800) {
        els.toastBar.textContent = text;
        els.toastBar.classList.add('show');
        clearTimeout(showToast._timer);
        showToast._timer = setTimeout(() => els.toastBar.classList.remove('show'), durationMs);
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
        const raw = els.exportFormat.value === 'text' ? markdownToPlainText(text) : String(text || '');
        const clean = raw.replace(/\s+/g, ' ').trim();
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
            chat.displayTitle || chat.title || '',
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

        let totalHits = countKeywordHits(chat.displayTitle || chat.title, terms);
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
                return (a.chat.displayTitle || a.chat.title).localeCompare(b.chat.displayTitle || b.chat.title, 'zh-CN') * dir;
            }
            if (state.sortKey === 'createdAt') {
                const av = a.chat.createdAt || a.chat.firstSeenAt || 0;
                const bv = b.chat.createdAt || b.chat.firstSeenAt || 0;
                if (av !== bv) {
                    if (av === 0) return 1;
                    if (bv === 0) return -1;
                    return (av - bv) * dir;
                }
                const ao = typeof a.chat.sidebarOrder === 'number' ? a.chat.sidebarOrder : Number.MAX_SAFE_INTEGER;
                const bo = typeof b.chat.sidebarOrder === 'number' ? b.chat.sidebarOrder : Number.MAX_SAFE_INTEGER;
                if (ao !== bo) return (ao - bo) * (state.sortDir === 'desc' ? 1 : -1);
                return ((a.chat.lastSeenAt || 0) - (b.chat.lastSeenAt || 0)) * dir;
            }

            // sortKey === 'updatedAt'：与 Gemini 官方侧边栏最后修改排序保持一致
            const aFresh =
                a.chat.activityUpdatedAt && a.chat.activityUpdatedAt > (a.chat.sidebarSyncedAt || 0)
                    ? a.chat.activityUpdatedAt
                    : 0;
            const bFresh =
                b.chat.activityUpdatedAt && b.chat.activityUpdatedAt > (b.chat.sidebarSyncedAt || 0)
                    ? b.chat.activityUpdatedAt
                    : 0;
            if (aFresh !== bFresh) {
                return (aFresh - bFresh) * dir;
            }

            const aHasOrder = typeof a.chat.sidebarOrder === 'number';
            const bHasOrder = typeof b.chat.sidebarOrder === 'number';
            if (aHasOrder && bHasOrder) {
                if (a.chat.sidebarOrder !== b.chat.sidebarOrder) {
                    return (a.chat.sidebarOrder - b.chat.sidebarOrder) * (state.sortDir === 'desc' ? 1 : -1);
                }
            }

            const av = a.chat.updatedAt || a.chat.createdAt || 0;
            const bv = b.chat.updatedAt || b.chat.createdAt || 0;
            if (av !== bv) {
                if (av === 0) return 1;
                if (bv === 0) return -1;
                return (av - bv) * dir;
            }
            if (aHasOrder !== bHasOrder) {
                return aHasOrder ? -1 : 1;
            }
            return ((a.chat.lastSeenAt || 0) - (b.chat.lastSeenAt || 0)) * dir;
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

    function renderTagPickers() {
        const tags = getTagList(state.settings);
        const preferred =
            (els.subbarTagSelect.value && tags.includes(els.subbarTagSelect.value) && els.subbarTagSelect.value) ||
            (els.bulkTagSelect.value && tags.includes(els.bulkTagSelect.value) && els.bulkTagSelect.value) ||
            (state.settings.defaultTag && tags.includes(state.settings.defaultTag) && state.settings.defaultTag) ||
            tags[0] ||
            '';

        for (const selectEl of [els.subbarTagSelect, els.bulkTagSelect]) {
            selectEl.textContent = '';
            if (tags.length === 0) {
                const emptyOpt = document.createElement('option');
                emptyOpt.value = '';
                emptyOpt.textContent = '（无可用标签）';
                selectEl.appendChild(emptyOpt);
            } else {
                for (const t of tags) {
                    const opt = document.createElement('option');
                    opt.value = t;
                    opt.textContent = t;
                    selectEl.appendChild(opt);
                }
            }
            selectEl.value = preferred;
        }
    }

    function getActiveActionTag() {
        return (els.subbarTagSelect.value || els.bulkTagSelect.value || '').trim();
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

        const selCount = state.selectedIds.size;
        if (selCount > 0) {
            els.bulkBar.style.display = 'flex';
            els.selectedLabel.textContent = `已选 ${selCount} 项`;
            els.btnQuickBatchAdd.textContent = `🕒 选中加时间戳 (${selCount})`;
            els.btnQuickBatchRemove.textContent = `↩️ 选中移时间戳 (${selCount})`;
            els.btnQuickTagAdd.textContent = `🏷️ 选中加标签 (${selCount})`;
            els.btnQuickTagRemove.textContent = `🧹 选中移标签 (${selCount})`;
        } else {
            els.bulkBar.style.display = 'none';
            els.btnQuickBatchAdd.textContent = '🕒 全部加时间戳';
            els.btnQuickBatchRemove.textContent = '↩️ 全部移除时间戳';
            els.btnQuickTagAdd.textContent = '🏷️ 全部加标签';
            els.btnQuickTagRemove.textContent = '🧹 全部移除标签';
        }

        els.selectAllCheckbox.checked =
            visibleItems.length > 0 && visibleItems.every((item) => state.selectedIds.has(item.chat.id));

        const needsHydrateCount = state.allChats.filter(
            (c) => !c.messages || c.messages.length === 0 || c.bodyFormat !== 'markdown'
        ).length;
        els.btnHydrateMissing.textContent =
            needsHydrateCount > 0 ? `📥 补全/升级正文 (${needsHydrateCount})` : '📥 正文已完整';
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

    function highlightHtmlContainer(rootEl, terms) {
        if (!terms.length || !rootEl) return;
        const pattern = terms.map(escapeRegExp).join('|');
        const re = new RegExp(`(${pattern})`, 'gi');
        const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        let node;
        while ((node = walker.nextNode())) {
            if (node.nodeValue && re.test(node.nodeValue)) {
                textNodes.push(node);
            }
            re.lastIndex = 0;
        }
        for (const tn of textNodes) {
            const frag = document.createDocumentFragment();
            appendHighlightedText(frag, tn.nodeValue, terms);
            tn.parentNode?.replaceChild(frag, tn);
        }
    }

    function formatPreviewLabel(format) {
        if (format === 'markdown') return 'Markdown';
        if (format === 'html') return 'HTML';
        if (format === 'json') return 'JSON';
        return 'Plain Text';
    }

    function openViewModal(chat, focusMsgIndex = -1) {
        state.viewingChatId = chat.id;
        const terms = getSearchTerms(state.searchQuery);
        const opts = getExportOptions();
        const format = opts.format || 'text';

        const supportsRendered = format === 'markdown' || format === 'html';
        let effectiveMode = state.modalViewMode;
        if (!supportsRendered || effectiveMode === 'auto') {
            effectiveMode = format === 'html' ? 'rendered' : 'source';
        }

        els.modalViewToggle.style.display = supportsRendered ? 'inline-flex' : 'none';
        els.btnModalSource.classList.toggle('active', effectiveMode === 'source');
        els.btnModalRendered.classList.toggle('active', effectiveMode === 'rendered');

        els.modalTitle.textContent = chat.displayTitle || chat.title;
        const activeOpts = [
            opts.includeChat ? 'Chat' : null,
            opts.includeThinking ? 'Thinking' : null,
            opts.includeMetadata ? 'Metadata' : null,
        ]
            .filter(Boolean)
            .join(' + ');
        const tagPart = chat.tags.length > 0 ? ` · Tags: ${chat.tags.join(', ')}` : '';
        els.modalMeta.textContent = `预览格式: ${formatPreviewLabel(format)}（${activeOpts || '无内容选项'}）· Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)} · Updated: ${formatDisplayDate(chat.updatedAt || chat.createdAt || chat.firstSeenAt)}${tagPart}`;
        els.modalOpenLink.href = chat.url;
        els.modalMessages.textContent = '';

        const messages = Array.isArray(chat.messages) ? chat.messages : [];
        const hasAnyThinking = messages.some((m) => Boolean(m.thinking));
        let scrollTarget = null;

        if (opts.includeThinking && messages.length > 0 && !hasAnyThinking) {
            const notice = document.createElement('div');
            notice.className = 'preview-notice';
            notice.textContent =
                '提示：已勾选 Thinking，但该对话未捕获到思考过程（仅使用思考模型且在 Gemini 页面展开过“展示思考过程”的回复才会保存 Thinking 内容）。';
            els.modalMessages.appendChild(notice);
        }

        if (effectiveMode === 'source') {
            const serialized = serializeChat(chat, opts);
            const pre = document.createElement('pre');
            pre.className = `raw-export-preview${format === 'text' ? ' plain-font' : ''}`;
            appendHighlightedText(pre, serialized, terms);
            els.modalMessages.appendChild(pre);
        } else {
            if (opts.includeMetadata) {
                const metaCard = document.createElement('div');
                metaCard.className = 'msg-card';
                const metaRole = document.createElement('div');
                metaRole.className = 'msg-role';
                metaRole.textContent = 'Metadata';
                const metaPre = document.createElement('pre');
                metaPre.className = 'msg-content';
                metaPre.textContent = [
                    `ID: ${chat.id}`,
                    `URL: ${chat.url}`,
                    `Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)}`,
                    `Updated: ${formatDisplayDate(chat.updatedAt || chat.createdAt || chat.firstSeenAt)}`,
                    ...(chat.tags.length > 0 ? [`Tags: ${chat.tags.join(', ')}`] : []),
                ].join('\n');
                metaCard.append(metaRole, metaPre);
                els.modalMessages.appendChild(metaCard);
            }

            if (!opts.includeChat) {
                const p = document.createElement('p');
                p.style.color = 'var(--muted)';
                p.textContent = '已取消勾选 Chat，当前仅预览 Metadata。';
                els.modalMessages.appendChild(p);
            } else if (messages.length === 0) {
                const p = document.createElement('p');
                p.style.color = 'var(--muted)';
                p.textContent =
                    '尚未同步到该对话的正文消息。可在列表上方点击「📥 补全/升级正文」，或点击右上角「在 Gemini 中打开」进入一次该对话。';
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

                    if (opts.includeThinking && m.thinking) {
                        const details = document.createElement('details');
                        details.className = 'msg-thinking';
                        details.open = true;
                        const summary = document.createElement('summary');
                        summary.textContent = 'Thinking';
                        const body = document.createElement('div');
                        body.className = 'msg-html';
                        body.innerHTML = renderMarkdownToHtml(m.thinking);
                        highlightHtmlContainer(body, terms);
                        details.append(summary, body);
                        card.appendChild(details);
                    }

                    const htmlBody = document.createElement('div');
                    htmlBody.className = 'msg-html';
                    htmlBody.innerHTML = renderMarkdownToHtml(m.content || '');
                    highlightHtmlContainer(htmlBody, terms);
                    card.appendChild(htmlBody);

                    els.modalMessages.appendChild(card);
                });
            }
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

    function syncModeIndicator() {
        const mode = state.settings.tagSyncMode || 'sync_title';
        els.subbarSyncMode.value = mode;
        els.syncModeDot.classList.toggle('local', mode === 'local_only');
    }

    function renderTable() {
        syncModeIndicator();
        renderFilterTabs();
        renderTagPickers();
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
            appendHighlightedText(link, chat.displayTitle || chat.title, terms);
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

            if (chat.hasLocalBadge) {
                const localBadge = document.createElement('span');
                localBadge.className = 'pill pill-sync-local';
                localBadge.textContent = '📍 仅本地';
                localBadge.title = '该对话的时间戳或标签仅保存在本地扩展内（未写入 Gemini 标题）';
                titleWrap.appendChild(localBadge);
            }
            if (chat.hasGeminiBadge) {
                const geminiBadge = document.createElement('span');
                geminiBadge.className = 'pill pill-sync-gemini';
                geminiBadge.textContent = '☁️ 已同步Gemini';
                geminiBadge.title = '该对话的时间戳或标签已同步到 Gemini 侧边栏标题';
                titleWrap.appendChild(geminiBadge);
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
            const updatedTs = chat.updatedAt || chat.createdAt || chat.firstSeenAt;
            tdUpdated.textContent = formatShortDate(updatedTs);
            tdUpdated.title = formatDisplayDate(updatedTs);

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
                btnTsToggle.textContent = '↩️ 移时间';
                btnTsToggle.title = '仅移除该对话的时间戳（保留标签）';
                btnTsToggle.addEventListener('click', () => handleBatchRemoveTimestampAction([chat.id]));
            } else {
                btnTsToggle.textContent = '🕒 加时间';
                btnTsToggle.title = '仅给该对话补加时间戳（按创建时间命名）';
                btnTsToggle.addEventListener('click', () => handleBatchAddTimestampAction([chat.id]));
            }

            const btnTagToggle = document.createElement('button');
            btnTagToggle.className = 'btn-row-link';
            if (chat.tags.length > 0) {
                btnTagToggle.textContent = '🧹 移标签';
                btnTagToggle.title = '仅移除该对话的标签（保留时间戳）';
                btnTagToggle.addEventListener('click', () => handleBatchClearTagAction([chat.id]));
            } else {
                btnTagToggle.textContent = '🏷️ 加标签';
                btnTagToggle.title = '给该对话添加当前所选标签（保留时间戳）';
                btnTagToggle.addEventListener('click', () => handleBatchSetTagAction([chat.id]));
            }

            actionsWrap.append(btnExport, btnView, btnTsToggle, btnTagToggle);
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
        const validIds = new Set(Object.keys(chatsMap));
        for (const id of Array.from(state.selectedIds)) {
            if (!validIds.has(id)) {
                state.selectedIds.delete(id);
            }
        }
        state.allChats = Object.values(chatsMap).map((c) => {
            const meta = parseTitleMeta(c.title, settings, c.appliedTags);
            const hasLocalTs = Boolean(c.localTimestamp && (c.localTimestamp.text || c.localTimestamp.ms));
            const localTags = Array.isArray(c.localTags) ? c.localTags.filter(Boolean) : [];
            const tags = Array.from(new Set([...meta.tags, ...localTags]));
            const displayTitle = buildDisplayTitleFromRecord(c, settings);
            return {
                ...c,
                cleanTitle: meta.cleanTitle,
                displayTitle,
                hasTimestamp: meta.hasTimestamp || hasLocalTs,
                hasLocalBadge: hasLocalTs || localTags.length > 0,
                hasGeminiBadge: meta.hasTimestamp || meta.tags.length > 0,
                tags,
            };
        });
        renderTable();
        if (state.viewingChatId) {
            const activeChat = state.allChats.find((c) => c.id === state.viewingChatId);
            if (activeChat) openViewModal(activeChat);
        }
    }

    async function syncFromOpenGeminiTabs({ silent = false, fullReconcile = false, rpcFullIfReady = false } = {}) {
        const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        if (!tabs.length) {
            if (!silent) showToast('未检测到已打开的 Gemini 标签页');
            return;
        }
        const results = await Promise.all(
            tabs.map((t) => sendTabMessage(t.id, { type: 'SYNC_NOW', fullReconcile, rpcFullIfReady }))
        );
        await loadData();
        if (!silent) {
            const usedRpc = results.some((r) => r?.usedRpc);
            const hasTemplate = results.some((r) => r?.hasListRpcTemplate);
            const complete = results.every((r) => r?.complete !== false);
            const stopReason = results.map((r) => r?.stopReason).find(Boolean) || '';
            const anyHiddenNoRpc = results.some((r) => r?.isHiddenTab && !r?.usedRpc && !r?.hasListRpcTemplate);
            const count = state.allChats.length;
            if (fullReconcile && anyHiddenNoRpc && !usedRpc) {
                showToast(
                    `当前已同步 ${count} 条：Gemini 标签页在后台休眠，请切到 Gemini 页面点击扩展图标「🔄 同步 Gemini 对话列表」`,
                    5200
                );
            } else {
                const modeLabel = usedRpc ? 'RPC 分页全量' : hasTemplate ? '全量扫描' : '侧边栏扫描';
                const extra = !complete && stopReason ? `，提前结束原因：${stopReason}` : '';
                showToast(`已从 ${tabs.length} 个 Gemini 标签页完成同步：共 ${count} 条（${modeLabel}${extra}）`);
            }
        }
    }

    async function handleBatchAddTimestampAction(targetIds) {
        const ids = Array.from(new Set(targetIds)).filter(Boolean);
        if (!ids.length) {
            showToast('没有需要添加时间戳的对话');
            return;
        }

        if (state.settings.tagSyncMode === 'local_only') {
            const byId = new Map(state.allChats.map((c) => [c.id, c]));
            const tpl = getActiveTemplate(state.settings);
            const pos = state.settings.position || 'prefix';
            const records = [];
            const processedIds = [];
            let skipped = 0;

            for (const id of ids) {
                const c = byId.get(id);
                if (!c) continue;
                if (c.hasTimestamp) {
                    skipped++;
                    continue;
                }
                const ts = state.settings.preferCapturedTime ? c.createdAt || Date.now() : Date.now();
                let formatted = formatTimestamp(ts, tpl).trim();
                if (pos === 'suffix' && formatted.endsWith('|')) {
                    formatted = formatted.replace(/\s*\|$/, '').trim();
                }
                records.push({
                    id,
                    localTimestamp: { ms: ts, text: formatted, position: pos },
                });
                processedIds.push(id);
            }

            if (records.length > 0) {
                await sendRuntimeMessage({ type: 'UPSERT_CHATS', records });
                await sendRuntimeMessage({ type: 'MARK_PROCESSED', ids: processedIds });
            }
            state.selectedIds.clear();
            await loadData();
            showToast(`已在扩展内添加时间戳：成功 ${records.length}，跳过 ${skipped}（保留原有标签）`);
            return;
        }

        await runBatchInGeminiTab({
            action: 'add_timestamp',
            chatIds: ids,
            forceReapply: false,
        });
    }

    async function handleBatchRemoveTimestampAction(targetIds) {
        const ids = Array.from(new Set(targetIds)).filter(Boolean);
        if (!ids.length) {
            showToast('没有可移除时间戳的对话');
            return;
        }
        const byId = new Map(state.allChats.map((c) => [c.id, c]));
        const needsGeminiRename = ids.some((id) => {
            const c = byId.get(id);
            return Boolean(c && hasTimestamp(c.title, state.settings));
        });

        if (!needsGeminiRename) {
            const records = [];
            const unmarkIds = [];
            for (const id of ids) {
                const c = byId.get(id);
                if (!c) continue;
                if (c.localTimestamp) {
                    records.push({
                        id,
                        localTimestamp: null,
                        lastRename: null,
                    });
                    unmarkIds.push(id);
                }
            }
            if (records.length > 0) {
                await sendRuntimeMessage({ type: 'UPSERT_CHATS', records });
                await sendRuntimeMessage({ type: 'UNMARK_PROCESSED', ids: unmarkIds });
            }
            state.selectedIds.clear();
            await loadData();
            showToast(`已移除 ${records.length} 条对话的扩展内时间戳（保留标签）`);
            return;
        }

        await runBatchInGeminiTab({
            action: 'remove_timestamp',
            chatIds: ids,
            alsoRemoveTags: false,
        });
    }

    async function handleBatchSetTagAction(targetIds) {
        const ids = Array.from(new Set(targetIds)).filter(Boolean);
        if (!ids.length) {
            showToast('没有需要添加标签的对话');
            return;
        }
        const tag = getActiveActionTag();
        if (!tag) {
            showToast('请先在上方「标签下拉框」选择或添加一个标签');
            return;
        }
        if (state.settings.tagSyncMode === 'local_only') {
            await sendRuntimeMessage({
                type: 'UPSERT_CHATS',
                records: ids.map((id) => ({ id, localTags: [tag] })),
            });
            state.selectedIds.clear();
            await loadData();
            showToast(`已为 ${ids.length} 条对话本地添加标签「${tag}」`);
            return;
        }
        await runBatchInGeminiTab({
            action: 'set_tag',
            chatIds: ids,
            tag,
        });
    }

    async function handleBatchClearTagAction(targetIds) {
        const ids = Array.from(new Set(targetIds)).filter(Boolean);
        if (!ids.length) {
            showToast('没有可移除标签的对话');
            return;
        }
        const byId = new Map(state.allChats.map((c) => [c.id, c]));
        const needsGeminiRename = ids.some((id) => {
            const c = byId.get(id);
            return Boolean(c && extractTagsFromTitle(c.title, state.settings, c.appliedTags).length > 0);
        });

        if (!needsGeminiRename) {
            const records = [];
            for (const id of ids) {
                const c = byId.get(id);
                if (!c) continue;
                if ((Array.isArray(c.localTags) && c.localTags.length > 0) || c.appliedTags) {
                    records.push({ id, localTags: [], appliedTags: null });
                }
            }
            if (records.length > 0) {
                await sendRuntimeMessage({ type: 'UPSERT_CHATS', records });
            }
            state.selectedIds.clear();
            await loadData();
            showToast(`已移除 ${records.length} 条对话的标签（保留时间戳）`);
            return;
        }

        await runBatchInGeminiTab({
            action: 'set_tag',
            chatIds: ids,
            tag: '',
        });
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
    // 命名备份与差量恢复（仅恢复备份内的对话，不影响新增对话）
    // =========================================================================

    async function handleExportTitleBackup() {
        const tab = await getActiveGeminiTab();
        if (tab?.id) {
            showToast('正在同步 Gemini 侧边栏并生成备份…');
            await syncFromOpenGeminiTabs({ silent: true, fullReconcile: true });
        }
        const orderedChats = getFilteredSortedChatsWithoutFilter();
        if (!orderedChats.length) {
            showToast('当前没有可备份的对话命名');
            return;
        }
        const payload = buildTitleBackupPayload(orderedChats, state.settings);
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
        const filename = `gemini-titles-backup-${stamp}.json`;
        triggerDownload(
            new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
            filename
        );
        showToast(
            tab?.id
                ? `已备份 ${payload.count} 条对话命名：${filename}`
                : `未检测到 Gemini 页面，已按本地索引备份 ${payload.count} 条：${filename}`
        );
    }

    function getFilteredSortedChatsWithoutFilter() {
        const list = [...state.allChats];
        list.sort((a, b) => {
            const ao = typeof a.sidebarOrder === 'number' ? a.sidebarOrder : Number.MAX_SAFE_INTEGER;
            const bo = typeof b.sidebarOrder === 'number' ? b.sidebarOrder : Number.MAX_SAFE_INTEGER;
            if (ao !== bo) return ao - bo;
            return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
        });
        return list;
    }

    function renderRestorePreviewModal() {
        if (!state.pendingBackup) return;
        const { filename, backup } = state.pendingBackup;
        const mode = els.restoreModeSelect.value || 'as_backup';
        const plan = buildTitleRestorePlan(backup.items, state.allChats, {
            mode,
            settings: state.settings,
        });

        const exportedStr = backup.exportedAt ? formatDisplayDate(new Date(backup.exportedAt).getTime()) : '未知时间';
        els.restoreModalMeta.textContent = `文件：${filename} · 备份时间：${exportedStr} · 备份共 ${plan.totalBackup} 条`;

        const statItems = [
            { label: '备份总条数', val: plan.totalBackup, accent: false },
            { label: '待恢复（有差异）', val: plan.changed.length, accent: true },
            { label: '已一致（跳过）', val: plan.unchanged.length, accent: false },
            { label: '已删除/未索引（跳过）', val: plan.missing.length, accent: false },
            { label: '新增对话（不动）', val: plan.untouchedNewCount, accent: false },
        ];
        els.restoreStatsGrid.textContent = '';
        for (const s of statItems) {
            const card = document.createElement('div');
            card.className = 'restore-stat-card';
            const lbl = document.createElement('span');
            lbl.className = 'restore-stat-label';
            lbl.textContent = s.label;
            const val = document.createElement('span');
            val.className = `restore-stat-val${s.accent ? ' accent' : ''}`;
            val.textContent = String(s.val);
            card.append(lbl, val);
            els.restoreStatsGrid.appendChild(card);
        }

        els.restoreDiffCaption.textContent =
            plan.changed.length > 0
                ? `差异预览（共 ${plan.changed.length} 条待恢复${plan.changed.length > 50 ? '，仅展示前 50 条' : ''}）`
                : '差异预览';

        els.restoreDiffList.textContent = '';
        if (plan.changed.length === 0) {
            const empty = document.createElement('div');
            empty.style.color = 'var(--muted)';
            empty.style.fontSize = '12px';
            empty.textContent = '备份中已存在的对话与当前命名完全一致，无需恢复。';
            els.restoreDiffList.appendChild(empty);
        } else {
            for (const item of plan.changed.slice(0, 50)) {
                const row = document.createElement('div');
                row.className = 'restore-diff-row';

                const oldEl = document.createElement('div');
                oldEl.className = 'restore-diff-old';
                oldEl.textContent = `当前：${item.currentDisplayTitle || item.currentTitle}`;

                const newEl = document.createElement('div');
                newEl.className = 'restore-diff-new';
                const targetTagSuffix =
                    Array.isArray(item.targetLocalTags) && item.targetLocalTags.length > 0
                        ? ` [本地标签: ${item.targetLocalTags.join(', ')}]`
                        : '';
                const targetTsPrefix = item.targetLocalTimestamp?.text ? `${item.targetLocalTimestamp.text} ` : '';
                const scopeHint = item.needsGeminiRename ? '（同步改回 Gemini 标题）' : '（仅恢复扩展本地标记）';
                newEl.textContent = `恢复为：${targetTsPrefix}${item.targetTitle}${targetTagSuffix} ${scopeHint}`;

                row.append(oldEl, newEl);
                els.restoreDiffList.appendChild(row);
            }
        }

        els.btnConfirmRestore.disabled = plan.changed.length === 0;
        els.btnConfirmRestore.textContent =
            plan.changed.length > 0 ? `↩️ 确认恢复 (${plan.changed.length})` : '无需恢复';
    }

    async function handleExecuteRestoreBackup() {
        if (!state.pendingBackup) return;
        const mode = els.restoreModeSelect.value || 'as_backup';
        const plan = buildTitleRestorePlan(state.pendingBackup.backup.items, state.allChats, {
            mode,
            settings: state.settings,
        });

        if (plan.changed.length === 0) {
            els.restoreModalBackdrop.style.display = 'none';
            state.pendingBackup = null;
            showToast('没有需要恢复的差异条目');
            return;
        }

        const geminiChanges = plan.changed.filter((c) => c.needsGeminiRename);
        const localOnlyChanges = plan.changed.filter((c) => !c.needsGeminiRename && c.needsLocalUpdate);

        let activeTab = null;
        if (geminiChanges.length > 0) {
            activeTab = await getActiveGeminiTab();
            if (!activeTab?.id) {
                showToast('有对话需要恢复 Gemini 侧边栏标题，请先打开一个 https://gemini.google.com/ 页面');
                return;
            }
        }

        els.restoreModalBackdrop.style.display = 'none';
        state.pendingBackup = null;

        if (localOnlyChanges.length > 0) {
            const records = localOnlyChanges.map((c) => ({
                id: c.id,
                localTimestamp: c.targetLocalTimestamp,
                localTags: c.targetLocalTags,
                appliedTags: c.targetAppliedTags,
                lastRename: null,
            }));
            await sendRuntimeMessage({ type: 'UPSERT_CHATS', records });

            const markIds = localOnlyChanges
                .filter((c) => hasTimestamp(c.targetTitle, state.settings) || Boolean(c.targetLocalTimestamp))
                .map((c) => c.id);
            const unmarkIds = localOnlyChanges
                .filter((c) => !hasTimestamp(c.targetTitle, state.settings) && !c.targetLocalTimestamp)
                .map((c) => c.id);
            if (markIds.length > 0) await sendRuntimeMessage({ type: 'MARK_PROCESSED', ids: markIds });
            if (unmarkIds.length > 0) await sendRuntimeMessage({ type: 'UNMARK_PROCESSED', ids: unmarkIds });
        }

        if (geminiChanges.length > 0) {
            await runBatchInGeminiTab({
                action: 'restore_titles',
                chatIds: geminiChanges.map((c) => c.id),
                restoreItems: geminiChanges.map((c) => ({
                    id: c.id,
                    title: c.targetTitle,
                    localTimestamp: c.targetLocalTimestamp,
                    localTags: c.targetLocalTags,
                    appliedTags: c.targetAppliedTags,
                })),
            });
        } else {
            await loadData();
            showToast(`已恢复 ${localOnlyChanges.length} 条对话命名（新增对话未受影响）`);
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
            useDefaultTag: true,
        });
        els.cfgPreview.textContent =
            draft.tagSyncMode === 'local_only'
                ? `${previewTitle}（仅扩展内显示，不改 Gemini 标题）`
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

            const subOpt = document.createElement('option');
            subOpt.value = key;
            subOpt.textContent = key === 'local_only' ? '仅扩展内本地保存' : '同步到 Gemini 标题';
            els.subbarSyncMode.appendChild(subOpt);
        }

        els.subbarSyncMode.addEventListener('change', async () => {
            const nextMode = els.subbarSyncMode.value || 'sync_title';
            state.settings = await saveSettings({ tagSyncMode: nextMode });
            syncModeIndicator();
            els.cfgTagSyncMode.value = nextMode;
            updateTagModalPreview();
            showToast(
                nextMode === 'local_only'
                    ? '已切换为：仅扩展内本地保存（不改 Gemini 标题）'
                    : '已切换为：同步到 Gemini 标题（侧边栏可见）'
            );
        });

        els.searchInput.addEventListener('input', () => {
            state.searchQuery = els.searchInput.value.trim();
            renderTable();
        });

        const refreshOpenModalIfAny = () => {
            if (state.viewingChatId) {
                const current = state.allChats.find((c) => c.id === state.viewingChatId);
                if (current) openViewModal(current);
            }
        };

        els.exportFormat.addEventListener('change', () => {
            state.modalViewMode = 'auto';
            renderTable();
            refreshOpenModalIfAny();
        });

        for (const chk of [els.optChat, els.optThinking, els.optMetadata]) {
            chk.addEventListener('change', refreshOpenModalIfAny);
        }

        els.btnModalSource.addEventListener('click', () => {
            state.modalViewMode = 'source';
            refreshOpenModalIfAny();
        });
        els.btnModalRendered.addEventListener('click', () => {
            state.modalViewMode = 'rendered';
            refreshOpenModalIfAny();
        });

        els.subbarTagSelect.addEventListener('change', () => {
            els.bulkTagSelect.value = els.subbarTagSelect.value;
        });

        els.bulkTagSelect.addEventListener('change', () => {
            els.subbarTagSelect.value = els.bulkTagSelect.value;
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

        // 显眼位置快捷全部/选中操作按钮（时间戳与标签完全分离）
        els.btnQuickBatchAdd.addEventListener('click', () => {
            const selected = Array.from(state.selectedIds);
            const targetIds =
                selected.length > 0
                    ? selected
                    : getFilteredSortedChats()
                          .map((item) => item.chat)
                          .filter((c) => !c.hasTimestamp)
                          .map((c) => c.id);
            handleBatchAddTimestampAction(targetIds);
        });

        els.btnQuickBatchRemove.addEventListener('click', () => {
            const selected = Array.from(state.selectedIds);
            const targetIds =
                selected.length > 0
                    ? selected
                    : getFilteredSortedChats()
                          .map((item) => item.chat)
                          .filter((c) => c.hasTimestamp)
                          .map((c) => c.id);
            handleBatchRemoveTimestampAction(targetIds);
        });

        els.btnQuickTagAdd.addEventListener('click', () => {
            const selected = Array.from(state.selectedIds);
            const targetIds =
                selected.length > 0
                    ? selected
                    : getFilteredSortedChats().map((item) => item.chat.id);
            handleBatchSetTagAction(targetIds);
        });

        els.btnQuickTagRemove.addEventListener('click', () => {
            const selected = Array.from(state.selectedIds);
            const targetIds =
                selected.length > 0
                    ? selected
                    : getFilteredSortedChats()
                          .map((item) => item.chat)
                          .filter((c) => c.tags.length > 0)
                          .map((c) => c.id);
            handleBatchClearTagAction(targetIds);
        });

        // 批量操作条
        els.btnBulkAddTs.addEventListener('click', () => {
            handleBatchAddTimestampAction(Array.from(state.selectedIds));
        });

        els.btnBulkRemoveTs.addEventListener('click', () => {
            handleBatchRemoveTimestampAction(Array.from(state.selectedIds));
        });

        els.btnBulkSetTag.addEventListener('click', () => {
            handleBatchSetTagAction(Array.from(state.selectedIds));
        });

        els.btnBulkClearTags.addEventListener('click', () => {
            handleBatchClearTagAction(Array.from(state.selectedIds));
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
                .filter((c) => !c.messages || c.messages.length === 0 || c.bodyFormat !== 'markdown')
                .map((c) => c.id);
            if (!missingIds.length) {
                showToast('所有已索引对话均已包含最新 Markdown 正文');
                return;
            }
            runBatchInGeminiTab({
                action: 'hydrate',
                chatIds: missingIds,
            });
        });

        els.btnSyncTabs.addEventListener('click', () => syncFromOpenGeminiTabs({ silent: false, fullReconcile: true }));

        els.btnBackupTitles.addEventListener('click', handleExportTitleBackup);
        els.btnRestoreTitles.addEventListener('click', () => {
            els.restoreFileInput.value = '';
            els.restoreFileInput.click();
        });
        els.restoreFileInput.addEventListener('change', async () => {
            const file = els.restoreFileInput.files?.[0];
            if (!file) return;
            try {
                const text = await file.text();
                const parsed = parseTitleBackupJson(text);
                if (!parsed.ok) {
                    showToast(`无法读取备份：${parsed.error}`);
                    return;
                }
                const tab = await getActiveGeminiTab();
                if (tab?.id) {
                    showToast('正在同步当前 Gemini 对话列表以对比差异…');
                    await syncFromOpenGeminiTabs({ silent: true, fullReconcile: true });
                }
                state.pendingBackup = { filename: file.name, backup: parsed.backup };
                renderRestorePreviewModal();
                els.restoreModalBackdrop.style.display = 'flex';
            } catch (err) {
                showToast(`读取备份文件失败：${err?.message || '未知错误'}`);
            }
        });
        els.restoreModeSelect.addEventListener('change', renderRestorePreviewModal);
        const closeRestoreModal = () => {
            els.restoreModalBackdrop.style.display = 'none';
            state.pendingBackup = null;
        };
        els.restoreModalClose.addEventListener('click', closeRestoreModal);
        els.btnCancelRestore.addEventListener('click', closeRestoreModal);
        els.restoreModalBackdrop.addEventListener('click', (e) => {
            if (e.target === els.restoreModalBackdrop) closeRestoreModal();
        });
        els.btnConfirmRestore.addEventListener('click', handleExecuteRestoreBackup);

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
                            : msg.action === 'restore_titles'
                              ? '正在恢复命名备份'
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
    loadData().then(() => syncFromOpenGeminiTabs({ silent: true, rpcFullIfReady: true }));
})();
