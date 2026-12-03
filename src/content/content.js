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
        formatTimestamp,
        getActiveTemplate,
        extractTagsFromTitle,
        hasTimestamp,
        stripTimestamp,
        stripTimestampAndTags,
        parseTitleMeta,
        buildFormattedTitle,
        buildDisplayTitleFromRecord,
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
        getListRpcTemplate,
        saveListRpcTemplate,
        getDetailRpcTemplate,
        saveDetailRpcTemplate,
    } = ns.storage;
    const {
        parseBatchExecuteText,
        extractRecordsFromPayload,
        extractFromInlineScripts,
        extractMessagesFromDetailPayload,
    } = ns.parser;

    const state = {
        settings: { ...ns.DEFAULT_SETTINGS },
        processedIds: new Set(),
        capturedMeta: new Map(), // chatId -> { createdAt, updatedAt, title, timestampSource }
        rpcTemplate: null,
        listRpcTemplate: null,
        detailRpcTemplate: null,
        lastObservedListCursor: null,
        lastObservedListAt: 0,
        pendingRpcRequests: new Map(),
        rpcSeq: 0,
        consecutiveRpcFailures: 0,
        optimisticTitles: new Map(), // chatId -> { title, expiresAt }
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
        lastMenuContextChatId: null,
        lastPendingDelete: null, // { chatId, at }
        lastPromptSubmitTime: 0,
        lastPromptSubmitChatId: null,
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
        return null;
    }

    function isSidebarExpanded(sidebar = getSidebarRoot()) {
        if (!sidebar || !isElementVisible(sidebar)) return false;
        const rect = sidebar.getBoundingClientRect();
        return rect.width > 120 && rect.height > 200;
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

    function extractCurrentPageHeaderTitle() {
        const sidebar = getSidebarRoot();
        const headerSelectors = [
            'conversation-actions [data-test-id="conversation-title"]',
            'top-bar-actions [data-test-id="conversation-title"]',
            'header [data-test-id="conversation-title"]',
            'main [data-test-id="conversation-title"]',
            'conversation-actions .conversation-title',
            'top-bar-actions .conversation-title',
        ];
        for (const sel of headerSelectors) {
            const el = document.querySelector(sel);
            if (el && (!sidebar || !sidebar.contains(el)) && isElementVisible(el)) {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (txt && !PLACEHOLDER_TITLES.has(txt.toLowerCase())) {
                    return txt;
                }
            }
        }
        const docTitle = String(document.title || '').trim();
        const stripped = docTitle
            .replace(/^(?:Google\s+)?Gemini\s*[-–—|:]\s*/i, '')
            .replace(/\s*[-–—|:]\s*(?:Google\s+)?Gemini$/i, '')
            .trim();
        if (
            stripped &&
            !/^(?:Google\s+)?Gemini$/i.test(stripped) &&
            !PLACEHOLDER_TITLES.has(stripped.toLowerCase())
        ) {
            return stripped;
        }
        return '';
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

        const ancestor = el.closest?.('[data-conversation-id], [jslog]');
        if (ancestor && ancestor !== el) {
            const nestedConvs = ancestor.querySelectorAll('[data-test-id="conversation"], a[href*="/app/"]');
            if (nestedConvs.length <= 1) {
                const ancId = ancestor.getAttribute('data-conversation-id');
                if (ancId) return canonicalChatId(ancId);
                const ancJslog = ancestor.getAttribute('jslog') || '';
                const ancMatch = ancJslog.match(/c_([0-9a-fA-F]{8,32})/);
                if (ancMatch) return canonicalChatId(ancMatch[1]);
            }
        }

        return null;
    }

    function getConversationListElements(sidebar = getSidebarRoot(), includeHidden = false) {
        if (!sidebar) return [];
        const raw = Array.from(sidebar.querySelectorAll(SELECTORS.conversationList));
        const seenIds = new Set();
        const out = [];
        for (const el of raw) {
            if (!includeHidden && !isElementVisible(el)) continue;
            // 排除包含多个子对话项的外层容器节点，避免多个对话抓成第一条的标题
            const nestedPrimary = el.querySelectorAll('[data-test-id="conversation"], a[href*="/app/"]');
            if (nestedPrimary.length > 1) continue;
            if (!isConversationCandidate(el)) continue;
            const id = getElementChatId(el);
            if (id) {
                if (seenIds.has(id)) continue;
                seenIds.add(id);
            }
            out.push(el);
        }
        return out;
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

    function isScrollableOverflow(style) {
        return style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay';
    }

    function findSidebarScrollContainer(sidebar) {
        if (!sidebar) return null;

        // 1. 优先从真实对话列表项向上溯源，兼容 <infinite-scroller> 等任意自定义标签
        const convItems = getConversationListElements(sidebar, true);
        let fallbackOverflowEl = null;
        if (convItems.length > 0) {
            let cur = convItems[0].parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const style = window.getComputedStyle(cur);
                if (isScrollableOverflow(style)) {
                    if (cur.scrollHeight > cur.clientHeight + 4) {
                        return cur;
                    }
                    if (!fallbackOverflowEl) fallbackOverflowEl = cur;
                }
                cur = cur.parentElement;
            }
            cur = convItems[0].parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                if (cur.scrollHeight > cur.clientHeight + 4 && cur.clientHeight > 120) {
                    return cur;
                }
                cur = cur.parentElement;
            }
        }

        // 2. 扫描侧边栏内部所有节点（不限 div/nav/ul）
        const candidates = [
            ...Array.from(
                sidebar.querySelectorAll(
                    'infinite-scroller, [class*="scroller"], [class*="overflow"], [class*="scroll"], mat-nav-list, .conversations-container'
                )
            ),
            sidebar,
            ...Array.from(sidebar.querySelectorAll('*')),
        ].filter(Boolean);

        const seen = new Set();
        for (const el of candidates) {
            if (seen.has(el)) continue;
            seen.add(el);
            const style = window.getComputedStyle(el);
            if (isScrollableOverflow(style) && el.scrollHeight > el.clientHeight + 4) {
                return el;
            }
            if (!fallbackOverflowEl && isScrollableOverflow(style)) {
                fallbackOverflowEl = el;
            }
        }
        return fallbackOverflowEl;
    }

    function dispatchScrollEvents(scroller, targetEl = null) {
        if (scroller) {
            try {
                scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
                scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 360, bubbles: true, cancelable: true }));
            } catch {
                // ignore
            }
        }
        if (targetEl) {
            try {
                targetEl.scrollIntoView({ block: 'end' });
                targetEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 360, bubbles: true, cancelable: true }));
            } catch {
                // ignore
            }
        }
    }

    // =========================================================================
    // 4. 抓包 + DOM 对话同步（修复时间戳抓取 + Markdown 还原 + 删除同步）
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
        const clone = el.cloneNode(true);
        clone.querySelectorAll('button, mat-icon, .mat-icon, svg, [aria-hidden="true"]').forEach((n) => n.remove());
        const text = (clone.innerText || clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
        if (text) return text;
        return (el.innerText || el.textContent || '').trim();
    }

    const MD_SKIP_SELECTOR =
        'button, mat-icon, .mat-icon, .google-symbols, .material-symbols-outlined, svg, [aria-hidden="true"], .code-block-decoration, .buttons, .table-footer';

    function shouldSkipMarkdownNode(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        if (el.matches(MD_SKIP_SELECTOR)) return true;
        // 跳过 KaTeX 辅助读屏节点，保留 annotation 或 data-math
        if (el.classList?.contains('katex-html')) return true;
        return false;
    }

    function extractCodeBlockMarkdown(el) {
        const wrapper = el.closest?.('code-block, .code-block') || el;
        const langEl = wrapper.querySelector('.code-block-decoration span, .code-block-decoration, [class*="language-"]');
        let lang = '';
        if (langEl) {
            const cls = String(langEl.className || '');
            const clsMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/);
            if (clsMatch) {
                lang = clsMatch[1];
            } else if (langEl.closest('.code-block-decoration')) {
                const rawLang = (langEl.textContent || '').trim().split(/\s+/)[0] || '';
                if (/^[a-zA-Z0-9_+#.-]{1,20}$/.test(rawLang) && !/^(copy|复制|code)$/i.test(rawLang)) {
                    lang = rawLang.toLowerCase();
                }
            }
        }
        const codeEl = el.querySelector('pre code, pre, code') || el;
        const rawCode = (codeEl.textContent || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
        const fence = rawCode.includes('```') ? '````' : '```';
        return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    }

    function extractTableMarkdown(tableEl) {
        const rows = Array.from(tableEl.querySelectorAll('tr'));
        if (rows.length === 0) return '';
        const matrix = rows.map((tr) =>
            Array.from(tr.querySelectorAll('th, td')).map((cell) =>
                serializeChildrenToMarkdown(cell, 0).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim()
            )
        );
        const colCount = Math.max(...matrix.map((r) => r.length), 1);
        const normalizeRow = (r) => {
            const padded = [...r];
            while (padded.length < colCount) padded.push('');
            return `| ${padded.join(' | ')} |`;
        };
        const header = normalizeRow(matrix[0]);
        const divider = `| ${Array(colCount).fill('---').join(' | ')} |`;
        const body = matrix.slice(1).map(normalizeRow);
        return `\n\n${[header, divider, ...body].join('\n')}\n\n`;
    }

    function serializeNodeToMarkdown(node, listDepth = 0) {
        if (!node) return '';
        if (node.nodeType === Node.TEXT_NODE) {
            return node.nodeValue || '';
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return '';

        const el = node;
        if (shouldSkipMarkdownNode(el)) return '';

        const tag = el.tagName.toLowerCase();

        // MathJax / KaTeX / data-math
        const dataMath = el.getAttribute('data-math');
        if (dataMath) {
            const isBlock = el.classList.contains('math-block') || tag === 'div';
            return isBlock ? `\n\n$$\n${dataMath.trim()}\n$$\n\n` : `$${dataMath.trim()}$`;
        }
        if (tag === 'annotation' && el.getAttribute('encoding') === 'application/x-tex') {
            return (el.textContent || '').trim();
        }
        if (el.classList.contains('katex-display')) {
            const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
            if (tex) return `\n\n$$\n${tex}\n$$\n\n`;
        }
        if (el.classList.contains('katex')) {
            const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
            if (tex) return `$${tex}$`;
        }

        if (tag === 'code-block' || tag === 'pre' || el.classList?.contains('code-block')) {
            return extractCodeBlockMarkdown(el);
        }

        if (tag === 'br') return '\n';
        if (tag === 'hr') return '\n\n---\n\n';

        if (/^h[1-6]$/.test(tag)) {
            const level = Number(tag[1]);
            const content = serializeChildrenToMarkdown(el, listDepth).replace(/\s*\n+\s*/g, ' ').trim();
            return content ? `\n\n${'#'.repeat(level)} ${content}\n\n` : '';
        }

        if (tag === 'strong' || tag === 'b') {
            return wrapInlineMarkdown(serializeChildrenToMarkdown(el, listDepth), '**');
        }

        if (tag === 'em' || tag === 'i') {
            return wrapInlineMarkdown(serializeChildrenToMarkdown(el, listDepth), '*');
        }

        if (tag === 'del' || tag === 's') {
            return wrapInlineMarkdown(serializeChildrenToMarkdown(el, listDepth), '~~');
        }

        if (tag === 'span') {
            const inner = serializeChildrenToMarkdown(el, listDepth);
            const fw = el.style?.fontWeight || '';
            const fs = el.style?.fontStyle || '';
            const td = el.style?.textDecorationLine || el.style?.textDecoration || '';
            let out = inner;
            if (fw === 'bold' || Number(fw) >= 600) {
                out = wrapInlineMarkdown(out, '**');
            }
            if (fs === 'italic') {
                out = wrapInlineMarkdown(out, '*');
            }
            if (td.includes('line-through')) {
                out = wrapInlineMarkdown(out, '~~');
            }
            return out;
        }

        if (tag === 'code') {
            const raw = el.textContent || '';
            if (!raw) return '';
            return raw.includes('`') ? `\`\` ${raw} \`\`` : `\`${raw}\``;
        }

        if (tag === 'a') {
            const href = el.getAttribute('href') || '';
            const label = serializeChildrenToMarkdown(el, listDepth).replace(/\s+/g, ' ').trim();
            if (!label) return '';
            if (href && /^(https?:\/\/|mailto:)/i.test(href)) {
                return `[${label}](${href})`;
            }
            return label;
        }

        if (tag === 'blockquote') {
            const inner = serializeChildrenToMarkdown(el, listDepth).trim();
            if (!inner) return '';
            const quoted = inner
                .split('\n')
                .map((l) => `> ${l}`)
                .join('\n');
            return `\n\n${quoted}\n\n`;
        }

        if (tag === 'ul' || tag === 'ol') {
            const indent = '  '.repeat(listDepth);
            const items = Array.from(el.children).filter((c) => c.tagName?.toLowerCase() === 'li');
            const startAttr = Number(el.getAttribute('start')) || 1;
            const lines = [];
            items.forEach((li, idx) => {
                const bullet = tag === 'ol' ? `${startAttr + idx}. ` : '- ';
                const text = serializeChildrenToMarkdown(li, listDepth + 1)
                    .replace(/^\n+|\n+$/g, '')
                    .replace(/\n{2,}/g, `\n${indent}  `);
                if (text) {
                    lines.push(`${indent}${bullet}${text}`);
                }
            });
            const joined = lines.join('\n');
            return listDepth === 0 ? `\n\n${joined}\n\n` : `\n${joined}`;
        }

        if (tag === 'li') {
            return serializeChildrenToMarkdown(el, listDepth);
        }

        if (tag === 'table') {
            return extractTableMarkdown(el);
        }

        const inner = serializeChildrenToMarkdown(el, listDepth);
        if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
            const trimmed = inner.trim();
            if (!trimmed) return '';
            // 若内部已经由块级子元素分隔，不额外加过多空行
            return `\n\n${trimmed}\n\n`;
        }

        return inner;
    }

    function wrapInlineMarkdown(raw, marker) {
        const str = String(raw || '');
        const match = str.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!match || !match[2]) return str;
        const inner = match[2];
        if (inner.includes('\n\n')) {
            const wrapped = inner
                .split(/\n{2,}/)
                .map((part) => (part.trim() ? `${marker}${part.trim()}${marker}` : ''))
                .filter(Boolean)
                .join('\n\n');
            return `${match[1]}${wrapped}${match[3]}`;
        }
        return `${match[1]}${marker}${inner.replace(/\n+/g, ' ')}${marker}${match[3]}`;
    }

    function serializeChildrenToMarkdown(parent, listDepth = 0) {
        let out = '';
        const children = parent.shadowRoot ? parent.shadowRoot.childNodes : parent.childNodes;
        for (const child of children) {
            out += serializeNodeToMarkdown(child, listDepth);
        }
        return out;
    }

    function domToMarkdown(el) {
        if (!el) return '';
        const raw = serializeNodeToMarkdown(el, 0)
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        return raw || readCleanElementText(el);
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
                    '.thoughts-content, [data-test-id="thoughts-content"], [data-test-id="thought-process"], model-thoughts, [class*="thought-content"]'
                );
                const thinking = thoughtEl ? domToMarkdown(thoughtEl) : '';

                // 排除思考区内部元素，避免把思维链误当作正文
                const candidateEls = Array.from(
                    node.querySelectorAll('.model-response-text, message-content, .markdown, markdown')
                ).filter((el) => {
                    if (
                        el.closest(
                            '.thoughts-content, [data-test-id="thoughts-content"], [data-test-id="thought-process"], model-thoughts, [class*="thought-content"]'
                        )
                    ) {
                        return false;
                    }
                    const parentMatch = el.parentElement?.closest('.model-response-text, message-content, .markdown, markdown');
                    return !parentMatch || !node.contains(parentMatch);
                });

                let content = '';
                if (candidateEls.length > 0) {
                    content = candidateEls.map(domToMarkdown).filter(Boolean).join('\n\n');
                } else {
                    const clone = node.cloneNode(true);
                    clone
                        .querySelectorAll(
                            '.thoughts-content, [data-test-id="thought-process"], model-thoughts, [class*="thought-content"], button, mat-icon, svg'
                        )
                        .forEach((n) => n.remove());
                    content = domToMarkdown(clone);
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

    function isSidebarLoading(sidebar) {
        if (!sidebar) return true;
        const spinners = sidebar.querySelectorAll('[role="progressbar"], mat-spinner, .loading-spinner, [aria-busy="true"]');
        for (const s of spinners) {
            if (isElementVisible(s)) return true;
        }
        return false;
    }

    function mergeCollectedEntry(collected, rec, orderRef) {
        const id = canonicalChatId(rec?.id);
        if (!id) return false;
        const prev = collected.get(id);
        const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
        const validTitle = rawTitle && !PLACEHOLDER_TITLES.has(rawTitle.toLowerCase()) ? rawTitle : '';

        if (!prev) {
            collected.set(id, {
                id,
                title: validTitle || rawTitle,
                titleSource: rec.titleSource || 'dom',
                createdAt: rec.createdAt || null,
                updatedAt: rec.updatedAt || null,
                timestampSource: rec.timestampSource || null,
                order: orderRef.seq++,
            });
            return true;
        }

        if (validTitle && (!prev.title || PLACEHOLDER_TITLES.has(prev.title.toLowerCase()))) {
            prev.title = validTitle;
            if (rec.titleSource) prev.titleSource = rec.titleSource;
        }
        if (rec.createdAt) {
            prev.createdAt = prev.createdAt ? Math.min(prev.createdAt, rec.createdAt) : rec.createdAt;
        }
        if (rec.updatedAt) {
            prev.updatedAt = prev.updatedAt ? Math.max(prev.updatedAt, rec.updatedAt) : rec.updatedAt;
        }
        if (rec.timestampSource && (!prev.timestampSource || prev.timestampSource === 'observed')) {
            prev.timestampSource = rec.timestampSource;
        }
        return false;
    }

    async function waitForSidebarLazyGrowth(scroller, sidebar, prevHeight, maxWaitMs = 3200, earlyStopFn = null) {
        const deadline = Date.now() + maxWaitMs;
        let quietSince = 0;
        while (Date.now() < deadline) {
            if (earlyStopFn && earlyStopFn()) return { grew: false, earlyStopped: true };
            if (scroller.scrollHeight > prevHeight + 4) return { grew: true, earlyStopped: false };
            const loading = isSidebarLoading(sidebar);
            if (loading) {
                quietSince = 0;
            } else {
                if (!quietSince) quietSince = Date.now();
                if (Date.now() - quietSince >= 1800) {
                    return { grew: scroller.scrollHeight > prevHeight + 4, earlyStopped: false };
                }
            }
            await sleep(140);
        }
        return { grew: scroller.scrollHeight > prevHeight + 4, earlyStopped: false };
    }

    async function execListPageWithRetry(cursor = null) {
        const RETRY_DELAYS = [450, 1000];
        let res = await execListPageRpcOnPage(cursor, 12000);
        for (let attempt = 0; attempt < RETRY_DELAYS.length && !res?.ok; attempt++) {
            if (
                res?.reason !== 'rate_limited' &&
                res?.reason !== 'network_error' &&
                res?.reason !== 'timeout'
            ) {
                break;
            }
            await sleep(RETRY_DELAYS[attempt]);
            res = await execListPageRpcOnPage(cursor, 12000);
        }
        return res;
    }

    async function collectAllChatsViaRpc({ startCursor = null, initialEntries = [], showProgress = false } = {}) {
        const collected = new Map();
        const orderRef = { seq: 0 };
        for (const item of initialEntries) {
            mergeCollectedEntry(collected, item, orderRef);
        }

        const seenCursors = new Set();
        let cursor = startCursor;
        let complete = false;
        let stopReason = 'unknown';
        let pagesFetched = 0;
        let consecutiveZeroNew = 0;
        const MAX_RPC_PAGES = 300;

        for (let page = 0; page < MAX_RPC_PAGES; page++) {
            const res = await execListPageWithRetry(cursor);
            if (!res?.ok) {
                stopReason = res?.reason || 'rpc_failed';
                if (page === 0 && !startCursor) {
                    if (
                        state.listRpcTemplate &&
                        (res?.reason === 'rpc_error' ||
                            res?.reason === 'unexpected_response' ||
                            res?.reason === 'bad_template')
                    ) {
                        state.listRpcTemplate = null;
                        saveListRpcTemplate(null);
                    }
                    return {
                        ok: false,
                        reason: stopReason,
                        entries: [],
                        complete: false,
                        pagesFetched,
                        stopReason,
                    };
                }
                return {
                    ok: true,
                    entries: Array.from(collected.values()),
                    complete: false,
                    usedRpc: true,
                    pagesFetched,
                    stopReason,
                };
            }

            pagesFetched++;
            const envelopes = parseBatchExecuteText(res.text);
            const pageRecords = [];
            for (const env of envelopes) {
                const recs = extractRecordsFromPayload(env.data, '', 'api');
                if (recs.length > 0) pageRecords.push(...recs);
            }

            if (pageRecords.length > 0) {
                cacheCapturedMeta(pageRecords);
            }

            let newCount = 0;
            for (const rec of pageRecords) {
                if (mergeCollectedEntry(collected, rec, orderRef)) {
                    newCount++;
                }
            }

            if (newCount === 0 && page > 0) {
                consecutiveZeroNew++;
            } else {
                consecutiveZeroNew = 0;
            }

            if (showProgress && page >= 1 && page % 2 === 0) {
                showToast(`正在同步全部对话：已读取 ${collected.size} 条…`, 'info', 1800);
            }

            const candidates = Array.isArray(res.cursorCandidates) && res.cursorCandidates.length > 0
                ? res.cursorCandidates
                : res.nextCursor
                  ? [res.nextCursor]
                  : [];

            if (candidates.length === 0) {
                complete = true;
                stopReason = 'no_cursor';
                break;
            }

            const nextCursor = candidates.find((c) => !seenCursors.has(c)) || null;
            if (!nextCursor) {
                complete = false;
                stopReason = 'seen_cursor';
                break;
            }
            if (consecutiveZeroNew >= 3 || (page > 0 && pageRecords.length === 0)) {
                complete = false;
                stopReason = pageRecords.length === 0 ? 'empty_page' : 'consecutive_zero_new';
                break;
            }

            seenCursors.add(nextCursor);
            cursor = nextCursor;
            await sleep(40);
        }

        if (pagesFetched >= MAX_RPC_PAGES && stopReason === 'unknown') {
            stopReason = 'max_pages';
        }

        return {
            ok: true,
            entries: Array.from(collected.values()),
            complete,
            usedRpc: true,
            pagesFetched,
            stopReason,
        };
    }

    function collectSidebarDomEntries(sidebar, collected, orderRef) {
        const items = getConversationListElements(sidebar, true);
        for (const el of items) {
            const id = getElementChatId(el);
            if (!id) continue;
            let title = extractCleanTitle(el);
            const opt = state.optimisticTitles.get(id);
            if (opt && Date.now() < opt.expiresAt && title !== opt.title) {
                title = opt.title;
            }
            const captured = state.capturedMeta.get(id);
            mergeCollectedEntry(
                collected,
                {
                    id,
                    title,
                    titleSource: 'dom',
                    createdAt: captured?.createdAt || null,
                    updatedAt: captured?.updatedAt || null,
                    timestampSource: captured?.timestampSource || null,
                },
                orderRef
            );
        }
        return items;
    }

    async function collectAllSidebarEntriesForReconcile({ allowDomScroll = true, showProgress = true } = {}) {
        const sidebar = getSidebarRoot();
        const existingScroller = findSidebarScrollContainer(sidebar);
        const isAtTop = Boolean(sidebar && (!existingScroller || existingScroller.scrollTop <= 4));

        // 若当前处于侧边栏顶部，先读取顶部可见项（含置顶对话），确保顶部排序与官方一致
        const topDomCollected = new Map();
        if (isAtTop) {
            collectSidebarDomEntries(sidebar, topDomCollected, { seq: 0 });
        }

        // 优先走分页 RPC（已学习模板或内置 MaZiqc）极速拉取全部历史对话
        const rpcRes = await collectAllChatsViaRpc({ showProgress });
        if (rpcRes.ok && rpcRes.entries.length > 0) {
            const merged = new Map();
            const orderRef = { seq: 0 };
            if (isAtTop) {
                for (const item of topDomCollected.values()) {
                    mergeCollectedEntry(merged, item, orderRef);
                }
            }
            for (const item of rpcRes.entries) {
                mergeCollectedEntry(merged, item, orderRef);
            }
            log('已通过分页 RPC 完成全量对话读取:', {
                count: merged.size,
                complete: rpcRes.complete,
                pagesFetched: rpcRes.pagesFetched,
                stopReason: rpcRes.stopReason,
            });
            return {
                entries: Array.from(merged.values()),
                verified: rpcRes.complete,
                usedRpc: true,
                pagesFetched: rpcRes.pagesFetched,
                stopReason: rpcRes.stopReason,
            };
        }

        if (!allowDomScroll || !sidebar) {
            return { entries: [], verified: false };
        }

        let didExpand = false;
        if (!isSidebarExpanded(sidebar)) {
            didExpand = await ensureSidebarExpanded();
            await sleep(250);
        }

        const activeSidebar = getSidebarRoot();
        if (!activeSidebar || !isSidebarExpanded(activeSidebar)) {
            return { entries: [], verified: false };
        }

        const collected = new Map();
        const orderRef = { seq: 0 };
        const restoreSidebar = () => {
            if (didExpand) {
                for (const sel of SELECTORS.sidebarToggle) {
                    const btn = document.querySelector(sel);
                    if (btn && isElementVisible(btn)) {
                        btn.click();
                        break;
                    }
                }
            }
        };

        const scroller = findSidebarScrollContainer(activeSidebar);
        if (!scroller) {
            if (isSidebarLoading(activeSidebar)) {
                await waitForCondition(() => !isSidebarLoading(activeSidebar), 1800, 100);
            }
            collectSidebarDomEntries(activeSidebar, collected, orderRef);
            restoreSidebar();
            const sidebarText = activeSidebar.textContent || '';
            const hasSidebarChrome =
                collected.size > 0 || sidebarText.includes('发起新对话') || /new chat/i.test(sidebarText);
            return {
                entries: Array.from(collected.values()),
                verified: hasSidebarChrome && !isSidebarLoading(activeSidebar),
            };
        }

        const origTop = scroller.scrollTop;
        const observedBefore = state.lastObservedListAt;
        scroller.scrollTop = 0;
        await sleep(120);
        collectSidebarDomEntries(activeSidebar, collected, orderRef);

        const hasNewListObservation = () =>
            Boolean(state.listRpcTemplate?.rpcId) && state.lastObservedListAt > observedBefore;

        const handoffToRpcIfReady = async () => {
            if (!hasNewListObservation()) return null;
            collectSidebarDomEntries(activeSidebar, collected, orderRef);
            if (state.lastObservedListCursor) {
                const rpcRes = await collectAllChatsViaRpc({
                    startCursor: state.lastObservedListCursor,
                    initialEntries: Array.from(collected.values()),
                    showProgress,
                });
                if (rpcRes.ok) {
                    scroller.scrollTop = origTop;
                    restoreSidebar();
                    log('首次唤醒懒加载后切换 RPC 拉取全部对话:', {
                        count: rpcRes.entries.length,
                        complete: rpcRes.complete,
                    });
                    return { entries: rpcRes.entries, verified: rpcRes.complete, usedRpc: true };
                }
            } else {
                // 此次懒加载已是最后一页（nextCursor 为空），等待 DOM 渲染完毕后收尾
                await sleep(140);
                collectSidebarDomEntries(activeSidebar, collected, orderRef);
                scroller.scrollTop = origTop;
                restoreSidebar();
                return {
                    entries: Array.from(collected.values()),
                    verified: !isSidebarLoading(activeSidebar),
                    usedRpc: true,
                };
            }
            return null;
        };

        let reachedRealBottom = false;
        const MAX_SCROLL_STEPS = 250;
        for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
            const handoff = await handoffToRpcIfReady();
            if (handoff) return handoff;

            const prevHeight = scroller.scrollHeight;
            const prevTop = scroller.scrollTop;
            const stepSize = Math.max(240, Math.floor(scroller.clientHeight * 0.8));
            scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + stepSize);
            dispatchScrollEvents(scroller);
            await sleep(180);
            const items = collectSidebarDomEntries(activeSidebar, collected, orderRef);

            const handoffAfterStep = await handoffToRpcIfReady();
            if (handoffAfterStep) return handoffAfterStep;

            const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
            if (atBottom) {
                const lastItem = items[items.length - 1];
                dispatchScrollEvents(scroller, lastItem);
                const waitRes = await waitForSidebarLazyGrowth(
                    scroller,
                    activeSidebar,
                    prevHeight,
                    3200,
                    hasNewListObservation
                );
                collectSidebarDomEntries(activeSidebar, collected, orderRef);
                if (waitRes.earlyStopped) {
                    const handoffAfterWait = await handoffToRpcIfReady();
                    if (handoffAfterWait) return handoffAfterWait;
                }
                if (!waitRes.grew && !isSidebarLoading(activeSidebar)) {
                    reachedRealBottom = true;
                    break;
                }
            } else if (scroller.scrollTop === prevTop) {
                const lastItem = items[items.length - 1];
                dispatchScrollEvents(scroller, lastItem);
                const waitRes = await waitForSidebarLazyGrowth(
                    scroller,
                    activeSidebar,
                    prevHeight,
                    2200,
                    hasNewListObservation
                );
                if (waitRes.earlyStopped) {
                    const handoffAfterWait = await handoffToRpcIfReady();
                    if (handoffAfterWait) return handoffAfterWait;
                }
                if (!waitRes.grew) {
                    if (!isSidebarLoading(activeSidebar)) {
                        reachedRealBottom = true;
                    }
                    break;
                }
            }
        }
        scroller.scrollTop = origTop;
        restoreSidebar();

        const sidebarText = activeSidebar.textContent || '';
        const hasSidebarChrome =
            collected.size > 0 || sidebarText.includes('发起新对话') || /new chat/i.test(sidebarText);
        return {
            entries: Array.from(collected.values()),
            verified: hasSidebarChrome && reachedRealBottom && !isSidebarLoading(activeSidebar),
            usedRpc: false,
        };
    }

    async function syncVisibleChatsToStorage({ forceMessages = false, fullReconcile = false, rpcFullIfReady = false } = {}) {
        const recordsById = new Map();
        const liveIds = [];
        let topOrderedIds = null;
        let canPruneMissing = false;
        let syncUsedRpc = false;
        let syncComplete = false;
        let syncStopReason = '';
        let syncPagesFetched = 0;
        const syncTs = Date.now();

        const useSilentRpcFull = !fullReconcile && rpcFullIfReady;
        let fullEntries = null;

        if (fullReconcile || useSilentRpcFull) {
            const fullRes = await collectAllSidebarEntriesForReconcile({
                allowDomScroll: fullReconcile,
                showProgress: fullReconcile,
            });
            if (fullReconcile || fullRes.entries.length > 0) {
                fullEntries = fullRes.entries;
                syncUsedRpc = Boolean(fullRes.usedRpc);
                syncComplete = Boolean(fullRes.verified);
                syncStopReason = fullRes.stopReason || '';
                syncPagesFetched = fullRes.pagesFetched || 0;
                canPruneMissing = Boolean(fullRes.verified);
            }
        }

        if (fullEntries) {
            const orderedIds = [];
            for (const entry of fullEntries) {
                liveIds.push(entry.id);
                orderedIds.push(entry.id);
                if (!entry.title || PLACEHOLDER_TITLES.has(entry.title.toLowerCase())) continue;
                const captured = state.capturedMeta.get(entry.id);
                const titleParsedTs = parseTimestampFromTitle(entry.title);
                const createdAt = entry.createdAt || captured?.createdAt || titleParsedTs || null;
                const updatedAt = entry.updatedAt || captured?.updatedAt || null;
                const tsSource =
                    entry.createdAt && entry.timestampSource
                        ? entry.timestampSource
                        : captured?.createdAt
                          ? captured.timestampSource
                          : titleParsedTs
                            ? 'title'
                            : 'observed';
                recordsById.set(entry.id, {
                    id: entry.id,
                    title: entry.title,
                    titleSource: entry.titleSource || 'dom',
                    sidebarOrder: entry.order,
                    sidebarSyncedAt: syncTs,
                    url: `${location.origin}/app/${entry.id}`,
                    createdAt,
                    updatedAt,
                    timestampSource: tsSource,
                });
            }
            if (orderedIds.length > 0) {
                topOrderedIds = orderedIds;
            }
        } else {
            const sidebar = getSidebarRoot();
            const scroller = findSidebarScrollContainer(sidebar);
            const sidebarExpanded = Boolean(sidebar && isSidebarExpanded(sidebar));
            const isTopAnchoredOrder =
                sidebarExpanded &&
                !isSidebarLoading(sidebar) &&
                !state.batchState.running &&
                (!scroller || scroller.scrollTop <= 4);
            const items = getConversationListElements(sidebar, true);
            const orderedIds = [];
            let orderSeq = 0;

            for (const el of items) {
                const id = getElementChatId(el);
                if (!id) continue;
                liveIds.push(id);
                if (isTopAnchoredOrder) {
                    orderedIds.push(id);
                }
                let title = extractCleanTitle(el);
                const opt = state.optimisticTitles.get(id);
                if (opt && Date.now() < opt.expiresAt && title !== opt.title) {
                    title = opt.title;
                    updateSidebarTitleDom(el, opt.title);
                } else if (opt && Date.now() >= opt.expiresAt) {
                    state.optimisticTitles.delete(id);
                }
                if (!title || PLACEHOLDER_TITLES.has(title.toLowerCase())) continue;

                const captured = state.capturedMeta.get(id);
                const titleParsedTs = parseTimestampFromTitle(title);
                const createdAt = captured?.createdAt || titleParsedTs || null;
                const updatedAt = captured?.updatedAt || null;

                const rec = {
                    id,
                    title,
                    titleSource: 'dom',
                    url: `${location.origin}/app/${id}`,
                    createdAt,
                    updatedAt,
                    timestampSource: captured?.createdAt ? captured.timestampSource : titleParsedTs ? 'title' : 'observed',
                };
                if (isTopAnchoredOrder) {
                    rec.sidebarOrder = orderSeq++;
                    rec.sidebarSyncedAt = syncTs;
                }
                recordsById.set(id, rec);
            }

            if (isTopAnchoredOrder && orderedIds.length > 0) {
                topOrderedIds = orderedIds;
            }

            // 当侧边栏已展开且没有滚动溢出时，当前 DOM 即包含全部对话，可安全清理在 Gemini 已删除的记录
            if (sidebarExpanded && !isSidebarLoading(sidebar) && items.length > 0) {
                if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 20) {
                    canPruneMissing = true;
                }
            }
        }

        // 同步当前正在浏览的对话正文与标题（防 SPA 刚切换时的瞬态错位）
        const currentId = extractChatId(location.pathname);
        const routeSettled = Date.now() - state.routeChangedAt >= 450 || forceMessages;
        if (currentId && routeSettled && !isMainChatLoading()) {
            const messages = extractCurrentChatMessagesFromDom();
            const captured = state.capturedMeta.get(currentId);
            const pageHeaderTitle = extractCurrentPageHeaderTitle();
            const existing = recordsById.get(currentId) || {
                id: currentId,
                title: pageHeaderTitle || captured?.title || '',
                titleSource: pageHeaderTitle ? 'page_header' : captured?.title ? 'api' : 'fallback',
                url: `${location.origin}${location.pathname}`,
                createdAt: captured?.createdAt || null,
                updatedAt: captured?.updatedAt || null,
                timestampSource: captured?.createdAt ? captured.timestampSource : 'observed',
            };
            if (messages.length > 0) {
                existing.messages = messages;
                existing.bodyFormat = 'markdown';
                existing.messageCount = messages.length;
                if (forceMessages) existing.forceMessages = true;
                if (
                    state.lastPromptSubmitChatId === currentId &&
                    Date.now() - state.lastPromptSubmitTime < 30000
                ) {
                    existing.activityUpdatedAt = Date.now();
                }
                if (!existing.title) {
                    const firstUser = messages.find((m) => m.role === 'user');
                    if (firstUser) {
                        existing.title = firstUser.content.slice(0, 48);
                        existing.titleSource = 'fallback';
                    }
                }
            }
            recordsById.set(currentId, existing);
        }

        const records = Array.from(recordsById.values());
        if (canPruneMissing) {
            await sendRuntimeMessage({
                type: 'RECONCILE_CHATS',
                records,
                liveIds,
                pruneMissing: true,
                topOrderedIds,
            });
        } else if (records.length > 0) {
            await sendRuntimeMessage({
                type: 'UPSERT_CHATS',
                records,
                topOrderedIds,
            });
        }
        return {
            count: records.length,
            usedRpc: syncUsedRpc,
            complete: syncComplete,
            stopReason: syncStopReason,
            pagesFetched: syncPagesFetched,
            hasListRpcTemplate: Boolean(state.listRpcTemplate?.rpcId),
            isHiddenTab: Boolean(document.hidden),
        };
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

    function callPageBridgeRpc(requestType, payload = {}, timeoutMs = 8000) {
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

            postPageBridge(requestType, { requestId, ...payload });
        });
    }

    function execRpcRenameOnPage(chatId, newTitle, timeoutMs = 8000) {
        if (!state.rpcTemplate?.rpcId) {
            return Promise.resolve({ ok: false, reason: 'bad_template', shouldFallback: true });
        }
        return callPageBridgeRpc(
            'EXEC_RENAME_RPC',
            {
                chatId: canonicalChatId(chatId),
                newTitle,
                template: state.rpcTemplate,
            },
            timeoutMs
        );
    }

    function execListPageRpcOnPage(cursor = null, timeoutMs = 12000) {
        return callPageBridgeRpc(
            'EXEC_LIST_PAGE_RPC',
            {
                cursor: cursor || null,
                template: state.listRpcTemplate || null,
            },
            timeoutMs
        );
    }

    function execChatDetailRpcOnPage(chatId, timeoutMs = 10000) {
        const id = canonicalChatId(chatId);
        if (!id) return Promise.resolve({ ok: false, reason: 'no_chat_id' });
        return callPageBridgeRpc(
            'EXEC_CHAT_DETAIL_RPC',
            {
                chatId: id,
                template: state.detailRpcTemplate || null,
            },
            timeoutMs
        );
    }

    function shouldUpgradeListRpcTemplate(prev, next) {
        if (!next?.rpcId) return false;
        if (!prev?.rpcId || prev.rpcId !== next.rpcId) return true;
        if (prev.confidence !== 'exact' && next.confidence === 'exact') return true;
        if (!prev.responseCursorPath && next.responseCursorPath) return true;
        if (!prev.page1Inner && next.page1Inner) return true;
        return false;
    }

    function applyLearnedListTemplate(tpl) {
        if (!tpl?.rpcId) return;
        const merged = {
            ...tpl,
            page1Inner: tpl.page1Inner || (state.listRpcTemplate?.rpcId === tpl.rpcId ? state.listRpcTemplate.page1Inner : null),
            responseCursorPath:
                tpl.responseCursorPath ||
                (state.listRpcTemplate?.rpcId === tpl.rpcId ? state.listRpcTemplate.responseCursorPath : null),
        };
        if (shouldUpgradeListRpcTemplate(state.listRpcTemplate, merged)) {
            state.listRpcTemplate = merged;
            saveListRpcTemplate(merged);
            log('已学习并缓存列表分页 RPC 模板:', merged.rpcId, merged.confidence);
        }
    }

    function ingestBatchPayloadText(text, currentChatId = '') {
        const envelopes = parseBatchExecuteText(text);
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
        return envelopes.length > 0;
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

            if (data.type === 'LEARNED_LIST_RPC' && data.template?.rpcId) {
                applyLearnedListTemplate(data.template);
                if (data.nextCursor !== undefined) {
                    state.lastObservedListCursor = data.nextCursor || null;
                    state.lastObservedListAt = Date.now();
                }
                return;
            }

            if (data.type === 'LEARNED_DETAIL_RPC' && data.template?.rpcId) {
                state.detailRpcTemplate = data.template;
                saveDetailRpcTemplate(data.template);
                log('已学习并缓存对话详情 RPC 模板:', data.template.rpcId);
                return;
            }

            if (data.type === 'LIST_RPC_PAGE_OBSERVED') {
                state.lastObservedListCursor = data.nextCursor || null;
                state.lastObservedListAt = data.capturedAt || Date.now();
                return;
            }

            if (data.type === 'PAGE_LIST_STATE') {
                if (data.template?.rpcId) {
                    applyLearnedListTemplate(data.template);
                }
                if (data.detailTemplate?.rpcId && !state.detailRpcTemplate?.rpcId) {
                    state.detailRpcTemplate = data.detailTemplate;
                    saveDetailRpcTemplate(data.detailTemplate);
                }
                if (data.lastObserved) {
                    state.lastObservedListCursor = data.lastObserved.nextCursor || null;
                    state.lastObservedListAt = data.lastObserved.capturedAt || Date.now();
                    if (data.lastObserved.text) {
                        ingestBatchPayloadText(data.lastObserved.text, extractChatId(location.pathname) || '');
                    }
                }
                return;
            }

            if (
                (data.type === 'EXEC_RENAME_RPC_RESULT' ||
                    data.type === 'EXEC_LIST_PAGE_RPC_RESULT' ||
                    data.type === 'EXEC_CHAT_DETAIL_RPC_RESULT') &&
                data.requestId
            ) {
                const pending = state.pendingRpcRequests.get(data.requestId);
                if (pending) {
                    state.pendingRpcRequests.delete(data.requestId);
                    pending.resolve(data);
                }
                return;
            }

            if (data.type !== 'NETWORK_PAYLOAD') return;

            const currentChatId = extractChatId(location.pathname) || '';
            const hasEnvelopes = ingestBatchPayloadText(data.text, currentChatId);
            if (currentChatId && hasEnvelopes) {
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
        if (!sidebar || !chatId) return null;
        const canonical = canonicalChatId(chatId);
        const idPattern = new RegExp(`(?:^|/)(?:c_)?${escapeRegExp(canonical)}(?:$|[/?#])`);
        for (const link of sidebar.querySelectorAll('a[href]')) {
            if (idPattern.test(link.getAttribute('href') || '')) {
                return link;
            }
        }
        for (const el of sidebar.querySelectorAll(SELECTORS.conversationAttr)) {
            const nestedPrimary = el.querySelectorAll('[data-test-id="conversation"], a[href*="/app/"]');
            if (nestedPrimary.length > 1) continue;
            const convId = canonicalChatId(el.getAttribute('data-conversation-id') || '');
            const jslog = el.getAttribute('jslog') || '';
            if (convId === canonical || jslog.includes(canonical)) {
                return el;
            }
        }
        return null;
    }

    async function findConversationWithScroll(chatId, maxScrollSteps = 150) {
        const sidebar = getSidebarRoot();
        if (!sidebar) return null;
        let el = findConversationByChatId(sidebar, chatId);
        if (el) return el;

        const scroller = findSidebarScrollContainer(sidebar);
        if (!scroller) return null;

        const origTop = scroller.scrollTop;
        scroller.scrollTop = 0;
        await sleep(120);
        el = findConversationByChatId(sidebar, chatId);
        if (el) return el;

        for (let step = 0; step < maxScrollSteps; step++) {
            const prevHeight = scroller.scrollHeight;
            scroller.scrollTop += Math.max(260, Math.floor(scroller.clientHeight * 0.8));
            dispatchScrollEvents(scroller);
            await sleep(200);
            el = findConversationByChatId(sidebar, chatId);
            if (el) return el;
            if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
                dispatchScrollEvents(scroller, el);
                const waitRes = await waitForSidebarLazyGrowth(scroller, sidebar, prevHeight, 2000);
                el = findConversationByChatId(sidebar, chatId);
                if (el) return el;
                if (!waitRes.grew && !isSidebarLoading(sidebar)) break;
            }
        }
        scroller.scrollTop = origTop;
        return null;
    }

    function findConversationElement(chatId, { allowFirstFallback = false, ignoreEl = null } = {}) {
        const sidebar = getSidebarRoot();
        if (!sidebar) return null;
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

    let isReconcilingDom = false;
    function reconcileOptimisticSidebarTitles() {
        if (isReconcilingDom || state.optimisticTitles.size === 0) return;
        isReconcilingDom = true;
        try {
            const now = Date.now();
            const sidebar = getSidebarRoot();
            for (const [id, entry] of state.optimisticTitles.entries()) {
                if (!entry || now >= entry.expiresAt) {
                    state.optimisticTitles.delete(id);
                    continue;
                }
                const el = findConversationByChatId(sidebar, id);
                if (el) {
                    const normalizedExpected = entry.title.replace(/\s+/g, ' ').trim();
                    const current = extractCleanTitle(el);
                    if (current && current !== normalizedExpected) {
                        updateSidebarTitleDom(el, entry.title);
                    }
                }
            }
        } finally {
            isReconcilingDom = false;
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

    async function collectMissingSidebarElements(sidebarMap, targetIds, maxScrollSteps = 150) {
        const missing = new Set(targetIds.filter((id) => !sidebarMap.has(id)));
        if (missing.size === 0) return sidebarMap;

        const sidebar = getSidebarRoot();
        const scroller = findSidebarScrollContainer(sidebar);
        if (!scroller) return sidebarMap;

        const collectStep = () => {
            for (const el of getConversationListElements(sidebar, true)) {
                const id = getElementChatId(el);
                if (id && (!sidebarMap.has(id) || !sidebarMap.get(id)?.isConnected)) {
                    sidebarMap.set(id, el);
                    missing.delete(id);
                }
            }
        };

        const origTop = scroller.scrollTop;
        scroller.scrollTop = 0;
        await sleep(100);
        collectStep();

        for (let step = 0; step < maxScrollSteps && missing.size > 0; step++) {
            const prevHeight = scroller.scrollHeight;
            scroller.scrollTop += Math.max(260, Math.floor(scroller.clientHeight * 0.85));
            dispatchScrollEvents(scroller);
            await sleep(160);
            collectStep();
            if (missing.size === 0) break;
            if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
                dispatchScrollEvents(scroller);
                const waitRes = await waitForSidebarLazyGrowth(scroller, sidebar, prevHeight, 2000);
                collectStep();
                if (!waitRes.grew && !isSidebarLoading(sidebar)) break;
            }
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

    function pickConnectedEl(...candidates) {
        for (const el of candidates) {
            if (el && el.isConnected) return el;
        }
        return null;
    }

    async function executeRenameForChat(
        chatId,
        convEl,
        newTitle,
        { allowScrollSearch = false, forceUi = false, allowUi = true, sidebarMap = null } = {}
    ) {
        const canonical = canonicalChatId(chatId);

        if (!forceUi && state.rpcTemplate?.rpcId) {
            let rpcRes = await execRpcRenameOnPage(canonical, newTitle);
            if (!rpcRes.ok && rpcRes.reason !== 'bad_template' && rpcRes.reason !== 'no_auth_token') {
                await sleep(rpcRes.reason === 'rate_limited' ? 650 : 180);
                rpcRes = await execRpcRenameOnPage(canonical, newTitle);
            }
            if (rpcRes.ok) {
                state.consecutiveRpcFailures = 0;
                state.optimisticTitles.set(canonical, { title: newTitle, expiresAt: Date.now() + 90000 });
                const el = pickConnectedEl(
                    convEl,
                    sidebarMap?.get(canonical),
                    findConversationByChatId(getSidebarRoot(), canonical)
                );
                if (el) updateSidebarTitleDom(el, newTitle);
                return { ok: true, method: 'rpc' };
            }

            warn('RPC 重命名失败:', canonical, rpcRes.reason, rpcRes.status || '');
            if (rpcRes.reason === 'bad_template') {
                state.rpcTemplate = null;
                saveRpcTemplate(null);
            } else if (rpcRes.reason === 'rpc_error' || rpcRes.reason === 'unexpected_response') {
                state.consecutiveRpcFailures++;
                if (state.consecutiveRpcFailures >= 2) {
                    state.consecutiveRpcFailures = 0;
                    state.rpcTemplate = null;
                    saveRpcTemplate(null);
                }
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
        let targetEl = pickConnectedEl(
            convEl,
            sidebarMap?.get(canonical),
            findConversationElement(canonical, { allowFirstFallback: false })
        );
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

        const hadTemplateBeforeUi = Boolean(state.rpcTemplate?.rpcId);
        postPageBridge('SET_RENAME_HINT', { chatId: canonical, newTitle });
        const uiRes = await performUiRename(targetEl, newTitle);
        if (uiRes.ok) {
            state.optimisticTitles.set(canonical, { title: newTitle, expiresAt: Date.now() + 90000 });
            if (!hadTemplateBeforeUi && !state.rpcTemplate?.rpcId) {
                // 等待异步 postMessage 将 LEARNED_RENAME_RPC 送达后再继续后续批量条
                await waitForCondition(() => Boolean(state.rpcTemplate?.rpcId), 350, 15);
            }
        }
        return uiRes.ok ? { ...uiRes, method: 'ui' } : uiRes;
    }

    function resolveTargetChatContext(
        chatId,
        { allowFirstFallback = false, allowScrollSearch = false, sidebarMap = null, chatsMap = null } = {}
    ) {
        const canonical = canonicalChatId(chatId);
        let convEl = pickConnectedEl(
            sidebarMap?.get(canonical),
            findConversationElement(canonical, { allowFirstFallback })
        );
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
            if (batchContext.pendingUpserts.size >= 5) {
                await flushBatchContext(batchContext);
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
            includeDefaultTag = false,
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
            const stored = chatsMap[canonical];
            const isLocalOnlyMode = state.settings.tagSyncMode === 'local_only';

            if (!convEl && !originalTitle && allowUi && !isLocalOnlyMode) {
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

            const alreadyHasTs = hasTimestamp(originalTitle, state.settings) || Boolean(stored?.localTimestamp);
            if (alreadyHasTs && !forceReapply) {
                state.processedIds.add(canonical);
                if (batchContext) {
                    batchContext.pendingProcessed.add(canonical);
                } else {
                    await markChatProcessed(canonical);
                }
                if (manual) showToast(`当前已包含时间戳：${originalTitle}`, 'info');
                return { ok: true, skipped: true };
            }

            const { ts, source } = await resolveTimestampForChat(canonical, chatsMap);
            const cleanExplicitTag = tag !== undefined ? String(tag || '').trim() : undefined;

            // 仅扩展内本地模式：毫秒级写入 localTimestamp（时间戳与标签分离：不强行覆盖标签）
            if (isLocalOnlyMode) {
                const pos = position || state.settings.position || 'prefix';
                let formattedTime = formatTimestamp(ts, getActiveTemplate(state.settings)).trim();
                if (pos === 'suffix' && formattedTime.endsWith('|')) {
                    formattedTime = formattedTime.replace(/\s*\|$/, '').trim();
                }
                const prevLocalTags = Array.isArray(stored?.localTags) ? stored.localTags : [];
                let nextLocalTags = prevLocalTags;
                if (cleanExplicitTag !== undefined) {
                    nextLocalTags = cleanExplicitTag ? [cleanExplicitTag] : [];
                } else if (includeDefaultTag && prevLocalTags.length === 0) {
                    const defTag = String(state.settings.defaultTag || '').trim();
                    if (defTag) nextLocalTags = [defTag];
                }

                const record = {
                    id: canonical,
                    title: originalTitle,
                    localTimestamp: { ms: ts, text: formattedTime, position: pos },
                };
                if (nextLocalTags !== prevLocalTags || cleanExplicitTag !== undefined) {
                    record.localTags = nextLocalTags;
                }
                await persistRenameOutcome(record, { markProcessed: true }, batchContext);
                const displayTitle = buildDisplayTitleFromRecord({ ...stored, ...record }, state.settings);
                if (manual) showToast(`已在扩展内添加时间戳（${source}）：${displayTitle}`, 'success', 3600);
                return { ok: true, newTitle: displayTitle, method: 'local' };
            }

            const storedAppliedTags = Array.isArray(stored?.appliedTags) ? stored.appliedTags : [];
            const newTitle = buildFormattedTitle({
                rawTitle: originalTitle,
                timestampMs: ts,
                settings: state.settings,
                tag: cleanExplicitTag,
                position,
                includeTimestamp: true,
                preserveExistingTags: cleanExplicitTag === undefined,
                useDefaultTag: includeDefaultTag,
                extraTags: storedAppliedTags,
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

            const addedDefaultTag =
                cleanExplicitTag !== undefined
                    ? cleanExplicitTag
                    : includeDefaultTag
                      ? String(state.settings.defaultTag || '').trim()
                      : '';
            const nextAppliedTags = Array.from(
                new Set([...storedAppliedTags, ...(addedDefaultTag ? [addedDefaultTag] : [])])
            );

            const record = {
                id: canonical,
                title: newTitle,
                titleSource: 'rename',
                lastRename: { before: originalTitle, after: newTitle, at: Date.now() },
                appliedTags: nextAppliedTags.length > 0 ? nextAppliedTags : stored?.appliedTags,
            };
            if (cleanExplicitTag !== undefined) {
                record.localTags = null;
            }

            await persistRenameOutcome(record, { markProcessed: true }, batchContext);
            if (manual) showToast(`已添加时间戳（${source}）：${newTitle}`, 'success', 3600);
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
            const stored = chatsMap[canonical];
            const extraTags = Array.isArray(stored?.appliedTags) ? stored.appliedTags : [];
            const hasLocalTs = Boolean(stored?.localTimestamp);
            const hasLocalTags = Array.isArray(stored?.localTags) && stored.localTags.length > 0;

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

            if (!convEl && !currentTitle && !hasLocalTs && !(alsoRemoveTags && hasLocalTags)) {
                if (manual) showToast('未在左侧边栏找到对应对话。', 'error');
                return { ok: false, reason: 'not_found' };
            }
            if (!currentTitle && !hasLocalTs && !(alsoRemoveTags && hasLocalTags)) {
                return { ok: false, reason: 'empty_title' };
            }

            let nextTitle = currentTitle
                ? alsoRemoveTags
                    ? stripTimestampAndTags(currentTitle, state.settings, extraTags)
                    : stripTimestamp(currentTitle, state.settings, extraTags)
                : '';

            // 仅在同时移除标签时才恢复 lastRename.before，避免误删保留的标签
            if (
                alsoRemoveTags &&
                currentTitle &&
                stored?.lastRename?.after === currentTitle &&
                stored?.lastRename?.before &&
                !hasTimestamp(stored.lastRename.before, state.settings)
            ) {
                const beforeMeta = parseTitleMeta(stored.lastRename.before, state.settings, extraTags);
                nextTitle = beforeMeta.cleanTitle || stored.lastRename.before;
            }

            const titleNeedsRename = Boolean(currentTitle && nextTitle && nextTitle !== currentTitle);
            const localNeedsClear = hasLocalTs || (alsoRemoveTags && hasLocalTags);

            if (!titleNeedsRename && !localNeedsClear) {
                if (manual) {
                    showToast(alsoRemoveTags ? '当前标题未检测到可移除的时间戳或标签。' : '当前标题未检测到可移除的时间戳。', 'info');
                }
                return { ok: true, skipped: true };
            }

            let method = 'local';
            if (titleNeedsRename) {
                const res = await executeRenameForChat(canonical, convEl, nextTitle, {
                    allowScrollSearch,
                    allowUi,
                    sidebarMap,
                });
                if (!res.ok) {
                    if (manual && res.message) showToast(res.message, 'error');
                    return res;
                }
                method = res.method;
            }

            const record = {
                id: canonical,
                title: titleNeedsRename ? nextTitle : currentTitle || stored?.title || '未命名对话',
                lastRename: null,
                localTimestamp: null,
            };
            if (titleNeedsRename) {
                record.titleSource = 'rename';
            }
            if (alsoRemoveTags) {
                record.localTags = [];
                record.appliedTags = null;
            }

            await persistRenameOutcome(record, { unmarkProcessed: true }, batchContext);
            if (manual) {
                const label = alsoRemoveTags ? '已移除时间戳与标签' : '已移除时间戳';
                showToast(`${label}：${record.title}`, 'success');
            }
            return { ok: true, newTitle: record.title, method };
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
        if (!chatId) {
            if (manual) showToast('当前是空白新对话，请先发送消息后再操作标签。', 'warn');
            return { ok: false, reason: 'no_chat_id' };
        }

        const canonical = canonicalChatId(chatId);
        const cleanTag = String(tag || '').trim();

        const manageLock = !batchContext;
        if (manageLock) state.isRenaming = true;
        try {
            const chatsMap = batchContext?.chatsMap || (await getChatsMap());
            const stored = chatsMap[canonical];
            const extraTags = Array.isArray(stored?.appliedTags) ? stored.appliedTags : [];

            // 仅扩展内本地模式：直接写本地记录，但移除标签时若 Gemini 标题仍残留旧标签则一并清理
            if (state.settings.tagSyncMode === 'local_only') {
                const hasTitleTags =
                    Boolean(stored?.title) &&
                    extractTagsFromTitle(stored.title, state.settings, extraTags).length > 0;
                if (cleanTag || !hasTitleTags) {
                    const prevLocalTags = Array.isArray(stored?.localTags) ? stored.localTags : [];
                    const nextLocalTags = cleanTag ? [cleanTag] : [];
                    if (!cleanTag && prevLocalTags.length === 0 && !stored?.appliedTags) {
                        if (manual) showToast('当前对话没有可移除的标签。', 'info');
                        return { ok: true, skipped: true };
                    }
                    const rec = { id: canonical, localTags: nextLocalTags };
                    if (!cleanTag) rec.appliedTags = null;
                    await persistRenameOutcome(rec, {}, batchContext);
                    if (manual) {
                        showToast(cleanTag ? `已本地添加标签「${cleanTag}」` : '已移除标签', 'success');
                    }
                    return { ok: true, method: 'local' };
                }
            }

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

            const meta = parseTitleMeta(currentTitle, state.settings, extraTags);
            const pos = position || state.settings.position || 'prefix';
            const tagPart = cleanTag ? formatTag(cleanTag, state.settings.tagStyle) : '';

            let nextTitle = '';
            if (meta.hasTimestamp) {
                // 保留原有时间戳字符串，仅添加/替换/移除标签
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

            const hasLocalTags = Array.isArray(stored?.localTags) && stored.localTags.length > 0;
            if (!nextTitle || (nextTitle === currentTitle && !(cleanTag === '' && hasLocalTags))) {
                if (manual) {
                    showToast(cleanTag ? `当前已带标签「${cleanTag}」` : '当前对话没有可移除的标签。', 'info');
                }
                return { ok: true, skipped: true };
            }

            let method = 'local';
            if (nextTitle !== currentTitle) {
                const res = await executeRenameForChat(canonical, convEl, nextTitle, {
                    allowScrollSearch,
                    allowUi,
                    sidebarMap,
                });
                if (!res.ok) {
                    if (manual && res.message) showToast(res.message, 'error');
                    return res;
                }
                method = res.method;
            }

            await persistRenameOutcome(
                {
                    id: canonical,
                    title: nextTitle,
                    titleSource: nextTitle !== currentTitle ? 'rename' : stored?.titleSource,
                    localTags: cleanTag ? null : [],
                    appliedTags: cleanTag ? [cleanTag] : null,
                },
                {},
                batchContext
            );
            if (manual) {
                showToast(cleanTag ? `已添加标签「${cleanTag}」` : '已移除标签', 'success');
            }
            return { ok: true, newTitle: nextTitle, method };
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
        let completed = 0;
        const domFallbackIds = [];

        // 阶段 1：优先通过 hNvQHb 对话详情 RPC 并发直拉正文（无需逐个点开跳转页面）
        const DETAIL_CONCURRENCY = 4;
        let nextIdx = 0;
        const pendingRecords = [];
        let flushChain = Promise.resolve();

        const flushRecords = (force = false) => {
            if (!force && pendingRecords.length < 8) return flushChain;
            if (pendingRecords.length === 0) return flushChain;
            const batch = pendingRecords.splice(0, pendingRecords.length);
            flushChain = flushChain.then(() =>
                sendRuntimeMessage({ type: 'UPSERT_CHATS', records: batch })
            );
            return flushChain;
        };

        const rpcWorker = async (slot) => {
            if (slot > 0) await sleep(60 * slot);
            while (!state.batchState.cancelled) {
                const idx = nextIdx++;
                if (idx >= total) return;
                const chatId = canonicalChatId(chatIds[idx]);
                if (!chatId) {
                    completed++;
                    failed++;
                    continue;
                }

                let res = await execChatDetailRpcOnPage(chatId, 10000);
                if (!res?.ok && res?.reason === 'rate_limited') {
                    await sleep(1200);
                    res = await execChatDetailRpcOnPage(chatId, 10000);
                }

                let messages = [];
                if (res?.ok && res.text) {
                    const envelopes = parseBatchExecuteText(res.text);
                    for (const env of envelopes) {
                        const parsedMsgs = extractMessagesFromDetailPayload(env.data, chatId);
                        if (parsedMsgs.length > messages.length) {
                            messages = parsedMsgs;
                        }
                    }
                }

                if (messages.length > 0) {
                    pendingRecords.push({
                        id: chatId,
                        messages,
                        bodyFormat: 'markdown',
                        messageCount: messages.length,
                        forceMessages: true,
                    });
                    succeeded++;
                    completed++;
                    await flushRecords(false);
                } else {
                    domFallbackIds.push(chatId);
                }

                emitBatchProgress({
                    jobId,
                    action: 'hydrate',
                    current: Math.min(total, completed),
                    total,
                    succeeded,
                    failed,
                    done: false,
                    currentChatId: chatId,
                });
                await sleep(30);
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(DETAIL_CONCURRENCY, total) }, (_, slot) => rpcWorker(slot))
        );
        await flushRecords(true);
        await flushChain;

        // 阶段 2：仅对 RPC 未能提取到正文的少量对话走侧边栏点开兜底
        if (domFallbackIds.length > 0 && !state.batchState.cancelled) {
            const originalPath = location.pathname;
            await ensureSidebarExpanded();
            const sidebarMap = buildSidebarElementsMap();
            await collectMissingSidebarElements(sidebarMap, domFallbackIds, 150);

            for (let i = 0; i < domFallbackIds.length; i++) {
                if (state.batchState.cancelled) break;
                const chatId = domFallbackIds[i];
                completed++;
                emitBatchProgress({
                    jobId,
                    action: 'hydrate',
                    current: Math.min(total, completed),
                    total,
                    succeeded,
                    failed,
                    done: false,
                    currentChatId: chatId,
                });

                let convEl = pickConnectedEl(
                    sidebarMap.get(chatId),
                    findConversationElement(chatId, { allowFirstFallback: false })
                );
                if (!convEl) convEl = await findConversationWithScroll(chatId, 150);

                if (!convEl) {
                    failed++;
                    continue;
                }

                const prevRouteChatId = extractChatId(location.pathname);
                const prevDomSig = extractCurrentChatMessagesFromDom()
                    .map((m) => `${m.role}:${(m.content || '').slice(0, 60)}`)
                    .join('|');

                const clickTarget = convEl.matches('a[href]') ? convEl : convEl.querySelector('a[href]') || convEl;
                convEl.scrollIntoView({ block: 'nearest' });
                clickTarget.click();

                const entered = await waitForCondition(() => extractChatId(location.pathname) === chatId, 3500, 80);
                if (!entered) {
                    failed++;
                    continue;
                }

                await sleep(450);
                if (prevRouteChatId && prevRouteChatId !== chatId && prevDomSig) {
                    await waitForCondition(() => {
                        if (isMainChatLoading()) return true;
                        const curSig = extractCurrentChatMessagesFromDom()
                            .map((m) => `${m.role}:${(m.content || '').slice(0, 60)}`)
                            .join('|');
                        return curSig !== prevDomSig;
                    }, 2200, 80);
                }
                await waitForCondition(
                    () => !isMainChatLoading() && extractCurrentChatMessagesFromDom().length > 0,
                    8000,
                    140
                );

                let messages = extractCurrentChatMessagesFromDom();
                let lastScore = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
                for (let settle = 0; settle < 3; settle++) {
                    await sleep(320);
                    const nextMsgs = extractCurrentChatMessagesFromDom();
                    const nextScore = nextMsgs.reduce((sum, m) => sum + (m.content?.length || 0), 0);
                    if (nextMsgs.length === messages.length && nextScore === lastScore && !isMainChatLoading()) {
                        messages = nextMsgs;
                        break;
                    }
                    messages = nextMsgs;
                    lastScore = nextScore;
                }

                if (messages.length > 0) {
                    const title = extractCleanTitle(convEl);
                    await sendRuntimeMessage({
                        type: 'UPSERT_CHATS',
                        records: [
                            {
                                id: chatId,
                                title: title || undefined,
                                messages,
                                bodyFormat: 'markdown',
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

            const origId = extractChatId(originalPath);
            if (origId && extractChatId(location.pathname) !== origId) {
                const origEl = findConversationByChatId(getSidebarRoot(), origId);
                if (origEl) origEl.click();
            }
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

    async function restoreTitleFromBackupItem(
        item,
        { allowScrollSearch = false, batchContext = null, sidebarMap = null, allowUi = true } = {}
    ) {
        const canonical = canonicalChatId(item?.id);
        const targetTitle = String(item?.title || '').trim();
        if (!canonical || !targetTitle) {
            return { ok: false, reason: 'invalid_item' };
        }

        const chatsMap = batchContext?.chatsMap || (await getChatsMap());
        const stored = chatsMap[canonical];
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

        const targetLocalTimestamp = item.localTimestamp || null;
        const targetLocalTags = Array.isArray(item.localTags) ? item.localTags : [];
        const targetAppliedTags =
            Array.isArray(item.appliedTags) && item.appliedTags.length > 0 ? item.appliedTags : null;

        let method = 'local';
        if (currentTitle !== targetTitle) {
            if (!convEl && !currentTitle) {
                return { ok: false, reason: 'not_found' };
            }
            const res = await executeRenameForChat(canonical, convEl, targetTitle, {
                allowScrollSearch,
                allowUi,
                sidebarMap,
            });
            if (!res.ok) {
                return res;
            }
            method = res.method;
        }

        const record = {
            id: canonical,
            title: targetTitle,
            titleSource: currentTitle !== targetTitle ? 'rename' : stored?.titleSource || 'dom',
            lastRename: null,
            localTimestamp: targetLocalTimestamp,
            localTags: targetLocalTags,
            appliedTags: targetAppliedTags,
        };
        const shouldBeProcessed = hasTimestamp(targetTitle, state.settings) || Boolean(targetLocalTimestamp);
        await persistRenameOutcome(
            record,
            shouldBeProcessed ? { markProcessed: true } : { unmarkProcessed: true },
            batchContext
        );
        return { ok: true, newTitle: targetTitle, method };
    }

    async function runBatchOperation({
        action,
        chatIds = [],
        restoreItems = [],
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
            const chatsMap = await getChatsMap();
            const restoreItemById = new Map();
            if (action === 'restore_titles' && Array.isArray(restoreItems)) {
                for (const it of restoreItems) {
                    const id = canonicalChatId(it?.id);
                    if (id && it?.title) restoreItemById.set(id, { ...it, id });
                }
            }
            let targets =
                action === 'restore_titles'
                    ? Array.from(restoreItemById.keys())
                    : Array.from(new Set((chatIds || []).map(canonicalChatId).filter(Boolean)));

            if (action !== 'restore_titles' && scope && scope !== 'selected') {
                const { entries } = await collectAllSidebarEntriesForReconcile();
                const entryById = new Map(entries.map((e) => [e.id, e]));
                const allIds = Array.from(new Set([...entries.map((e) => e.id), ...Object.keys(chatsMap)]));
                targets = [];

                for (const id of allIds) {
                    const entry = entryById.get(id);
                    const stored = chatsMap[id];
                    const title = entry?.title || stored?.title || '';
                    if (!title || PLACEHOLDER_TITLES.has(title.toLowerCase())) continue;

                    const titleHasTs = hasTimestamp(title, state.settings);
                    const hasAnyTs = titleHasTs || Boolean(stored?.localTimestamp);
                    const titleTags = extractTagsFromTitle(title, state.settings, stored?.appliedTags);
                    const hasAnyTag =
                        titleTags.length > 0 || (Array.isArray(stored?.localTags) && stored.localTags.length > 0);

                    if (scope === 'untimestamped' && !hasAnyTs) {
                        targets.push(id);
                    } else if (scope === 'all_timestamped' && hasAnyTs) {
                        targets.push(id);
                    } else if (scope === 'all') {
                        targets.push(id);
                    } else if (scope === 'all_tagged' && hasAnyTag) {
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

            batchContext = {
                chatsMap,
                pendingUpserts: new Map(),
                pendingProcessed: new Set(),
                pendingUnprocessed: new Set(),
            };

            const sidebarMap = buildSidebarElementsMap();
            const isLocalOnlyMode = state.settings.tagSyncMode === 'local_only';
            const hasAnyGeminiSideBadgeToStrip =
                (action === 'remove_timestamp' &&
                    targets.some((id) => {
                        const stored = chatsMap[id];
                        const t = stored?.title || '';
                        if (!t) return true;
                        if (hasTimestamp(t, state.settings)) return true;
                        if (alsoRemoveTags && extractTagsFromTitle(t, state.settings, stored?.appliedTags).length > 0) {
                            return true;
                        }
                        return false;
                    })) ||
                (action === 'set_tag' &&
                    String(tag || '').trim() === '' &&
                    targets.some((id) => {
                        const stored = chatsMap[id];
                        const t = stored?.title || '';
                        return !t || extractTagsFromTitle(t, state.settings, stored?.appliedTags).length > 0;
                    }));

            const isPureLocalBatch =
                (isLocalOnlyMode &&
                    (action === 'add_timestamp' || (action === 'set_tag' && String(tag || '').trim() !== ''))) ||
                ((action === 'remove_timestamp' || (action === 'set_tag' && String(tag || '').trim() === '')) &&
                    !hasAnyGeminiSideBadgeToStrip);

            if (!isPureLocalBatch) {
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
                if (action === 'restore_titles') {
                    const item = restoreItemById.get(id);
                    return restoreTitleFromBackupItem(item, {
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

            if (isPureLocalBatch) {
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

                // 剩余条目走低并发 RPC 通道，RPC 失败的进入 UI 兜底队列串行处理
                const uiFallbackIds = [];
                if (cursor < total && !state.batchState.cancelled) {
                    if (state.rpcTemplate?.rpcId) {
                        const RPC_CONCURRENCY = 2;
                        const remaining = targets.slice(cursor);
                        let nextIdx = 0;

                        const worker = async (workerSlot) => {
                            if (workerSlot > 0) await sleep(50 * workerSlot);
                            while (!state.batchState.cancelled) {
                                const myIdx = nextIdx++;
                                if (myIdx >= remaining.length) return;
                                const id = remaining[myIdx];
                                const res = await runOne(id, { allowUi: false, allowScrollSearch: false });
                                if (res?.needsUiFallback) {
                                    uiFallbackIds.push(id);
                                } else {
                                    recordResult(res, id);
                                    await sleep(45);
                                }
                            }
                        };

                        const workerCount = Math.min(RPC_CONCURRENCY, remaining.length);
                        await Promise.all(Array.from({ length: workerCount }, (_, slot) => worker(slot)));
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
            let title = convEl ? extractCleanTitle(convEl) : '';
            if (!title && state.settings.tagSyncMode === 'local_only') {
                title = state.capturedMeta.get(chatId)?.title || extractCurrentPageHeaderTitle() || '';
            }
            if (convEl || title) {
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
                            includeDefaultTag: true,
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
            title: '仅给当前对话补加时间戳 (Alt+Shift+T)',
            textContent: '🕒 加时间戳',
        });
        renameBtn.addEventListener('click', () => {
            renameConversationWithTimestamp(extractChatId(location.pathname), { manual: true });
        });

        const removeTsBtn = createEl('button', {
            type: 'button',
            title: '仅移除当前对话的时间戳（保留标签）',
            textContent: '↩️ 移时间戳',
        });
        removeTsBtn.addEventListener('click', () => {
            removeTimestampFromChat(extractChatId(location.pathname), { manual: true, alsoRemoveTags: false });
        });

        const removeTagBtn = createEl('button', {
            type: 'button',
            title: '仅移除当前对话的标签（保留时间戳）',
            textContent: '🧹 移标签',
        });
        removeTagBtn.addEventListener('click', () => {
            setChatTagOnPage(extractChatId(location.pathname), { tag: '', manual: true });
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

        wrap = createEl('div', { id: 'gemini-ts-floating-wrap' }, [renameBtn, removeTsBtn, removeTagBtn, managerBtn]);
        document.body.appendChild(wrap);
    }

    function checkPendingDeleteRemoval() {
        if (!state.lastPendingDelete) return;
        if (Date.now() - state.lastPendingDelete.at > 12000) {
            state.lastPendingDelete = null;
            return;
        }
        const targetId = state.lastPendingDelete.chatId;
        const sidebar = getSidebarRoot();
        if (!sidebar) return;
        const stillInSidebar = findConversationByChatId(sidebar, targetId);
        if (!stillInSidebar) {
            state.lastPendingDelete = null;
            state.capturedMeta.delete(targetId);
            state.processedIds.delete(targetId);
            sendRuntimeMessage({ type: 'DELETE_CHATS', ids: [targetId] });
            log('检测到 Gemini 对话已被删除，已同步移除本地索引:', targetId);
        }
    }

    function bindUiAndRouteTrackers() {
        document.addEventListener(
            'pointerdown',
            (e) => {
                const sidebar = getSidebarRoot();
                if (sidebar && sidebar.contains(e.target)) {
                    const rowItem = e.target.closest(SELECTORS.conversationList) ||
                        e.target.closest('a[href], [data-test-id="conversation"], [role="listitem"], button');
                    if (rowItem) {
                        const rowChatId = getElementChatId(rowItem);
                        if (rowChatId) {
                            state.lastMenuContextChatId = rowChatId;
                        }
                        const text = (rowItem.textContent || '').trim();
                        const isNewChatBtn = text.includes('发起新对话') || /new chat/i.test(text);
                        state.lastSidebarNavClick = { time: Date.now(), chatId: rowChatId, isNewChatBtn };
                    }
                    return;
                }

                // 若用户在菜单中点击“删除 / Delete”，标记待删除对话 ID 以便确认后立即从索引移除
                const menuItem = e.target.closest?.(SELECTORS.menuItem);
                if (menuItem && menuItem.closest(SELECTORS.menuPanel)) {
                    const clone = menuItem.cloneNode(true);
                    clone.querySelectorAll(SELECTORS.menuItemNoise).forEach((n) => n.remove());
                    const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
                    if (/^(删除|永久删除|Delete)$/i.test(text) || /删除|Delete/i.test(text)) {
                        const targetId = state.lastMenuContextChatId || extractChatId(location.pathname);
                        if (targetId) {
                            state.lastPendingDelete = { chatId: canonicalChatId(targetId), at: Date.now() };
                        }
                    }
                }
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
                        state.lastPromptSubmitChatId = extractChatId(location.pathname);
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
                    state.lastPromptSubmitChatId = extractChatId(location.pathname);
                    scheduleSync(2500);
                } else if (state.lastPendingDelete) {
                    setTimeout(checkPendingDeleteRemoval, 450);
                    setTimeout(checkPendingDeleteRemoval, 1400);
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
            reconcileOptimisticSidebarTitles();
            checkPendingDeleteRemoval();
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
            if (msg.type === 'TRIGGER_TAG_CURRENT') {
                setChatTagOnPage(extractChatId(location.pathname), {
                    tag: msg.tag || '',
                    manual: true,
                }).then(sendResponse);
                return true;
            }
            if (msg.type === 'SYNC_NOW') {
                syncVisibleChatsToStorage({
                    forceMessages: true,
                    fullReconcile: Boolean(msg.fullReconcile),
                    rpcFullIfReady: Boolean(msg.rpcFullIfReady),
                }).then((syncRes) => sendResponse({ ok: true, ...(syncRes || {}) }));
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
            if (changes[STORAGE_KEYS.LIST_RPC_TEMPLATE]) {
                state.listRpcTemplate = changes[STORAGE_KEYS.LIST_RPC_TEMPLATE].newValue || null;
                if (state.listRpcTemplate?.rpcId) {
                    postPageBridge('SEED_LIST_RPC_TEMPLATE', { template: state.listRpcTemplate });
                }
            }
            if (changes[STORAGE_KEYS.DETAIL_RPC_TEMPLATE]) {
                state.detailRpcTemplate = changes[STORAGE_KEYS.DETAIL_RPC_TEMPLATE].newValue || null;
                if (state.detailRpcTemplate?.rpcId) {
                    postPageBridge('SEED_DETAIL_RPC_TEMPLATE', { template: state.detailRpcTemplate });
                }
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

        const [settings, processed, rpcTemplate, listRpcTemplate, detailRpcTemplate] = await Promise.all([
            getSettings(),
            getProcessedIds(),
            getRpcTemplate(),
            getListRpcTemplate(),
            getDetailRpcTemplate(),
        ]);
        state.settings = settings;
        state.processedIds = new Set(processed.map(canonicalChatId));
        state.rpcTemplate = rpcTemplate;
        state.listRpcTemplate = listRpcTemplate;
        state.detailRpcTemplate = detailRpcTemplate;

        if (listRpcTemplate?.rpcId) {
            postPageBridge('SEED_LIST_RPC_TEMPLATE', { template: listRpcTemplate });
        }
        if (detailRpcTemplate?.rpcId) {
            postPageBridge('SEED_DETAIL_RPC_TEMPLATE', { template: detailRpcTemplate });
        }
        postPageBridge('GET_PAGE_LIST_STATE');

        syncFloatingBar();
        scanInitialInlineScripts();
        scheduleSync(700);
        setTimeout(() => {
            syncVisibleChatsToStorage({ rpcFullIfReady: true });
        }, 1200);
        log('Gemini 扩展内容脚本已初始化', { currentPath: state.currentPath });
    }

    init();
})();
