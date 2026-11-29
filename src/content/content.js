(function () {
    'use strict';

    const ns = globalThis.GeminiExt;
    const {
        STORAGE_KEYS,
        MESSAGE_CHANNEL,
        TITLE_WATCH_TIMEOUT_MS,
        TITLE_POLL_INTERVAL_MS,
        ROUTE_POLL_INTERVAL_MS,
        PLACEHOLDER_TITLES,
        EXCLUDED_SIDEBAR_LABELS,
        SELECTORS,
    } = ns;
    const {
        escapeRegExp,
        formatTimestamp,
        hasTimestampPrefix,
        parseTimestampFromTitle,
    } = ns.timestamp;
    const { canonicalChatId, getSettings, getProcessedIds, markChatProcessed, getArchivedIds } = ns.storage;
    const { parseBatchExecuteText, extractRecordsFromPayload, extractFromInlineScripts } = ns.parser;

    const state = {
        settings: { ...ns.DEFAULT_SETTINGS },
        processedIds: new Set(),
        archivedIds: new Set(),
        capturedMeta: new Map(), // chatId -> { createdAt, updatedAt, title, timestampSource }
        isRenaming: false,
        activeWatchTask: null,
        currentPath: location.pathname,
        wasOnNewChat: isNewChatPath(location.pathname),
        lastSidebarNavClick: { time: 0, chatId: null, isNewChatBtn: false },
        lastPromptSubmitTime: 0,
        syncTimer: null,
    };

    // =========================================================================
    // 1. 日志与基础工具
    // =========================================================================

    function log(...args) {
        if (state.settings.debug) {
            console.log('[GeminiExt]', ...args);
        }
    }

    function warn(...args) {
        console.warn('[GeminiExt]', ...args);
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function waitForCondition(fn, timeoutMs = 2500, intervalMs = 80) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const res = fn();
            if (res) return res;
            await sleep(intervalMs);
        }
        return null;
    }

    function createEl(tag, attrs = {}, children = []) {
        const el = document.createElement(tag);
        for (const [key, val] of Object.entries(attrs)) {
            if (key === 'className') el.className = val;
            else if (key === 'textContent') el.textContent = val;
            else if (key === 'style' && typeof val === 'object') Object.assign(el.style, val);
            else el.setAttribute(key, String(val));
        }
        for (const child of children) {
            if (child) el.appendChild(child);
        }
        return el;
    }

    function isElementVisible(el) {
        if (!el || !el.isConnected) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function showToast(message, type = 'info', duration = 3500) {
        let container = document.getElementById('gemini-ts-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'gemini-ts-toast-container';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        toast.className = `gemini-ts-toast gemini-ts-toast-${type}`;
        toast.textContent = message;
        container.appendChild(toast);

        requestAnimationFrame(() => toast.classList.add('show'));
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 250);
        }, duration);
    }

    function sendRuntimeMessage(msg) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage(msg, (res) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(res || { ok: true });
                });
            } catch (err) {
                resolve({ ok: false, error: err?.message || String(err) });
            }
        });
    }

    // =========================================================================
    // 2. 路由解析
    // =========================================================================

    function stripAccountPrefix(pathname) {
        return pathname.replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
    }

    function extractChatId(pathname) {
        const normalized = stripAccountPrefix(pathname).replace(/\/+$/, '');
        const appMatch = normalized.match(/^\/app\/([^/?#]+)$/);
        if (appMatch) return canonicalChatId(appMatch[1]);

        const gemMatch = normalized.match(/^\/gem\/[^/]+\/([^/?#]+)$/);
        return gemMatch ? canonicalChatId(gemMatch[1]) : null;
    }

    function isNewChatPath(pathname) {
        const normalized = stripAccountPrefix(pathname).replace(/\/+$/, '');
        return normalized === '' || normalized === '/' || normalized === '/app' || /^\/gem\/[^/]+$/.test(normalized);
    }

    // =========================================================================
    // 3. 侧边栏对话定位、标题提取与归档隐藏
    // =========================================================================

    function getSidebarRoot() {
        for (const sel of SELECTORS.sidebarPrimary) {
            const el = document.querySelector(sel);
            if (el && el.getBoundingClientRect().height > 200) {
                return el;
            }
        }
        const navCandidates = Array.from(document.querySelectorAll(SELECTORS.sidebarFallback));
        for (const el of navCandidates) {
            const rect = el.getBoundingClientRect();
            const text = el.textContent || '';
            if (
                rect.width >= 160 &&
                rect.width <= 480 &&
                rect.height > 300 &&
                (text.includes('发起新对话') || text.includes('New chat') || text.includes('全部'))
            ) {
                return el;
            }
        }
        return document.body;
    }

    function extractCleanTitle(convEl) {
        if (!convEl) return '';
        for (const sel of SELECTORS.conversationTitle) {
            const target = convEl.querySelector(sel);
            if (target?.textContent) {
                return target.textContent.replace(/\s+/g, ' ').trim();
            }
        }
        const clone = convEl.cloneNode(true);
        clone.querySelectorAll(SELECTORS.titleNoise).forEach((n) => n.remove());
        return (clone.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function isConversationCandidate(el) {
        if (!el?.isConnected) return false;
        const text = extractCleanTitle(el);
        return Boolean(text && !EXCLUDED_SIDEBAR_LABELS.has(text.toLowerCase()));
    }

    function getElementChatId(el) {
        if (!el) return null;
        const convId = el.getAttribute?.('data-conversation-id');
        if (convId) return canonicalChatId(convId);

        const href = el.getAttribute?.('href') || el.querySelector?.('a[href]')?.getAttribute('href') || '';
        if (href) {
            try {
                const parsed = extractChatId(new URL(href, location.origin).pathname);
                if (parsed) return parsed;
            } catch {
                // ignore
            }
        }

        const jslog = el.getAttribute?.('jslog') || '';
        const jslogMatch = jslog.match(/c_([0-9a-fA-F]{8,32})/);
        if (jslogMatch) return canonicalChatId(jslogMatch[1]);

        return null;
    }

    function getConversationListElements(sidebar = getSidebarRoot(), includeHidden = false) {
        return Array.from(sidebar.querySelectorAll(SELECTORS.conversationList)).filter((el) => {
            if (!includeHidden && !isElementVisible(el)) return false;
            return isConversationCandidate(el);
        });
    }

    function getRowAncestors(convEl) {
        const list = [];
        let cur = convEl;
        for (let i = 0; i < 5 && cur && cur !== document.body; i++) {
            const rect = cur.getBoundingClientRect();
            if (rect.height > 0 && rect.height <= 96) {
                list.push(cur);
            } else if (list.length > 0) {
                break;
            }
            cur = cur.parentElement;
        }
        return list.length > 0 ? list : [convEl];
    }

    function applyArchiveVisibilityToSidebar() {
        const sidebar = getSidebarRoot();
        if (!sidebar) return;
        const shouldHide = Boolean(state.settings.hideArchivedInSidebar);
        const items = getConversationListElements(sidebar, true);

        for (const el of items) {
            const id = getElementChatId(el);
            const row = el.closest('[role="listitem"], .conversation-items-container') || el;
            const isArchived = Boolean(id && state.archivedIds.has(id));
            if (shouldHide && isArchived) {
                row.classList.add('gemini-ext-archived-hidden');
            } else {
                row.classList.remove('gemini-ext-archived-hidden');
            }
        }
    }

    // =========================================================================
    // 4. 抓包 + DOM 对话同步（修复时间戳抓取 + 提取正文）
    // =========================================================================

    function cacheCapturedMeta(records) {
        for (const rec of records) {
            const id = canonicalChatId(rec.id);
            if (!id) continue;
            const prev = state.capturedMeta.get(id) || {};
            const next = {
                id,
                title: rec.title || prev.title || '',
                createdAt:
                    rec.createdAt && prev.createdAt
                        ? Math.min(rec.createdAt, prev.createdAt)
                        : rec.createdAt || prev.createdAt || null,
                updatedAt:
                    rec.updatedAt && prev.updatedAt
                        ? Math.max(rec.updatedAt, prev.updatedAt)
                        : rec.updatedAt || prev.updatedAt || null,
                timestampSource: rec.timestampSource || prev.timestampSource || 'api',
            };
            state.capturedMeta.set(id, next);
        }
    }

    function extractCurrentChatMessagesFromDom() {
        const turns = [];
        const turnNodes = document.querySelectorAll(
            'user-query, model-response, [data-message-author-role], .conversation-container'
        );

        if (turnNodes.length > 0) {
            for (const node of turnNodes) {
                const tag = node.tagName.toLowerCase();
                if (tag === 'user-query' || node.getAttribute('data-message-author-role') === 'user') {
                    const textEl = node.querySelector('.query-text, .user-query-text, [class*="query-text"]') || node;
                    const text = (textEl.innerText || textEl.textContent || '').trim();
                    if (text) turns.push({ role: 'user', content: text });
                } else if (tag === 'model-response' || node.getAttribute('data-message-author-role') === 'model') {
                    const thoughtEl = node.querySelector(
                        '.thoughts-content, [data-test-id="thought-process"], [class*="thought-content"]'
                    );
                    const thinking = thoughtEl ? (thoughtEl.innerText || thoughtEl.textContent || '').trim() : '';

                    const contentEl =
                        node.querySelector('.model-response-text, message-content, .markdown') || node;
                    let content = (contentEl.innerText || contentEl.textContent || '').trim();
                    if (thinking && content.startsWith(thinking)) {
                        content = content.slice(thinking.length).trim();
                    }
                    if (content || thinking) {
                        turns.push({ role: 'model', content, thinking });
                    }
                }
            }
        }

        // 去重相邻相同内容
        const deduped = [];
        for (const t of turns) {
            const last = deduped[deduped.length - 1];
            if (last && last.role === t.role && last.content === t.content) continue;
            deduped.push(t);
        }
        return deduped;
    }

    async function syncVisibleChatsToStorage() {
        const recordsById = new Map();
        const sidebar = getSidebarRoot();
        const items = getConversationListElements(sidebar, true);

        for (const el of items) {
            const id = getElementChatId(el);
            if (!id) continue;
            const title = extractCleanTitle(el);
            if (!title || PLACEHOLDER_TITLES.has(title.toLowerCase())) continue;

            const captured = state.capturedMeta.get(id);
            const titleParsedTs = parseTimestampFromTitle(title);
            const createdAt = captured?.createdAt || titleParsedTs || null;
            const updatedAt = captured?.updatedAt || titleParsedTs || null;

            recordsById.set(id, {
                id,
                title,
                url: `${location.origin}/app/${id}`,
                createdAt,
                updatedAt,
                timestampSource: captured?.createdAt ? captured.timestampSource : titleParsedTs ? 'title' : 'observed',
            });
        }

        // 同步当前正在浏览的对话正文与标题
        const currentId = extractChatId(location.pathname);
        if (currentId) {
            const messages = extractCurrentChatMessagesFromDom();
            const captured = state.capturedMeta.get(currentId);
            const existing = recordsById.get(currentId) || {
                id: currentId,
                title: captured?.title || '',
                url: `${location.origin}${location.pathname}`,
                createdAt: captured?.createdAt || null,
                updatedAt: captured?.updatedAt || null,
                timestampSource: captured?.createdAt ? captured.timestampSource : 'observed',
            };
            if (messages.length > 0) {
                existing.messages = messages;
                existing.messageCount = messages.length;
                if (!existing.title) {
                    const firstUser = messages.find((m) => m.role === 'user');
                    if (firstUser) {
                        existing.title = firstUser.content.slice(0, 48);
                    }
                }
            }
            recordsById.set(currentId, existing);
        }

        const records = Array.from(recordsById.values());
        if (records.length > 0) {
            await sendRuntimeMessage({ type: 'UPSERT_CHATS', records });
        }
    }

    function scheduleSync(delayMs = 900) {
        if (state.syncTimer) clearTimeout(state.syncTimer);
        state.syncTimer = setTimeout(() => {
            state.syncTimer = null;
            applyArchiveVisibilityToSidebar();
            syncVisibleChatsToStorage();
        }, delayMs);
    }

    function bindNetworkBridge() {
        window.addEventListener('message', (event) => {
            if (event.source !== window) return;
            const data = event.data;
            if (!data || data.source !== MESSAGE_CHANNEL || data.type !== 'NETWORK_PAYLOAD') return;

            const currentChatId = extractChatId(location.pathname) || '';
            const envelopes = parseBatchExecuteText(data.text);
            const extracted = [];

            for (const env of envelopes) {
                const records = extractRecordsFromPayload(env.data, currentChatId);
                if (records.length > 0) {
                    extracted.push(...records);
                }
            }

            if (extracted.length > 0) {
                cacheCapturedMeta(extracted);
                log('从网络响应提取到真实时间戳记录:', extracted.length);
                sendRuntimeMessage({ type: 'UPSERT_CHATS', records: extracted });
            }
        });
    }

    function scanInitialInlineScripts() {
        const initialRecords = extractFromInlineScripts(document);
        if (initialRecords.length > 0) {
            cacheCapturedMeta(initialRecords);
            log('从初始页面脚本提取到时间戳记录:', initialRecords.length);
            sendRuntimeMessage({ type: 'UPSERT_CHATS', records: initialRecords });
        }
    }

    // =========================================================================
    // 5. 官方 UI 重命名自动化流程
    // =========================================================================

    function findConversationByChatId(sidebar, chatId) {
        const canonical = canonicalChatId(chatId);
        const idPattern = new RegExp(`(?:^|/)(?:c_)?${escapeRegExp(canonical)}(?:$|[/?#])`);
        for (const link of sidebar.querySelectorAll('a[href]')) {
            if (idPattern.test(link.getAttribute('href') || '')) {
                return link;
            }
        }
        for (const el of sidebar.querySelectorAll(SELECTORS.conversationAttr)) {
            const convId = canonicalChatId(el.getAttribute('data-conversation-id') || '');
            const jslog = el.getAttribute('jslog') || '';
            if (convId === canonical || jslog.includes(canonical)) {
                return el;
            }
        }
        return null;
    }

    function findConversationElement(chatId, { allowFirstFallback = false, ignoreEl = null } = {}) {
        const sidebar = getSidebarRoot();
        if (chatId) {
            const exact = findConversationByChatId(sidebar, chatId);
            if (exact) return exact;
        }

        const isCompatibleWithTarget = (el) => {
            if (!el || el === ignoreEl) return false;
            if (!chatId) return true;
            const foundId = getElementChatId(el);
            return !foundId || foundId === canonicalChatId(chatId);
        };

        for (const sel of SELECTORS.activeConversation) {
            const el = sidebar.querySelector(sel);
            if (el && isConversationCandidate(el) && isCompatibleWithTarget(el)) {
                return el;
            }
        }

        const convList = getConversationListElements(sidebar);
        for (const el of convList) {
            if (!isCompatibleWithTarget(el)) continue;
            for (const node of [el, el.parentElement]) {
                if (!node) continue;
                const bg = window.getComputedStyle(node).backgroundColor;
                if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
                    return el;
                }
            }
        }

        if (allowFirstFallback && convList.length > 0 && isCompatibleWithTarget(convList[0])) {
            return convList[0];
        }
        return null;
    }

    function triggerHover(el) {
        if (!el) return;
        for (const type of ['pointerenter', 'pointerover', 'mouseenter', 'mouseover', 'mousemove']) {
            try {
                const isPointer = type.startsWith('pointer');
                const Ctor = isPointer && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
                el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true }));
            } catch {
                // ignore
            }
        }
    }

    async function ensureSidebarExpanded() {
        const sidebar = getSidebarRoot();
        if (sidebar && sidebar !== document.body && isElementVisible(sidebar)) {
            if (sidebar.getBoundingClientRect().width > 120) return false;
        }
        for (const sel of SELECTORS.sidebarToggle) {
            const btn = document.querySelector(sel);
            if (btn && isElementVisible(btn)) {
                btn.click();
                await sleep(350);
                return true;
            }
        }
        return false;
    }

    function findMoreMenuButton(rowAncestors) {
        for (const container of rowAncestors) {
            for (const sel of SELECTORS.moreButton) {
                const btn = container.querySelector(sel);
                if (btn) return btn;
            }
            for (const btn of container.querySelectorAll('button')) {
                const text = (btn.textContent || '').trim();
                const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
                const iconName =
                    btn.getAttribute('fonticon') ||
                    btn.querySelector('[fonticon]')?.getAttribute('fonticon') ||
                    btn.querySelector('[data-mat-icon-name]')?.getAttribute('data-mat-icon-name') ||
                    '';
                if (
                    text.includes('more_vert') ||
                    text.includes('more_horiz') ||
                    iconName === 'more_vert' ||
                    iconName === 'more_horiz' ||
                    aria.includes('more') ||
                    aria.includes('menu')
                ) {
                    return btn;
                }
            }
        }
        for (const container of rowAncestors) {
            const smallBtns = Array.from(container.querySelectorAll('button')).filter((b) => {
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.width <= 48 && r.height > 0 && r.height <= 48;
            });
            if (smallBtns.length > 0) return smallBtns[smallBtns.length - 1];
        }
        return null;
    }

    function getOpenMenuPanel() {
        return Array.from(document.querySelectorAll(SELECTORS.menuPanel)).find((p) => isElementVisible(p)) || null;
    }

    function findRenameMenuItem(menuPanel) {
        if (!menuPanel) return null;
        for (const item of menuPanel.querySelectorAll(SELECTORS.menuItem)) {
            const clone = item.cloneNode(true);
            clone.querySelectorAll(SELECTORS.menuItemNoise).forEach((n) => n.remove());
            const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
            if (/^(重命名|重新命名|修改名称|改名|Rename)$/i.test(text) || /重命名|Rename/i.test(text)) {
                return item;
            }
        }
        return null;
    }

    function findRenameInput(rowAncestors) {
        const overlays = Array.from(document.querySelectorAll(SELECTORS.dialogOverlay)).filter((d) =>
            isElementVisible(d)
        );
        for (const container of overlays) {
            const input = container.querySelector(SELECTORS.dialogInput);
            if (input && isElementVisible(input)) {
                return { input, dialog: container.closest(SELECTORS.dialogOverlay) || container };
            }
        }
        for (const row of rowAncestors) {
            const inlineInput = row.querySelector('input:not([type="hidden"]), textarea');
            if (inlineInput && isElementVisible(inlineInput)) {
                return { input: inlineInput, dialog: null };
            }
        }
        return null;
    }

    function setNativeInputValue(input, value) {
        input.focus();
        try {
            const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor?.set) descriptor.set.call(input, value);
            else input.value = value;
        } catch {
            input.value = value;
        }
        input.dispatchEvent(
            new InputEvent('input', {
                bubbles: true,
                cancelable: true,
                inputType: 'insertText',
                data: value,
            })
        );
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function findConfirmButton(dialog) {
        if (!dialog) return null;
        const explicit = dialog.querySelector('button[data-test-id="confirm-button"]');
        if (explicit && !explicit.disabled) return explicit;
        for (const btn of Array.from(dialog.querySelectorAll('button')).filter((b) => isElementVisible(b))) {
            const text = (btn.textContent || '').replace(/\s+/g, ' ').trim();
            if (/^(重命名|确定|确认|保存|完成|Rename|Save|Confirm|OK)$/i.test(text)) {
                return btn;
            }
        }
        return null;
    }

    async function resolveTimestampForChat(chatId) {
        if (state.settings.preferCapturedTime) {
            const localMeta = state.capturedMeta.get(canonicalChatId(chatId));
            if (localMeta?.createdAt) {
                return { ts: localMeta.createdAt, source: '捕获创建时刻' };
            }
            const storedChats = await ns.storage.getChatsMap();
            const stored = storedChats[canonicalChatId(chatId)];
            if (stored?.createdAt) {
                return { ts: stored.createdAt, source: '历史创建时刻' };
            }
        }
        return { ts: Date.now(), source: '当前时刻' };
    }

    async function renameConversationWithTimestamp(chatId, { manual = false, allowFirstFallback = false } = {}) {
        if (state.isRenaming) {
            if (manual) showToast('正在处理重命名，请稍候…', 'info');
            return { ok: false, reason: 'busy' };
        }
        if (!chatId) {
            if (manual) showToast('当前是空白新对话，请先发送消息后再补加。', 'warn');
            return { ok: false, reason: 'no_chat_id' };
        }

        state.isRenaming = true;
        try {
            await ensureSidebarExpanded();
            const convEl = findConversationElement(chatId, { allowFirstFallback });
            if (!convEl) {
                const msg = '未在左侧边栏找到当前对话，请展开侧边栏后重试。';
                showToast(manual ? msg : `自动加时间戳失败：${msg}`, 'error');
                return { ok: false, reason: 'not_found' };
            }

            const originalTitle = extractCleanTitle(convEl);
            if (!originalTitle || PLACEHOLDER_TITLES.has(originalTitle.toLowerCase())) {
                if (manual) showToast('对话标题尚未生成，请稍等几秒后再试。', 'warn');
                return { ok: false, reason: 'placeholder_title' };
            }

            if (hasTimestampPrefix(originalTitle, state.settings)) {
                await markChatProcessed(chatId);
                state.processedIds.add(canonicalChatId(chatId));
                if (manual) showToast(`当前标题已包含时间戳：${originalTitle}`, 'info');
                return { ok: true, skipped: true };
            }

            const { ts, source } = await resolveTimestampForChat(chatId);
            const tpl = ns.timestamp.getActiveTemplate(state.settings);
            const newTitle = `${formatTimestamp(ts, tpl)}${originalTitle}`;
            const rowAncestors = getRowAncestors(convEl);

            convEl.scrollIntoView({ block: 'nearest' });
            rowAncestors.forEach(triggerHover);
            await sleep(160);

            const moreBtn = await waitForCondition(() => findMoreMenuButton(rowAncestors), 1500, 70);
            if (!moreBtn) {
                showToast('未找到该对话的“更多(⋮)”操作按钮。', 'error');
                return { ok: false, reason: 'no_more_btn' };
            }

            moreBtn.click();
            const menuPanel = await waitForCondition(getOpenMenuPanel, 2200, 50);
            if (!menuPanel) {
                showToast('未能打开对话操作菜单。', 'error');
                return { ok: false, reason: 'no_menu' };
            }

            const renameItem = findRenameMenuItem(menuPanel);
            if (!renameItem) {
                document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                showToast('菜单中未找到“重命名 / Rename”选项。', 'error');
                return { ok: false, reason: 'no_rename_item' };
            }

            renameItem.click();
            const inputCtx = await waitForCondition(() => findRenameInput(rowAncestors), 2200, 50);
            if (!inputCtx) {
                showToast('未能打开重命名输入框。', 'error');
                return { ok: false, reason: 'no_input' };
            }

            setNativeInputValue(inputCtx.input, newTitle);
            await sleep(150);

            const confirmBtn = findConfirmButton(inputCtx.dialog);
            if (confirmBtn && !confirmBtn.disabled) {
                confirmBtn.click();
            } else {
                inputCtx.input.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
                );
                inputCtx.input.dispatchEvent(
                    new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
                );
            }

            if (inputCtx.dialog) {
                await waitForCondition(() => !isElementVisible(inputCtx.dialog), 2200, 80);
            }

            await markChatProcessed(chatId);
            state.processedIds.add(canonicalChatId(chatId));
            scheduleSync(400);
            showToast(`已重命名（${source}）：${newTitle}`, 'success', 3600);
            return { ok: true, newTitle };
        } catch (err) {
            warn('重命名失败:', err);
            showToast(`添加时间戳失败：${err.message || '未知错误'}`, 'error');
            return { ok: false, reason: 'exception' };
        } finally {
            state.isRenaming = false;
        }
    }

    // =========================================================================
    // 6. 新对话监控与 SPA 路由监听
    // =========================================================================

    function cancelActiveWatch() {
        if (state.activeWatchTask) {
            state.activeWatchTask.cancelled = true;
            state.activeWatchTask = null;
        }
    }

    async function watchAndAutoRenameNewChat(chatId) {
        cancelActiveWatch();
        const task = { chatId, cancelled: false };
        state.activeWatchTask = task;

        const previousTopEl = getConversationListElements()[0] || null;
        const previousTopId = getElementChatId(previousTopEl);
        const ignoreEl = previousTopEl && previousTopId !== chatId ? previousTopEl : null;

        const startTime = Date.now();
        let lastSeenTitle = '';
        let lastChangeTime = 0;

        while (!task.cancelled && Date.now() - startTime < TITLE_WATCH_TIMEOUT_MS) {
            if (!state.settings.enabled) return;
            if (extractChatId(location.pathname) !== chatId) return;

            const convEl = findConversationElement(chatId, { allowFirstFallback: true, ignoreEl });
            if (convEl) {
                const title = extractCleanTitle(convEl);
                const isValidTitle = title && !PLACEHOLDER_TITLES.has(title.toLowerCase());
                if (isValidTitle) {
                    if (hasTimestampPrefix(title, state.settings)) {
                        await markChatProcessed(chatId);
                        state.processedIds.add(chatId);
                        return;
                    }
                    if (title !== lastSeenTitle) {
                        lastSeenTitle = title;
                        lastChangeTime = Date.now();
                    } else if (Date.now() - lastChangeTime >= Number(state.settings.stabilizeDelayMs || 2500)) {
                        await renameConversationWithTimestamp(chatId, {
                            manual: false,
                            allowFirstFallback: true,
                        });
                        return;
                    }
                }
            }
            await sleep(TITLE_POLL_INTERVAL_MS);
        }
    }

    function handleRouteChange(nextPath) {
        if (nextPath === state.currentPath) return;
        state.currentPath = nextPath;

        const nextChatId = extractChatId(nextPath);
        const nextIsNewChat = isNewChatPath(nextPath);
        scheduleSync(1200);

        if (nextIsNewChat) {
            cancelActiveWatch();
            state.wasOnNewChat = true;
            state.lastSidebarNavClick = { time: 0, chatId: null, isNewChatBtn: false };
            return;
        }

        if (nextChatId && state.settings.enabled) {
            const { time, chatId, isNewChatBtn } = state.lastSidebarNavClick;
            const clickedExisting =
                !isNewChatBtn && Date.now() - time < 1800 && (!chatId || chatId === nextChatId);
            const recentlySubmitted = Date.now() - state.lastPromptSubmitTime < 15000;

            if (
                (state.wasOnNewChat || recentlySubmitted) &&
                !clickedExisting &&
                !state.processedIds.has(nextChatId)
            ) {
                state.wasOnNewChat = false;
                watchAndAutoRenameNewChat(nextChatId);
                return;
            }
        }

        state.wasOnNewChat = false;
    }

    // =========================================================================
    // 7. 悬浮快捷条 & 消息通信
    // =========================================================================

    function syncFloatingBar() {
        let wrap = document.getElementById('gemini-ts-floating-wrap');
        if (!state.settings.showFloatingButton) {
            if (wrap) wrap.remove();
            return;
        }
        if (wrap) return;

        const renameBtn = createEl('button', {
            type: 'button',
            title: '给当前对话补加时间戳 (Alt+Shift+T)',
            textContent: '🕒 补加时间戳',
        });
        renameBtn.addEventListener('click', () => {
            renameConversationWithTimestamp(extractChatId(location.pathname), { manual: true });
        });

        const archiveBtn = createEl('button', {
            type: 'button',
            title: '归档/取消归档当前对话',
            textContent: '📦 归档',
        });
        archiveBtn.addEventListener('click', async () => {
            const chatId = extractChatId(location.pathname);
            if (!chatId) {
                showToast('请先打开一个对话再归档。', 'warn');
                return;
            }
            const nextArchived = !state.archivedIds.has(chatId);
            await sendRuntimeMessage({ type: 'SET_ARCHIVED', ids: [chatId], archived: nextArchived });
            if (nextArchived) state.archivedIds.add(chatId);
            else state.archivedIds.delete(chatId);
            applyArchiveVisibilityToSidebar();
            showToast(nextArchived ? '已归档当前对话（可在管理面板恢复）' : '已取消归档', 'success');
        });

        const managerBtn = createEl('button', {
            type: 'button',
            title: '打开对话管理、搜索与导出中心 (Alt+Shift+M)',
            textContent: '📋 管理面板',
        });
        managerBtn.addEventListener('click', () => {
            syncVisibleChatsToStorage().then(() => {
                sendRuntimeMessage({ type: 'OPEN_DASHBOARD' });
            });
        });

        wrap = createEl('div', { id: 'gemini-ts-floating-wrap' }, [renameBtn, archiveBtn, managerBtn]);
        document.body.appendChild(wrap);
    }

    function bindUiAndRouteTrackers() {
        document.addEventListener(
            'pointerdown',
            (e) => {
                const sidebar = getSidebarRoot();
                if (!sidebar || !sidebar.contains(e.target)) return;
                const item = e.target.closest('a[href], [data-test-id="conversation"], [role="listitem"], button');
                if (!item) return;

                const text = (item.textContent || '').trim();
                const isNewChatBtn = text.includes('发起新对话') || /new chat/i.test(text);
                const clickedId = getElementChatId(item);
                state.lastSidebarNavClick = { time: Date.now(), chatId: clickedId, isNewChatBtn };
            },
            true
        );

        document.addEventListener(
            'keydown',
            (e) => {
                if (e.altKey && e.shiftKey && e.code === 'KeyT') {
                    e.preventDefault();
                    renameConversationWithTimestamp(extractChatId(location.pathname), { manual: true });
                    return;
                }
                if (e.altKey && e.shiftKey && e.code === 'KeyM') {
                    e.preventDefault();
                    syncVisibleChatsToStorage().then(() => sendRuntimeMessage({ type: 'OPEN_DASHBOARD' }));
                    return;
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                    const target = e.target;
                    if (
                        target &&
                        (target.getAttribute?.('contenteditable') === 'true' ||
                            target.tagName === 'TEXTAREA' ||
                            target.closest?.('rich-textarea, [role="textbox"]'))
                    ) {
                        state.lastPromptSubmitTime = Date.now();
                        scheduleSync(3500);
                    }
                }
            },
            true
        );

        document.addEventListener(
            'click',
            (e) => {
                const btn = e.target.closest?.('button');
                if (!btn) return;
                const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
                if (aria.includes('发送') || aria.includes('send') || btn.classList.contains('send-button')) {
                    state.lastPromptSubmitTime = Date.now();
                    scheduleSync(3500);
                }
            },
            true
        );

        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigatesuccess', () => handleRouteChange(location.pathname));
        }
        window.addEventListener('popstate', () => handleRouteChange(location.pathname));
        setInterval(() => handleRouteChange(location.pathname), ROUTE_POLL_INTERVAL_MS);

        const observer = new MutationObserver(() => {
            scheduleSync(1000);
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function bindExtensionMessages() {
        chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
            if (!msg || typeof msg !== 'object') return false;
            if (msg.type === 'TRIGGER_RENAME_CURRENT') {
                renameConversationWithTimestamp(extractChatId(location.pathname), { manual: true }).then(sendResponse);
                return true;
            }
            if (msg.type === 'SYNC_NOW') {
                syncVisibleChatsToStorage().then(() => sendResponse({ ok: true }));
                return true;
            }
            return false;
        });

        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            if (changes[STORAGE_KEYS.SETTINGS]) {
                state.settings = { ...ns.DEFAULT_SETTINGS, ...(changes[STORAGE_KEYS.SETTINGS].newValue || {}) };
                syncFloatingBar();
                applyArchiveVisibilityToSidebar();
            }
            if (changes[STORAGE_KEYS.ARCHIVED_IDS]) {
                const list = changes[STORAGE_KEYS.ARCHIVED_IDS].newValue || [];
                state.archivedIds = new Set(list.map(canonicalChatId));
                applyArchiveVisibilityToSidebar();
            }
        });
    }

    // =========================================================================
    // 8. 初始化
    // =========================================================================

    async function init() {
        bindNetworkBridge();
        bindExtensionMessages();
        bindUiAndRouteTrackers();

        const [settings, processed, archived] = await Promise.all([
            getSettings(),
            getProcessedIds(),
            getArchivedIds(),
        ]);
        state.settings = settings;
        state.processedIds = new Set(processed.map(canonicalChatId));
        state.archivedIds = new Set(archived.map(canonicalChatId));

        syncFloatingBar();
        scanInitialInlineScripts();
        scheduleSync(800);
        log('Gemini 扩展内容脚本已初始化', { currentPath: state.currentPath });
    }

    init();
})();
