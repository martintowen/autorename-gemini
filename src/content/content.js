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
        formatTag,
        hasTimestamp,
        stripTimestamp,
        stripTimestampAndTags,
        parseTitleMeta,
        buildFormattedTitle,
        parseTimestampFromTitle,
    } = ns.timestamp;
    const {
        canonicalChatId,
        getSettings,
        getProcessedIds,
        markChatProcessed,
        getChatsMap,
        getRpcTemplate,
        saveRpcTemplate,
    } = ns.storage;
    const { parseBatchExecuteText, extractRecordsFromPayload, extractFromInlineScripts } = ns.parser;

    const state = {
        settings: { ...ns.DEFAULT_SETTINGS },
        processedIds: new Set(),
        capturedMeta: new Map(), // chatId -> { createdAt, updatedAt, title, timestampSource }
        rpcTemplate: null,
        pendingRpcRequests: new Map(),
        rpcSeq: 0,
        isRenaming: false,
        batchState: {
            running: false,
            cancelled: false,
            jobId: '',
        },
        activeWatchTask: null,
        currentPath: location.pathname,
        routeChangedAt: 0,
        wasOnNewChat: isNewChatPath(location.pathname),
        lastSidebarNavClick: { time: 0, chatId: null, isNewChatBtn: false },
        lastPromptSubmitTime: 0,
        syncTimer: null,
        syncFirstQueuedAt: 0,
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

    function nextFrame() {
        return new Promise((resolve) => requestAnimationFrame(resolve));
    }

    function waitForCondition(fn, timeoutMs = 2000, intervalMs = 20) {
        const immediate = fn();
        if (immediate) return Promise.resolve(immediate);

        return new Promise((resolve) => {
            let settled = false;
            let observer = null;
            let timer = null;
            const deadline = Date.now() + timeoutMs;

            const cleanup = (result) => {
                if (settled) return;
                settled = true;
                if (observer) observer.disconnect();
                if (timer) clearInterval(timer);
                resolve(result);
            };

            const check = () => {
                try {
                    const res = fn();
                    if (res) {
                        cleanup(res);
                        return;
                    }
                } catch {
                    // ignore
                }
                if (Date.now() >= deadline) {
                    cleanup(null);
                }
            };

            if (document.body) {
                observer = new MutationObserver(check);
                observer.observe(document.body, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ['disabled', 'aria-hidden', 'style', 'class'],
                });
            }
            timer = setInterval(check, intervalMs);
        });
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
    // 3. 侧边栏对话定位与标题提取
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

    function findSidebarScrollContainer(sidebar) {
        const candidates = [
            sidebar.querySelector('[class*="overflow"], [class*="scroll"], mat-nav-list, .conversations-container'),
            ...Array.from(sidebar.querySelectorAll('div, nav, ul')),
        ].filter(Boolean);
        for (const el of candidates) {
            const style = window.getComputedStyle(el);
            if (
                (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                el.scrollHeight > el.clientHeight + 40
            ) {
                return el;
            }
        }
        return null;
    }

    // =========================================================================
    // 4. 抓包 + DOM 对话同步（修复时间戳抓取 + 无刷新完整提取正文）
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

    function readCleanElementText(el) {
        if (!el) return '';
        const inner = (el.innerText || '').trim();
        if (inner) return inner;
        const clone = el.cloneNode(true);
        clone.querySelectorAll('button, mat-icon, .mat-icon, svg, [aria-hidden="true"]').forEach((n) => n.remove());
        return (clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractCurrentChatMessagesFromDom() {
        const turns = [];
        let turnNodes = Array.from(document.querySelectorAll('user-query, model-response'));
        if (turnNodes.length === 0) {
            turnNodes = Array.from(document.querySelectorAll('[data-message-author-role]')).filter(
                (el) => !el.parentElement?.closest('[data-message-author-role]')
            );
        }

        for (const node of turnNodes) {
            const tag = node.tagName.toLowerCase();
            const roleAttr = node.getAttribute('data-message-author-role');

            if (tag === 'user-query' || roleAttr === 'user') {
                const queryEls = Array.from(
                    node.querySelectorAll('.query-text, .user-query-text, [class*="query-text"]')
                ).filter((el) => !el.parentElement?.closest('.query-text, .user-query-text'));
                let text = '';
                if (queryEls.length > 0) {
                    text = queryEls.map(readCleanElementText).filter(Boolean).join('\n');
                } else {
                    text = readCleanElementText(node);
                }
                if (text) turns.push({ role: 'user', content: text });
            } else if (tag === 'model-response' || roleAttr === 'model') {
                const thoughtEl = node.querySelector(
                    '.thoughts-content, [data-test-id="thought-process"], model-thoughts, [class*="thought-content"]'
                );
                const thinking = thoughtEl ? readCleanElementText(thoughtEl) : '';

                // 排除思考区内部元素，避免把思维链误当作正文
                const candidateEls = Array.from(
                    node.querySelectorAll('.model-response-text, message-content, .markdown')
                ).filter((el) => {
                    if (
                        el.closest('.thoughts-content, [data-test-id="thought-process"], model-thoughts, [class*="thought-content"]')
                    ) {
                        return false;
                    }
                    const parentMatch = el.parentElement?.closest('.model-response-text, message-content, .markdown');
                    return !parentMatch || !node.contains(parentMatch);
                });

                let content = '';
                if (candidateEls.length > 0) {
                    content = candidateEls.map(readCleanElementText).filter(Boolean).join('\n\n');
                } else {
                    const clone = node.cloneNode(true);
                    clone
                        .querySelectorAll(
                            '.thoughts-content, [data-test-id="thought-process"], model-thoughts, [class*="thought-content"], button, mat-icon, svg'
                        )
                        .forEach((n) => n.remove());
                    content = (clone.textContent || '').trim();
                }

                if (thinking && content.startsWith(thinking)) {
                    content = content.slice(thinking.length).trim();
                }
                if (content || thinking) {
                    turns.push({ role: 'model', content, thinking });
                }
            }
        }

        const deduped = [];
        for (const t of turns) {
            const last = deduped[deduped.length - 1];
            if (last && last.role === t.role && last.content === t.content && last.thinking === t.thinking) {
                continue;
            }
            deduped.push(t);
        }
        return deduped;
    }

    function isMainChatLoading() {
        const spinners = document.querySelectorAll(
            'main [role="progressbar"], main mat-spinner, main .loading-spinner, main [aria-busy="true"]'
        );
        for (const s of spinners) {
            if (isElementVisible(s)) return true;
        }
        return false;
    }

    async function syncVisibleChatsToStorage({ forceMessages = false } = {}) {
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

        // 同步当前正在浏览的对话正文与标题（防 SPA 刚切换时的瞬态错位）
        const currentId = extractChatId(location.pathname);
        const routeSettled = Date.now() - state.routeChangedAt >= 450 || forceMessages;
        if (currentId && routeSettled && !isMainChatLoading()) {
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
                if (forceMessages) existing.forceMessages = true;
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

    function scheduleSync(delayMs = 700) {
        const now = Date.now();
        if (!state.syncFirstQueuedAt) {
            state.syncFirstQueuedAt = now;
        }
        // 防止页面持续发生微动画/流式更新时防抖被无限推迟
        const elapsed = now - state.syncFirstQueuedAt;
        if (elapsed >= 1600) {
            if (state.syncTimer) {
                clearTimeout(state.syncTimer);
                state.syncTimer = null;
            }
            state.syncFirstQueuedAt = 0;
            syncVisibleChatsToStorage();
            return;
        }

        if (state.syncTimer) clearTimeout(state.syncTimer);
        state.syncTimer = setTimeout(() => {
            state.syncTimer = null;
            state.syncFirstQueuedAt = 0;
            syncVisibleChatsToStorage();
        }, delayMs);
    }

    function postPageBridge(type, payload = {}) {
        try {
            window.postMessage({ source: MESSAGE_CHANNEL, type, ...payload }, '*');
        } catch {
            // ignore
        }
    }

    function execRpcRenameOnPage(chatId, newTitle, timeoutMs = 8000) {
        if (!state.rpcTemplate?.rpcId) {
            return Promise.resolve({ ok: false, reason: 'bad_template', shouldFallback: true });
        }
        const requestId = `rpc_${++state.rpcSeq}_${Date.now()}`;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                state.pendingRpcRequests.delete(requestId);
                resolve({ ok: false, reason: 'timeout', shouldFallback: true });
            }, timeoutMs);

            state.pendingRpcRequests.set(requestId, {
                resolve: (res) => {
                    clearTimeout(timer);
                    resolve(res);
                },
            });

            postPageBridge('EXEC_RENAME_RPC', {
                requestId,
                chatId: canonicalChatId(chatId),
                newTitle,
                template: state.rpcTemplate,
            });
        });
    }

    function bindNetworkBridge() {
        window.addEventListener('message', (event) => {
            if (event.source !== window) return;
            const data = event.data;
            if (!data || data.source !== MESSAGE_CHANNEL) return;

            if (data.type === 'LEARNED_RENAME_RPC' && data.template?.rpcId) {
                state.rpcTemplate = data.template;
                saveRpcTemplate(data.template);
                log('已学习并缓存重命名 RPC 模板:', data.template.rpcId);
                return;
            }

            if (data.type === 'EXEC_RENAME_RPC_RESULT' && data.requestId) {
                const pending = state.pendingRpcRequests.get(data.requestId);
                if (pending) {
                    state.pendingRpcRequests.delete(data.requestId);
                    pending.resolve(data);
                }
                return;
            }

            if (data.type !== 'NETWORK_PAYLOAD') return;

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
            if (currentChatId && envelopes.length > 0) {
                scheduleSync(600);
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
    // 5. 官方 UI 重命名自动化流程（支持前缀/后缀、自定义标签、撤回与批量）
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

    async function findConversationWithScroll(chatId, maxScrollSteps = 8) {
        const sidebar = getSidebarRoot();
        let el = findConversationByChatId(sidebar, chatId);
        if (el) return el;

        const scroller = findSidebarScrollContainer(sidebar);
        if (!scroller) return null;

        const origTop = scroller.scrollTop;
        for (let step = 0; step < maxScrollSteps; step++) {
            scroller.scrollTop += Math.max(260, Math.floor(scroller.clientHeight * 0.8));
            await sleep(260);
            el = findConversationByChatId(sidebar, chatId);
            if (el) return el;
            if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) break;
        }
        scroller.scrollTop = origTop;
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

    async function resolveTimestampForChat(chatId, chatsMap = null) {
        if (state.settings.preferCapturedTime) {
            const canonical = canonicalChatId(chatId);
            const localMeta = state.capturedMeta.get(canonical);
            if (localMeta?.createdAt) {
                return { ts: localMeta.createdAt, source: '捕获创建时刻' };
            }
            const storedChats = chatsMap || (await getChatsMap());
            const stored = storedChats[canonical];
            if (stored?.createdAt) {
                return { ts: stored.createdAt, source: '历史创建时刻' };
            }
        }
        return { ts: Date.now(), source: '当前时刻' };
    }

    function updateSidebarTitleDom(convEl, newTitle) {
        if (!convEl || !convEl.isConnected || !newTitle) return;
        for (const sel of SELECTORS.conversationTitle) {
            const target = convEl.querySelector(sel);
            if (target) {
                // 若存在纯文本叶子节点则优先修改该节点，避免误删内部图标/结构
                const leaf = Array.from(target.querySelectorAll('*')).find(
                    (el) => el.children.length === 0 && (el.textContent || '').trim().length > 0
                );
                if (leaf) leaf.textContent = newTitle;
                else target.textContent = newTitle;
                return;
            }
        }
    }

    function buildSidebarElementsMap() {
        const map = new Map();
        const items = getConversationListElements(getSidebarRoot(), true);
        for (const el of items) {
            const id = getElementChatId(el);
            if (id && !map.has(id)) {
                map.set(id, el);
            }
        }
        return map;
    }

    async function collectMissingSidebarElements(sidebarMap, targetIds, maxScrollSteps = 12) {
        const missing = new Set(targetIds.filter((id) => !sidebarMap.has(id)));
        if (missing.size === 0) return sidebarMap;

        const sidebar = getSidebarRoot();
        const scroller = findSidebarScrollContainer(sidebar);
        if (!scroller) return sidebarMap;

        const origTop = scroller.scrollTop;
        for (let step = 0; step < maxScrollSteps && missing.size > 0; step++) {
            scroller.scrollTop += Math.max(260, Math.floor(scroller.clientHeight * 0.85));
            await sleep(160);
            for (const el of getConversationListElements(sidebar, true)) {
                const id = getElementChatId(el);
                if (id && !sidebarMap.has(id)) {
                    sidebarMap.set(id, el);
                    missing.delete(id);
                }
            }
            if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) break;
        }
        if (missing.size > 0) {
            scroller.scrollTop = origTop;
        }
        return sidebarMap;
    }

    async function performUiRename(convEl, newTitle) {
        const rowAncestors = getRowAncestors(convEl);

        convEl.scrollIntoView({ block: 'nearest' });
        rowAncestors.forEach(triggerHover);
        await nextFrame();

        const moreBtn = await waitForCondition(() => findMoreMenuButton(rowAncestors), 1400, 20);
        if (!moreBtn) {
            return { ok: false, reason: 'no_more_btn', message: '未找到该对话的“更多(⋮)”操作按钮。' };
        }

        moreBtn.click();
        const menuPanel = await waitForCondition(getOpenMenuPanel, 1800, 20);
        if (!menuPanel) {
            return { ok: false, reason: 'no_menu', message: '未能打开对话操作菜单。' };
        }

        const renameItem = findRenameMenuItem(menuPanel);
        if (!renameItem) {
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return { ok: false, reason: 'no_rename_item', message: '菜单中未找到“重命名 / Rename”选项。' };
        }

        renameItem.click();
        const inputCtx = await waitForCondition(() => findRenameInput(rowAncestors), 1800, 20);
        if (!inputCtx) {
            return { ok: false, reason: 'no_input', message: '未能打开重命名输入框。' };
        }

        setNativeInputValue(inputCtx.input, newTitle);

        let confirmBtn = null;
        if (inputCtx.dialog) {
            confirmBtn = await waitForCondition(() => {
                const btn = findConfirmButton(inputCtx.dialog);
                return btn && !btn.disabled ? btn : null;
            }, 500, 15);
        } else {
            await sleep(30);
            confirmBtn = findConfirmButton(inputCtx.dialog);
        }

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
            await waitForCondition(() => !isElementVisible(inputCtx.dialog), 2000, 20);
        } else {
            await sleep(60);
        }

        return { ok: true };
    }

    async function executeRenameForChat(
        chatId,
        convEl,
        newTitle,
        { allowScrollSearch = false, forceUi = false, allowUi = true, sidebarMap = null } = {}
    ) {
        const canonical = canonicalChatId(chatId);

        if (!forceUi && state.rpcTemplate?.rpcId) {
            const rpcRes = await execRpcRenameOnPage(canonical, newTitle);
            if (rpcRes.ok) {
                if (convEl) updateSidebarTitleDom(convEl, newTitle);
                return { ok: true, method: 'rpc' };
            }
            if (
                rpcRes.reason === 'rpc_error' ||
                rpcRes.reason === 'bad_template' ||
                rpcRes.reason === 'unexpected_response'
            ) {
                state.rpcTemplate = null;
                saveRpcTemplate(null);
            }
            if (!rpcRes.shouldFallback) {
                return { ok: false, reason: rpcRes.reason, message: '重命名请求被限流，请稍后再试。' };
            }
            if (!allowUi) {
                return { ok: false, reason: 'needs_ui_fallback', needsUiFallback: true };
            }
        } else if (!allowUi) {
            return { ok: false, reason: 'needs_ui_fallback', needsUiFallback: true };
        }

        await ensureSidebarExpanded();
        let targetEl = convEl || sidebarMap?.get(canonical) || findConversationElement(canonical, { allowFirstFallback: false });
        if (!targetEl && allowScrollSearch) {
            targetEl = await findConversationWithScroll(canonical);
        }
        if (!targetEl) {
            return {
                ok: false,
                reason: 'not_found',
                message: '未在左侧边栏找到对应对话，请展开或滚动侧边栏后重试。',
            };
        }

        postPageBridge('SET_RENAME_HINT', { chatId: canonical, newTitle });
        try {
            const uiRes = await performUiRename(targetEl, newTitle);
            return uiRes.ok ? { ...uiRes, method: 'ui' } : uiRes;
        } finally {
            postPageBridge('CLEAR_RENAME_HINT');
        }
    }

    function resolveTargetChatContext(
        chatId,
        { allowFirstFallback = false, allowScrollSearch = false, sidebarMap = null, chatsMap = null } = {}
    ) {
        const canonical = canonicalChatId(chatId);
        let convEl = sidebarMap?.get(canonical) || findConversationElement(canonical, { allowFirstFallback });
        let title = convEl ? extractCleanTitle(convEl) : '';
        if (!title && chatsMap?.[canonical]?.title) {
            title = chatsMap[canonical].title;
        }
        if (!title && state.capturedMeta.get(canonical)?.title) {
            title = state.capturedMeta.get(canonical).title;
        }
        return { canonical, convEl, title, allowScrollSearch };
    }

    async function persistRenameOutcome(record, { markProcessed = false, unmarkProcessed = false }, batchContext = null) {
        const id = record.id;
        if (markProcessed) {
            state.processedIds.add(id);
        } else if (unmarkProcessed) {
            state.processedIds.delete(id);
        }

        if (batchContext) {
            const prev = batchContext.chatsMap[id] || {};
            batchContext.chatsMap[id] = { ...prev, ...record };
            const prevPending = batchContext.pendingUpserts.get(id) || {};
            batchContext.pendingUpserts.set(id, { ...prevPending, ...record });
            if (markProcessed) {
                batchContext.pendingProcessed.add(id);
                batchContext.pendingUnprocessed.delete(id);
            } else if (unmarkProcessed) {
                batchContext.pendingUnprocessed.add(id);
                batchContext.pendingProcessed.delete(id);
            }
            return;
        }

        if (markProcessed) {
            await markChatProcessed(id);
        } else if (unmarkProcessed) {
            await sendRuntimeMessage({ type: 'UNMARK_PROCESSED', ids: [id] });
        }
        await sendRuntimeMessage({ type: 'UPSERT_CHATS', records: [record] });
        scheduleSync(400);
    }

    async function renameConversationWithTimestamp(
        chatId,
        {
            manual = false,
            allowFirstFallback = false,
            tag = undefined,
            position = undefined,
            forceReapply = false,
            allowScrollSearch = false,
            batchContext = null,
            sidebarMap = null,
            allowUi = true,
        } = {}
    ) {
        if (!batchContext && state.isRenaming) {
            if (manual) showToast('正在处理重命名，请稍候…', 'info');
            return { ok: false, reason: 'busy' };
        }
        if (!chatId) {
            if (manual) showToast('当前是空白新对话，请先发送消息后再补加。', 'warn');
            return { ok: false, reason: 'no_chat_id' };
        }

        const manageLock = !batchContext;
        if (manageLock) state.isRenaming = true;
        try {
            const chatsMap = batchContext?.chatsMap || (await getChatsMap());
            let { canonical, convEl, title: originalTitle } = resolveTargetChatContext(chatId, {
                allowFirstFallback,
                allowScrollSearch,
                sidebarMap,
                chatsMap,
            });

            if (!convEl && !originalTitle && allowUi) {
                await ensureSidebarExpanded();
                convEl = findConversationElement(canonical, { allowFirstFallback });
                if (!convEl && allowScrollSearch) {
                    convEl = await findConversationWithScroll(canonical);
                }
                if (convEl) {
                    originalTitle = extractCleanTitle(convEl);
                }
            }

            if (!originalTitle && !convEl) {
                const msg = '未在左侧边栏找到对应对话，请展开或滚动侧边栏后重试。';
                if (manual) showToast(msg, 'error');
                return { ok: false, reason: 'not_found' };
            }
            if (!originalTitle || PLACEHOLDER_TITLES.has(originalTitle.toLowerCase())) {
                if (manual) showToast('对话标题尚未生成，请稍等几秒后再试。', 'warn');
                return { ok: false, reason: 'placeholder_title' };
            }

            const alreadyHasTs = hasTimestamp(originalTitle, state.settings);
            if (alreadyHasTs && !forceReapply) {
                state.processedIds.add(canonical);
                if (batchContext) {
                    batchContext.pendingProcessed.add(canonical);
                } else {
                    await markChatProcessed(canonical);
                }
                if (manual) showToast(`当前标题已包含时间戳：${originalTitle}`, 'info');
                return { ok: true, skipped: true };
            }

            const { ts, source } = await resolveTimestampForChat(canonical, chatsMap);
            const isLocalTagMode = state.settings.tagSyncMode === 'local_only';
            const cleanExplicitTag = tag !== undefined ? String(tag || '').trim() : undefined;

            const newTitle = buildFormattedTitle({
                rawTitle: originalTitle,
                timestampMs: ts,
                settings: state.settings,
                tag: isLocalTagMode ? '' : cleanExplicitTag,
                position,
                includeTimestamp: true,
                preserveExistingTags: isLocalTagMode ? true : cleanExplicitTag === undefined,
            });

            if (newTitle === originalTitle) {
                return { ok: true, skipped: true };
            }

            const res = await executeRenameForChat(canonical, convEl, newTitle, {
                allowScrollSearch,
                allowUi,
                sidebarMap,
            });
            if (!res.ok) {
                if (manual && res.message) showToast(res.message, 'error');
                return res;
            }

            const record = {
                id: canonical,
                title: newTitle,
                lastRename: { before: originalTitle, after: newTitle, at: Date.now() },
            };
            if (isLocalTagMode) {
                const desiredLocalTag =
                    cleanExplicitTag !== undefined ? cleanExplicitTag : String(state.settings.defaultTag || '').trim();
                if (desiredLocalTag && chatsMap[canonical]?.localTags === undefined) {
                    record.localTags = [desiredLocalTag];
                }
            } else if (cleanExplicitTag !== undefined) {
                record.localTags = null;
            }

            await persistRenameOutcome(record, { markProcessed: true }, batchContext);
            if (manual) showToast(`已重命名（${source}）：${newTitle}`, 'success', 3600);
            return { ok: true, newTitle, method: res.method };
        } catch (err) {
            warn('重命名失败:', err);
            if (manual) showToast(`添加时间戳失败：${err.message || '未知错误'}`, 'error');
            return { ok: false, reason: 'exception' };
        } finally {
            if (manageLock) state.isRenaming = false;
        }
    }

    async function removeTimestampFromChat(
        chatId,
        {
            manual = false,
            alsoRemoveTags = false,
            allowScrollSearch = false,
            batchContext = null,
            sidebarMap = null,
            allowUi = true,
        } = {}
    ) {
        if (!batchContext && state.isRenaming) {
            if (manual) showToast('正在处理重命名，请稍候…', 'info');
            return { ok: false, reason: 'busy' };
        }
        if (!chatId) {
            if (manual) showToast('请先打开一个对话再移除时间戳。', 'warn');
            return { ok: false, reason: 'no_chat_id' };
        }

        const manageLock = !batchContext;
        if (manageLock) state.isRenaming = true;
        try {
            const chatsMap = batchContext?.chatsMap || (await getChatsMap());
            let { canonical, convEl, title: currentTitle } = resolveTargetChatContext(chatId, {
                allowFirstFallback: false,
                allowScrollSearch,
                sidebarMap,
                chatsMap,
            });

            if (!convEl && !currentTitle && allowUi) {
                await ensureSidebarExpanded();
                convEl = findConversationElement(canonical, { allowFirstFallback: false });
                if (!convEl && allowScrollSearch) {
                    convEl = await findConversationWithScroll(canonical);
                }
                if (convEl) {
                    currentTitle = extractCleanTitle(convEl);
                }
            }

            if (!convEl && !currentTitle) {
                if (manual) showToast('未在左侧边栏找到对应对话。', 'error');
                return { ok: false, reason: 'not_found' };
            }
            if (!currentTitle) return { ok: false, reason: 'empty_title' };

            const stored = chatsMap[canonical];
            let nextTitle = alsoRemoveTags
                ? stripTimestampAndTags(currentTitle, state.settings)
                : stripTimestamp(currentTitle, state.settings);

            // 若精确撤回刚添加的命名且未改动过标题，则恢复 lastRename.before
            if (
                stored?.lastRename?.after === currentTitle &&
                stored?.lastRename?.before &&
                !hasTimestamp(stored.lastRename.before, state.settings)
            ) {
                const beforeMeta = parseTitleMeta(stored.lastRename.before, state.settings);
                if (alsoRemoveTags) {
                    nextTitle = beforeMeta.cleanTitle || stored.lastRename.before;
                } else if (!hasTimestamp(currentTitle, state.settings)) {
                    nextTitle = stored.lastRename.before;
                }
            }

            if (!nextTitle || nextTitle === currentTitle) {
                if (manual) showToast('当前标题未检测到可移除的时间戳。', 'info');
                return { ok: true, skipped: true };
            }

            const res = await executeRenameForChat(canonical, convEl, nextTitle, {
                allowScrollSearch,
                allowUi,
                sidebarMap,
            });
            if (!res.ok) {
                if (manual && res.message) showToast(res.message, 'error');
                return res;
            }

            const record = { id: canonical, title: nextTitle, lastRename: null };
            if (alsoRemoveTags) {
                record.localTags = null;
            }
            await persistRenameOutcome(record, { unmarkProcessed: true }, batchContext);
            if (manual) showToast(`已移除时间戳：${nextTitle}`, 'success');
            return { ok: true, newTitle: nextTitle, method: res.method };
        } catch (err) {
            warn('移除时间戳失败:', err);
            if (manual) showToast(`移除时间戳失败：${err.message || '未知错误'}`, 'error');
            return { ok: false, reason: 'exception' };
        } finally {
            if (manageLock) state.isRenaming = false;
        }
    }

    async function setChatTagOnPage(
        chatId,
        {
            tag = '',
            position = undefined,
            manual = false,
            allowScrollSearch = false,
            batchContext = null,
            sidebarMap = null,
            allowUi = true,
        } = {}
    ) {
        if (!batchContext && state.isRenaming) return { ok: false, reason: 'busy' };
        if (!chatId) return { ok: false, reason: 'no_chat_id' };

        const canonical = canonicalChatId(chatId);
        const cleanTag = String(tag || '').trim();

        // 选项 C：仅本地标签模式，直接写本地记录，无需修改 Gemini 标题
        if (state.settings.tagSyncMode === 'local_only') {
            const nextLocalTags = cleanTag ? [cleanTag] : [];
            await persistRenameOutcome({ id: canonical, localTags: nextLocalTags }, {}, batchContext);
            if (manual) {
                showToast(cleanTag ? `已本地标记「${cleanTag}」` : '已清除本地标签', 'success');
            }
            return { ok: true, method: 'local' };
        }

        const manageLock = !batchContext;
        if (manageLock) state.isRenaming = true;
        try {
            const chatsMap = batchContext?.chatsMap || (await getChatsMap());
            let { convEl, title: currentTitle } = resolveTargetChatContext(canonical, {
                allowFirstFallback: false,
                allowScrollSearch,
                sidebarMap,
                chatsMap,
            });

            if (!convEl && !currentTitle && allowUi) {
                await ensureSidebarExpanded();
                convEl = findConversationElement(canonical, { allowFirstFallback: false });
                if (!convEl && allowScrollSearch) {
                    convEl = await findConversationWithScroll(canonical);
                }
                if (convEl) {
                    currentTitle = extractCleanTitle(convEl);
                }
            }

            if (!convEl && !currentTitle) {
                if (manual) showToast('未在左侧边栏找到对应对话。', 'error');
                return { ok: false, reason: 'not_found' };
            }

            const meta = parseTitleMeta(currentTitle, state.settings);
            const pos = position || state.settings.position || 'prefix';
            const tagPart = cleanTag ? formatTag(cleanTag, state.settings.tagStyle) : '';

            let nextTitle = '';
            if (meta.hasTimestamp) {
                // 保留原有时间戳字符串，仅替换/移除标签与调整位置
                const badges = [meta.timestampText, tagPart].filter(Boolean).join(' ').trim();
                nextTitle = pos === 'suffix' ? `${meta.cleanTitle} ${badges}` : `${badges} ${meta.cleanTitle}`;
            } else {
                nextTitle = tagPart
                    ? pos === 'suffix'
                        ? `${meta.cleanTitle} ${tagPart}`
                        : `${tagPart} ${meta.cleanTitle}`
                    : meta.cleanTitle;
            }
            nextTitle = nextTitle.replace(/\s+/g, ' ').trim();

            if (!nextTitle || nextTitle === currentTitle) {
                return { ok: true, skipped: true };
            }

            const res = await executeRenameForChat(canonical, convEl, nextTitle, {
                allowScrollSearch,
                allowUi,
                sidebarMap,
            });
            if (!res.ok) {
                if (manual && res.message) showToast(res.message, 'error');
                return res;
            }

            await persistRenameOutcome({ id: canonical, title: nextTitle, localTags: null }, {}, batchContext);
            if (manual) showToast(`已更新标签：${nextTitle}`, 'success');
            return { ok: true, newTitle: nextTitle, method: res.method };
        } catch (err) {
            warn('设置标签失败:', err);
            return { ok: false, reason: 'exception' };
        } finally {
            if (manageLock) state.isRenaming = false;
        }
    }

    function emitBatchProgress(payload) {
        sendRuntimeMessage({ type: 'BATCH_PROGRESS', ...payload });
    }

    async function hydrateChatsFromSidebar(chatIds, jobId) {
        const total = chatIds.length;
        let succeeded = 0;
        let failed = 0;
        const originalPath = location.pathname;

        await ensureSidebarExpanded();

        for (let i = 0; i < total; i++) {
            if (state.batchState.cancelled) break;
            const chatId = canonicalChatId(chatIds[i]);
            emitBatchProgress({
                jobId,
                action: 'hydrate',
                current: i + 1,
                total,
                succeeded,
                failed,
                done: false,
                currentChatId: chatId,
            });

            let convEl = findConversationElement(chatId, { allowFirstFallback: false });
            if (!convEl) convEl = await findConversationWithScroll(chatId);

            if (!convEl) {
                failed++;
                continue;
            }

            convEl.scrollIntoView({ block: 'nearest' });
            convEl.click();

            const entered = await waitForCondition(() => extractChatId(location.pathname) === chatId, 3500, 80);
            if (!entered) {
                failed++;
                continue;
            }

            // 等待对话正文加载完成并稳定
            await sleep(550);
            await waitForCondition(() => !isMainChatLoading() && extractCurrentChatMessagesFromDom().length > 0, 7000, 150);
            await sleep(450);

            const messages = extractCurrentChatMessagesFromDom();
            if (messages.length > 0) {
                const title = extractCleanTitle(convEl);
                await sendRuntimeMessage({
                    type: 'UPSERT_CHATS',
                    records: [
                        {
                            id: chatId,
                            title: title || undefined,
                            messages,
                            messageCount: messages.length,
                            forceMessages: true,
                        },
                    ],
                });
                succeeded++;
            } else {
                failed++;
            }
        }

        // 尽量切回原对话
        const origId = extractChatId(originalPath);
        if (origId && extractChatId(location.pathname) !== origId) {
            const origEl = findConversationByChatId(getSidebarRoot(), origId);
            if (origEl) origEl.click();
        }

        const cancelled = state.batchState.cancelled;
        emitBatchProgress({
            jobId,
            action: 'hydrate',
            current: total,
            total,
            succeeded,
            failed,
            cancelled,
            done: true,
        });
        showToast(
            cancelled ? `已停止同步正文（完成 ${succeeded}/${total}）` : `正文补全完成：成功 ${succeeded} 条`,
            cancelled ? 'warn' : 'success'
        );
        return { ok: true, succeeded, failed, total, cancelled };
    }

    async function flushBatchContext(batchContext) {
        if (!batchContext) return;
        const processed = Array.from(batchContext.pendingProcessed);
        const unprocessed = Array.from(batchContext.pendingUnprocessed);
        const upserts = Array.from(batchContext.pendingUpserts.values());

        batchContext.pendingProcessed.clear();
        batchContext.pendingUnprocessed.clear();
        batchContext.pendingUpserts.clear();

        if (processed.length > 0) {
            await sendRuntimeMessage({ type: 'MARK_PROCESSED', ids: processed });
        }
        if (unprocessed.length > 0) {
            await sendRuntimeMessage({ type: 'UNMARK_PROCESSED', ids: unprocessed });
        }
        if (upserts.length > 0) {
            await sendRuntimeMessage({ type: 'UPSERT_CHATS', records: upserts });
        }
    }

    async function runBatchOperation({
        action,
        chatIds = [],
        scope = 'selected',
        tag = undefined,
        position = undefined,
        alsoRemoveTags = false,
        forceReapply = false,
        jobId = `job_${Date.now()}`,
    }) {
        if (state.batchState.running || state.isRenaming) {
            showToast('已有批量任务正在运行，请稍候或先停止。', 'warn');
            return { ok: false, reason: 'batch_busy' };
        }

        state.batchState = { running: true, cancelled: false, jobId };
        let batchContext = null;
        try {
            let targets = Array.from(new Set((chatIds || []).map(canonicalChatId).filter(Boolean)));

            if (scope === 'untimestamped') {
                await ensureSidebarExpanded();
                const items = getConversationListElements(getSidebarRoot(), true);
                targets = [];
                for (const el of items) {
                    const id = getElementChatId(el);
                    const title = extractCleanTitle(el);
                    if (id && title && !PLACEHOLDER_TITLES.has(title.toLowerCase()) && !hasTimestamp(title, state.settings)) {
                        targets.push(id);
                    }
                }
            }

            if (targets.length === 0) {
                emitBatchProgress({ jobId, action, current: 0, total: 0, succeeded: 0, failed: 0, skipped: 0, done: true });
                showToast('没有需要处理的对话。', 'info');
                return { ok: true, total: 0, succeeded: 0, failed: 0, skipped: 0 };
            }

            if (action === 'hydrate') {
                return await hydrateChatsFromSidebar(targets, jobId);
            }

            const chatsMap = await getChatsMap();
            batchContext = {
                chatsMap,
                pendingUpserts: new Map(),
                pendingProcessed: new Set(),
                pendingUnprocessed: new Set(),
            };

            const sidebarMap = buildSidebarElementsMap();
            const isLocalTagOnly = action === 'set_tag' && state.settings.tagSyncMode === 'local_only';

            if (!isLocalTagOnly) {
                const needDomScan =
                    !state.rpcTemplate?.rpcId ||
                    targets.some((id) => !sidebarMap.has(id) && !chatsMap[id]?.title && !state.capturedMeta.get(id)?.title);
                if (needDomScan) {
                    await ensureSidebarExpanded();
                    await collectMissingSidebarElements(sidebarMap, targets);
                }
                // 按侧边栏 DOM 顺序优先排列，减少滚动跳跃
                const domIndex = new Map();
                let idx = 0;
                for (const id of sidebarMap.keys()) {
                    domIndex.set(id, idx++);
                }
                targets.sort((a, b) => {
                    const ia = domIndex.has(a) ? domIndex.get(a) : Number.MAX_SAFE_INTEGER;
                    const ib = domIndex.has(b) ? domIndex.get(b) : Number.MAX_SAFE_INTEGER;
                    return ia - ib;
                });
            }

            let succeeded = 0;
            let skipped = 0;
            let failed = 0;
            let completed = 0;
            const total = targets.length;
            let lastProgressAt = 0;

            const reportProgress = (currentChatId, force = false) => {
                const now = Date.now();
                if (!force && now - lastProgressAt < 80 && completed < total) return;
                lastProgressAt = now;
                emitBatchProgress({
                    jobId,
                    action,
                    current: Math.min(total, completed),
                    total,
                    succeeded,
                    skipped,
                    failed,
                    done: false,
                    currentChatId,
                });
            };

            const runOne = async (id, { allowUi, allowScrollSearch }) => {
                if (action === 'add_timestamp') {
                    return renameConversationWithTimestamp(id, {
                        manual: false,
                        tag,
                        position,
                        forceReapply,
                        allowScrollSearch,
                        batchContext,
                        sidebarMap,
                        allowUi,
                    });
                }
                if (action === 'remove_timestamp') {
                    return removeTimestampFromChat(id, {
                        manual: false,
                        alsoRemoveTags,
                        allowScrollSearch,
                        batchContext,
                        sidebarMap,
                        allowUi,
                    });
                }
                if (action === 'set_tag') {
                    return setChatTagOnPage(id, {
                        tag,
                        position,
                        manual: false,
                        allowScrollSearch,
                        batchContext,
                        sidebarMap,
                        allowUi,
                    });
                }
                return { ok: false, reason: 'unknown_action' };
            };

            const recordResult = (res, id) => {
                completed++;
                if (res?.ok && res.skipped) skipped++;
                else if (res?.ok) succeeded++;
                else failed++;
                reportProgress(id);
            };

            if (isLocalTagOnly) {
                for (let i = 0; i < total; i++) {
                    if (state.batchState.cancelled) break;
                    const id = targets[i];
                    const res = await runOne(id, { allowUi: false, allowScrollSearch: false });
                    recordResult(res, id);
                }
            } else {
                let cursor = 0;

                // 若尚未学习到 RPC 模板，先串行跑前几条直到通过 UI 学习成功
                while (cursor < total && !state.batchState.cancelled && !state.rpcTemplate?.rpcId) {
                    const id = targets[cursor++];
                    const res = await runOne(id, { allowUi: true, allowScrollSearch: true });
                    recordResult(res, id);
                    if (cursor < total && !state.rpcTemplate?.rpcId) {
                        await sleep(30);
                    }
                }

                // 若已有 RPC 模板且还有剩余条目，先用第 1 条探测模板是否仍有效（无效则自动 UI 重学）
                if (cursor < total && !state.batchState.cancelled && state.rpcTemplate?.rpcId) {
                    const probeId = targets[cursor++];
                    const probeRes = await runOne(probeId, { allowUi: true, allowScrollSearch: true });
                    recordResult(probeRes, probeId);
                }

                // 剩余条目走并发 RPC 通道，RPC 失败的进入 UI 兜底队列串行处理
                const uiFallbackIds = [];
                if (cursor < total && !state.batchState.cancelled) {
                    if (state.rpcTemplate?.rpcId) {
                        const RPC_CONCURRENCY = 4;
                        const remaining = targets.slice(cursor);
                        let nextIdx = 0;

                        const worker = async () => {
                            while (!state.batchState.cancelled) {
                                const myIdx = nextIdx++;
                                if (myIdx >= remaining.length) return;
                                const id = remaining[myIdx];
                                const res = await runOne(id, { allowUi: false, allowScrollSearch: false });
                                if (res?.needsUiFallback) {
                                    uiFallbackIds.push(id);
                                } else {
                                    recordResult(res, id);
                                }
                            }
                        };

                        const workerCount = Math.min(RPC_CONCURRENCY, remaining.length);
                        await Promise.all(Array.from({ length: workerCount }, () => worker()));
                    } else {
                        for (; cursor < total && !state.batchState.cancelled; cursor++) {
                            uiFallbackIds.push(targets[cursor]);
                        }
                    }
                }

                if (uiFallbackIds.length > 0 && !state.batchState.cancelled) {
                    await ensureSidebarExpanded();
                    await collectMissingSidebarElements(sidebarMap, uiFallbackIds);
                    for (const id of uiFallbackIds) {
                        if (state.batchState.cancelled) break;
                        const res = await runOne(id, { allowUi: true, allowScrollSearch: true });
                        recordResult(res, id);
                        await sleep(30);
                    }
                }
            }

            await flushBatchContext(batchContext);

            const cancelled = state.batchState.cancelled;
            scheduleSync(500);
            emitBatchProgress({
                jobId,
                action,
                current: total,
                total,
                succeeded,
                skipped,
                failed,
                cancelled,
                done: true,
            });
            showToast(
                `${cancelled ? '已停止批量操作' : '批量操作完成'}：成功 ${succeeded}，跳过 ${skipped}，未找到/失败 ${failed}`,
                failed > 0 && succeeded === 0 ? 'warn' : 'success',
                4200
            );
            return { ok: true, total, succeeded, skipped, failed, cancelled };
        } finally {
            await flushBatchContext(batchContext);
            state.batchState.running = false;
            state.batchState.cancelled = false;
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
                    if (hasTimestamp(title, state.settings)) {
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
        state.routeChangedAt = Date.now();

        const nextChatId = extractChatId(nextPath);
        const nextIsNewChat = isNewChatPath(nextPath);

        // 路由切换后分阶段同步，避免在 DOM 刚切换/流式加载中漏抓正文
        scheduleSync(700);
        setTimeout(() => syncVisibleChatsToStorage(), 1800);
        setTimeout(() => syncVisibleChatsToStorage(), 4000);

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

        const removeBtn = createEl('button', {
            type: 'button',
            title: '撤回或移除当前对话已添加的时间戳',
            textContent: '↩️ 移除时间戳',
        });
        removeBtn.addEventListener('click', () => {
            removeTimestampFromChat(extractChatId(location.pathname), { manual: true, alsoRemoveTags: false });
        });

        const managerBtn = createEl('button', {
            type: 'button',
            title: '打开对话管理、标签分类与导出中心 (Alt+Shift+M)',
            textContent: '📋 管理面板',
        });
        managerBtn.addEventListener('click', () => {
            syncVisibleChatsToStorage({ forceMessages: true }).then(() => {
                sendRuntimeMessage({ type: 'OPEN_DASHBOARD' });
            });
        });

        wrap = createEl('div', { id: 'gemini-ts-floating-wrap' }, [renameBtn, removeBtn, managerBtn]);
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
                    syncVisibleChatsToStorage({ forceMessages: true }).then(() =>
                        sendRuntimeMessage({ type: 'OPEN_DASHBOARD' })
                    );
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
                        scheduleSync(2500);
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
                    scheduleSync(2500);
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
            scheduleSync(700);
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
            if (msg.type === 'TRIGGER_REMOVE_CURRENT') {
                removeTimestampFromChat(extractChatId(location.pathname), {
                    manual: true,
                    alsoRemoveTags: Boolean(msg.alsoRemoveTags),
                }).then(sendResponse);
                return true;
            }
            if (msg.type === 'SYNC_NOW') {
                syncVisibleChatsToStorage({ forceMessages: true }).then(() => sendResponse({ ok: true }));
                return true;
            }
            if (msg.type === 'BATCH_OPERATION') {
                runBatchOperation(msg).then(sendResponse);
                return true;
            }
            if (msg.type === 'CANCEL_BATCH') {
                state.batchState.cancelled = true;
                sendResponse({ ok: true });
                return false;
            }
            return false;
        });

        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            if (changes[STORAGE_KEYS.SETTINGS]) {
                state.settings = { ...ns.DEFAULT_SETTINGS, ...(changes[STORAGE_KEYS.SETTINGS].newValue || {}) };
                syncFloatingBar();
            }
            if (changes[STORAGE_KEYS.PROCESSED_IDS]) {
                const list = changes[STORAGE_KEYS.PROCESSED_IDS].newValue || [];
                state.processedIds = new Set(list.map(canonicalChatId));
            }
            if (changes[STORAGE_KEYS.RPC_TEMPLATE]) {
                state.rpcTemplate = changes[STORAGE_KEYS.RPC_TEMPLATE].newValue || null;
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

        const [settings, processed, rpcTemplate] = await Promise.all([
            getSettings(),
            getProcessedIds(),
            getRpcTemplate(),
        ]);
        state.settings = settings;
        state.processedIds = new Set(processed.map(canonicalChatId));
        state.rpcTemplate = rpcTemplate;

        syncFloatingBar();
        scanInitialInlineScripts();
        scheduleSync(700);
        log('Gemini 扩展内容脚本已初始化', { currentPath: state.currentPath });
    }

    init();
})();
