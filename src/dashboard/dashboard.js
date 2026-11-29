(function () {
    'use strict';

    const { STORAGE_KEYS } = globalThis.GeminiExt;
    const { formatShortDate, formatDisplayDate, hasTimestampPrefix } = globalThis.GeminiExt.timestamp;
    const { getChatsMap, getArchivedIds, getSettings } = globalThis.GeminiExt.storage;
    const { serializeChat, buildExportFilename, getFormatMeta } = globalThis.GeminiExt.exporter;
    const { createZipBytes } = globalThis.GeminiExt.zip;

    const state = {
        allChats: [],
        archivedSet: new Set(),
        settings: {},
        searchQuery: '',
        filter: 'all', // all | active | archived | untimestamped
        sortKey: 'updatedAt', // title | createdAt | updatedAt
        sortDir: 'desc',
        selectedIds: new Set(),
        viewingChatId: null,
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
        countAll: document.getElementById('count-all'),
        countActive: document.getElementById('count-active'),
        countArchived: document.getElementById('count-archived'),
        countUntimestamped: document.getElementById('count-untimestamped'),
        bulkActions: document.getElementById('bulk-actions'),
        selectedLabel: document.getElementById('selected-label'),
        btnBulkArchive: document.getElementById('btn-bulk-archive'),
        btnBulkUnarchive: document.getElementById('btn-bulk-unarchive'),
        btnBulkDelete: document.getElementById('btn-bulk-delete'),
        btnSyncTabs: document.getElementById('btn-sync-tabs'),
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
        toastBar: document.getElementById('toast-bar'),
    };

    function showToast(text) {
        els.toastBar.textContent = text;
        els.toastBar.classList.add('show');
        clearTimeout(showToast._timer);
        showToast._timer = setTimeout(() => els.toastBar.classList.remove('show'), 2600);
    }

    function sendRuntimeMessage(msg) {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: true }));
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

    function exportSingleChat(chat) {
        const opts = getExportOptions();
        const content = serializeChat(chat, opts);
        const filename = buildExportFilename(chat, opts.format);
        const { mime } = getFormatMeta(opts.format);
        triggerDownload(new Blob([content], { type: mime }), filename);
        showToast(`已导出：${filename}`);
    }

    function exportMultipleChats(chats) {
        if (!chats.length) {
            showToast('当前没有可导出的对话');
            return;
        }
        if (chats.length === 1) {
            exportSingleChat(chats[0]);
            return;
        }
        const opts = getExportOptions();
        const files = chats.map((chat) => ({
            name: buildExportFilename(chat, opts.format),
            content: serializeChat(chat, opts),
            date: new Date(chat.updatedAt || chat.createdAt || Date.now()),
        }));
        const zipBytes = createZipBytes(files);
        const stamp = new Date().toISOString().slice(0, 10);
        triggerDownload(
            new Blob([zipBytes], { type: 'application/zip' }),
            `gemini-chats-${stamp}-${chats.length}.zip`
        );
        showToast(`已打包导出 ${chats.length} 条对话`);
    }

    function matchesSearch(chat, query) {
        if (!query) return true;
        const q = query.toLowerCase();
        if ((chat.title || '').toLowerCase().includes(q)) return true;
        if ((chat.id || '').toLowerCase().includes(q)) return true;
        if (Array.isArray(chat.messages)) {
            return chat.messages.some(
                (m) =>
                    (m.content || '').toLowerCase().includes(q) ||
                    (m.thinking || '').toLowerCase().includes(q)
            );
        }
        return false;
    }

    function getFilteredSortedChats() {
        const filtered = state.allChats.filter((chat) => {
            if (state.filter === 'active' && chat.archived) return false;
            if (state.filter === 'archived' && !chat.archived) return false;
            if (state.filter === 'untimestamped' && hasTimestampPrefix(chat.title, state.settings)) return false;
            return matchesSearch(chat, state.searchQuery);
        });

        const dir = state.sortDir === 'asc' ? 1 : -1;
        filtered.sort((a, b) => {
            if (state.sortKey === 'title') {
                return a.title.localeCompare(b.title, 'zh-CN') * dir;
            }
            const av = a[state.sortKey] || a.firstSeenAt || 0;
            const bv = b[state.sortKey] || b.firstSeenAt || 0;
            return (av - bv) * dir;
        });

        return filtered;
    }

    function updateCountsAndButtons(visibleChats) {
        const total = state.allChats.length;
        const archived = state.allChats.filter((c) => c.archived).length;
        const active = total - archived;
        const untimestamped = state.allChats.filter((c) => !hasTimestampPrefix(c.title, state.settings)).length;

        els.countAll.textContent = String(total);
        els.countActive.textContent = String(active);
        els.countArchived.textContent = String(archived);
        els.countUntimestamped.textContent = String(untimestamped);
        els.showingCount.textContent = `Showing ${visibleChats.length} of ${total}`;

        const visibleSelected = visibleChats.filter((c) => state.selectedIds.has(c.id));
        if (visibleSelected.length > 0) {
            els.btnExportAll.textContent = `Export Selected (${visibleSelected.length})`;
        } else {
            els.btnExportAll.textContent = 'Export All';
        }

        if (state.selectedIds.size > 0) {
            els.bulkActions.style.display = 'flex';
            els.selectedLabel.textContent = `已选 ${state.selectedIds.size} 项`;
        } else {
            els.bulkActions.style.display = 'none';
        }

        els.selectAllCheckbox.checked =
            visibleChats.length > 0 && visibleChats.every((c) => state.selectedIds.has(c.id));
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

    function openViewModal(chat) {
        state.viewingChatId = chat.id;
        els.modalTitle.textContent = chat.title;
        els.modalMeta.textContent = `ID: ${chat.id} · Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)} · Updated: ${formatDisplayDate(chat.updatedAt)}`;
        els.modalOpenLink.href = chat.url;
        els.modalMessages.textContent = '';

        const messages = Array.isArray(chat.messages) ? chat.messages : [];
        if (messages.length === 0) {
            const p = document.createElement('p');
            p.style.color = 'var(--muted)';
            p.textContent =
                '尚未同步到该对话的正文消息。点击右上角「在 Gemini 中打开」进入一次该对话，即可自动抓取完整内容供预览与导出。';
            els.modalMessages.appendChild(p);
        } else {
            for (const m of messages) {
                const card = document.createElement('div');
                card.className = `msg-card ${m.role === 'user' ? 'user' : 'model'}`;

                const role = document.createElement('div');
                role.className = 'msg-role';
                role.textContent = m.role === 'user' ? 'User' : 'Gemini';
                card.appendChild(role);

                if (m.thinking) {
                    const details = document.createElement('details');
                    details.className = 'msg-thinking';
                    const summary = document.createElement('summary');
                    summary.textContent = 'Thinking';
                    const pre = document.createElement('pre');
                    pre.textContent = m.thinking;
                    details.append(summary, pre);
                    card.appendChild(details);
                }

                const content = document.createElement('pre');
                content.className = 'msg-content';
                content.textContent = m.content || '';
                card.appendChild(content);

                els.modalMessages.appendChild(card);
            }
        }

        els.modalBackdrop.style.display = 'flex';
    }

    function renderTable() {
        const visibleChats = getFilteredSortedChats();
        updateCountsAndButtons(visibleChats);
        renderSortIndicators();
        els.chatTbody.textContent = '';

        if (visibleChats.length === 0) {
            els.emptyState.style.display = 'block';
            return;
        }
        els.emptyState.style.display = 'none';

        const frag = document.createDocumentFragment();
        for (const chat of visibleChats) {
            const tr = document.createElement('tr');

            // TITLE
            const tdTitle = document.createElement('td');
            const titleWrap = document.createElement('div');
            titleWrap.className = 'title-cell';

            const link = document.createElement('a');
            link.className = 'title-link';
            link.href = chat.url;
            link.target = '_blank';
            link.rel = 'noreferrer';
            link.textContent = chat.title;
            titleWrap.appendChild(link);

            if (chat.archived) {
                const archBadge = document.createElement('span');
                archBadge.className = 'pill pill-archived';
                archBadge.textContent = '已归档';
                titleWrap.appendChild(archBadge);
            }
            if (chat.messageCount > 0) {
                const msgBadge = document.createElement('span');
                msgBadge.className = 'pill pill-msgs';
                msgBadge.textContent = `${chat.messageCount} 条消息`;
                titleWrap.appendChild(msgBadge);
            }
            tdTitle.appendChild(titleWrap);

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

            const btnArchive = document.createElement('button');
            btnArchive.className = 'btn-row-link';
            btnArchive.textContent = chat.archived ? '恢复' : '归档';
            btnArchive.addEventListener('click', async () => {
                await sendRuntimeMessage({
                    type: 'SET_ARCHIVED',
                    ids: [chat.id],
                    archived: !chat.archived,
                });
                await loadData();
                showToast(chat.archived ? '已恢复到侧边栏' : '已归档对话');
            });

            actionsWrap.append(btnExport, btnView, btnArchive);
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
                updateCountsAndButtons(visibleChats);
            });
            tdCheck.appendChild(cb);

            tr.append(tdTitle, tdCreated, tdUpdated, tdActions, tdCheck);
            frag.appendChild(tr);
        }

        els.chatTbody.appendChild(frag);
    }

    async function loadData() {
        const [chatsMap, archivedIds, settings] = await Promise.all([
            getChatsMap(),
            getArchivedIds(),
            getSettings(),
        ]);
        state.settings = settings;
        state.archivedSet = new Set(archivedIds);
        state.allChats = Object.values(chatsMap).map((c) => ({
            ...c,
            archived: state.archivedSet.has(c.id),
        }));
        renderTable();
    }

    async function syncFromOpenGeminiTabs() {
        const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        if (!tabs.length) {
            showToast('未检测到已打开的 Gemini 标签页');
            return;
        }
        await Promise.all(
            tabs.map(
                (t) =>
                    new Promise((resolve) => {
                        chrome.tabs.sendMessage(t.id, { type: 'SYNC_NOW' }, () => resolve());
                    })
            )
        );
        await loadData();
        showToast(`已从 ${tabs.length} 个 Gemini 标签页同步最新记录`);
    }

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

        els.searchInput.addEventListener('input', () => {
            state.searchQuery = els.searchInput.value.trim();
            renderTable();
        });

        els.filterTabs.addEventListener('click', (e) => {
            const btn = e.target.closest('.tab-btn');
            if (!btn) return;
            for (const b of els.filterTabs.querySelectorAll('.tab-btn')) {
                b.classList.remove('active');
            }
            btn.classList.add('active');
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
                visible.forEach((c) => state.selectedIds.add(c.id));
            } else {
                visible.forEach((c) => state.selectedIds.delete(c.id));
            }
            renderTable();
        });

        els.btnExportAll.addEventListener('click', () => {
            const visible = getFilteredSortedChats();
            const selectedVisible = visible.filter((c) => state.selectedIds.has(c.id));
            exportMultipleChats(selectedVisible.length > 0 ? selectedVisible : visible);
        });

        els.btnBulkArchive.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            await sendRuntimeMessage({ type: 'SET_ARCHIVED', ids, archived: true });
            state.selectedIds.clear();
            await loadData();
            showToast(`已归档 ${ids.length} 条对话`);
        });

        els.btnBulkUnarchive.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            await sendRuntimeMessage({ type: 'SET_ARCHIVED', ids, archived: false });
            state.selectedIds.clear();
            await loadData();
            showToast(`已取消归档 ${ids.length} 条对话`);
        });

        els.btnBulkDelete.addEventListener('click', async () => {
            const ids = Array.from(state.selectedIds);
            if (!ids.length) return;
            await sendRuntimeMessage({ type: 'DELETE_CHATS', ids });
            state.selectedIds.clear();
            await loadData();
            showToast(`已从本地索引移除 ${ids.length} 条记录`);
        });

        els.btnSyncTabs.addEventListener('click', syncFromOpenGeminiTabs);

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

        chrome.storage.onChanged.addListener((changes, area) => {
            if (
                area === 'local' &&
                (changes[STORAGE_KEYS.CHATS] ||
                    changes[STORAGE_KEYS.ARCHIVED_IDS] ||
                    changes[STORAGE_KEYS.SETTINGS])
            ) {
                loadData();
            }
        });
    }

    bindEvents();
    loadData();
})();
