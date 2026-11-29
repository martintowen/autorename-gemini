// ==UserScript==
// @name         Gemini 对话自动添加时间戳
// @namespace    https://github.com/local/gemini-auto-timestamp
// @version      1.2.0
// @description  每次在网页版 Gemini 新开对话并自动生成标题后，自动在标题前添加时间戳；支持多种时间格式、设置面板，以及给当前对话手动补加时间戳。
// @author       Antigravity
// @match        https://gemini.google.com/*
// @icon         https://www.gstatic.com/lamda/images/gemini_sparkle_v002_d4735304ff6292a690345.svg
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // =========================================================================
    // 1. 常量配置与选择器集中管理
    // =========================================================================

    const STORAGE_KEYS = {
        SETTINGS: 'gemini_ts_settings_v1',
        PROCESSED_IDS: 'gemini_ts_processed_ids_v1',
    };

    const MAX_PROCESSED_HISTORY = 500;
    const TITLE_WATCH_TIMEOUT_MS = 45000;
    const TITLE_POLL_INTERVAL_MS = 400;
    const ROUTE_POLL_INTERVAL_MS = 400;

    const FORMAT_PRESETS = {
        bracket_hm: {
            label: '[2026-11-28 23:26] 标题',
            template: '[YYYY-MM-DD HH:mm] ',
        },
        bracket_hms: {
            label: '[2026-11-28 23:26:45] 标题',
            template: '[YYYY-MM-DD HH:mm:ss] ',
        },
        pipe_hm: {
            label: '2026-11-28 23:26 | 标题',
            template: 'YYYY-MM-DD HH:mm | ',
        },
        short_bracket: {
            label: '[11-28 23:26] 标题',
            template: '[MM-DD HH:mm] ',
        },
        compact: {
            label: '20261128_2326 标题',
            template: 'YYYYMMDD_HHmm ',
        },
        custom: {
            label: '自定义模板',
            template: '[YYYY/MM/DD HH:mm] ',
        },
    };

    const DEFAULT_SETTINGS = {
        enabled: true,
        formatKey: 'bracket_hm',
        customTemplate: '[YYYY/MM/DD HH:mm] ',
        stabilizeDelayMs: 2500,
        showFloatingButton: false,
        debug: false,
    };

    const PLACEHOLDER_TITLES = new Set([
        '',
        '新对话',
        '新的对话',
        '新建对话',
        '发起新对话',
        '未命名',
        'new chat',
        'untitled',
        'loading...',
        '加载中...',
    ]);

    const EXCLUDED_SIDEBAR_LABELS = new Set([
        '发起新对话',
        'new chat',
        '库',
        'library',
        '已安排',
        'scheduled',
        '学生',
        'student',
        '更多',
        'more',
        '新建笔记本',
        '归档',
        '设置和帮助',
        'settings & help',
    ]);

    const TIMESTAMP_PREFIX_PATTERNS = [
        /^\[\d{2,4}[-/年]\d{1,2}[-/月]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\]/,
        /^\[\d{1,2}[-/]\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?\]/,
        /^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?\s*[|｜\-–—]/,
        /^\d{6,8}[_-]\d{4,6}\s+/,
    ];

    const SELECTORS = {
        sidebarPrimary: ['bard-sidenav', 'side-navigation', '[data-test-id="side-nav"]', 'mat-sidenav'],
        sidebarFallback: 'nav, aside, [role="navigation"], [class*="sidenav"], [class*="side-nav"]',
        sidebarToggle: [
            'button[data-test-id="side-nav-menu-button"]',
            'button[aria-label*="主菜单"]',
            'button[aria-label*="展开"]',
            'button[aria-label*="菜单"]',
            'button[aria-label*="Main menu"]',
            'button[aria-label*="Expand"]',
        ],
        conversationList:
            '[data-test-id="conversation"], .conversation, [class*="conversation-item"], a[href*="/app/"]',
        conversationAttr:
            '[data-test-id="conversation"], [data-conversation-id], [jslog], [role="listitem"], [role="button"]',
        activeConversation: [
            'a[aria-current="page"]',
            '[aria-current="page"]',
            '[aria-current="true"]',
            '[data-test-id="conversation"].selected',
            '[data-test-id="conversation"][aria-selected="true"]',
            '.conversation.selected',
            '.selected[role="listitem"]',
            '[class*="conversation"][class*="selected"]',
            '[class*="conversation"][class*="active"]',
        ],
        conversationTitle: [
            '.conversation-title',
            '[data-test-id="conversation-title"]',
            '[class*="conversation-title"]',
            '[class*="title-text"]',
            '.gds-label-l',
        ],
        titleNoise: [
            'mat-icon',
            '.mat-icon',
            '.material-symbols-outlined',
            '.material-icons',
            '.google-symbols',
            '[fonticon]',
            'button',
            'svg',
            '[role="img"]',
            '[aria-hidden="true"]',
        ].join(','),
        moreButton: [
            'button[data-test-id="actions-menu-button"]',
            'button[aria-haspopup="menu"]',
            'button[aria-label*="更多"]',
            'button[aria-label*="选项"]',
            'button[aria-label*="操作"]',
            'button[aria-label*="菜单"]',
            'button[aria-label*="More"]',
            'button[aria-label*="options"]',
            'button[aria-label*="Actions"]',
        ],
        menuPanel: '.cdk-overlay-pane [role="menu"], .mat-mdc-menu-panel, [role="menu"]',
        menuItem: '[role="menuitem"], button.mat-mdc-menu-item, button, a, [tabindex]',
        menuItemNoise: 'mat-icon, .mat-icon, .google-symbols, .material-symbols-outlined, svg',
        dialogOverlay: '.cdk-overlay-pane [role="dialog"], [role="dialog"], mat-dialog-container, .cdk-overlay-pane',
        dialogInput: 'input:not([type="hidden"]):not([type="search"]), textarea',
    };

    // =========================================================================
    // 2. 运行时状态与存储读写
    // =========================================================================

    const state = {
        settings: loadSettings(),
        menuCommandIds: [],
        isRenaming: false,
        activeWatchTask: null,
        currentPath: location.pathname,
        wasOnNewChat: isNewChatPath(location.pathname),
        lastSidebarNavClick: { time: 0, chatId: null, isNewChatBtn: false },
        lastPromptSubmitTime: 0,
    };

    function loadSettings() {
        try {
            const saved = GM_getValue(STORAGE_KEYS.SETTINGS, null);
            return { ...DEFAULT_SETTINGS, ...(saved || {}) };
        } catch {
            return { ...DEFAULT_SETTINGS };
        }
    }

    function saveSettings(next) {
        state.settings = { ...state.settings, ...next };
        GM_setValue(STORAGE_KEYS.SETTINGS, state.settings);
        registerMenuCommands();
        syncFloatingButton();
    }

    function getProcessedIds() {
        const list = GM_getValue(STORAGE_KEYS.PROCESSED_IDS, []);
        return Array.isArray(list) ? list : [];
    }

    function markChatProcessed(chatId) {
        if (!chatId) return;
        const list = getProcessedIds().filter((id) => id !== chatId);
        list.push(chatId);
        if (list.length > MAX_PROCESSED_HISTORY) {
            list.splice(0, list.length - MAX_PROCESSED_HISTORY);
        }
        GM_setValue(STORAGE_KEYS.PROCESSED_IDS, list);
    }

    function isChatProcessed(chatId) {
        return Boolean(chatId && getProcessedIds().includes(chatId));
    }

    // =========================================================================
    // 3. 基础工具与时间格式化
    // =========================================================================

    function log(...args) {
        if (state.settings.debug) {
            console.log('[Gemini时间戳]', ...args);
        }
    }

    function warn(...args) {
        console.warn('[Gemini时间戳]', ...args);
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

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function escapeRegExp(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function getActiveTemplate() {
        if (state.settings.formatKey === 'custom') {
            return state.settings.customTemplate || DEFAULT_SETTINGS.customTemplate;
        }
        return (FORMAT_PRESETS[state.settings.formatKey] || FORMAT_PRESETS.bracket_hm).template;
    }

    function formatTimestamp(date = new Date(), template = getActiveTemplate()) {
        const yyyy = String(date.getFullYear());
        const tokens = {
            YYYY: yyyy,
            YY: yyyy.slice(-2),
            MM: pad2(date.getMonth() + 1),
            DD: pad2(date.getDate()),
            HH: pad2(date.getHours()),
            mm: pad2(date.getMinutes()),
            ss: pad2(date.getSeconds()),
        };
        return template.replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) => tokens[t]);
    }

    function templateToRegex(template) {
        const pattern = escapeRegExp(template).replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) =>
            t === 'YYYY' ? '\\d{4}' : '\\d{2}'
        );
        return new RegExp('^' + pattern.trimStart());
    }

    function hasTimestampPrefix(title) {
        if (!title) return false;
        const trimmed = title.trim();
        if (TIMESTAMP_PREFIX_PATTERNS.some((re) => re.test(trimmed))) {
            return true;
        }
        try {
            return templateToRegex(getActiveTemplate()).test(trimmed);
        } catch {
            return false;
        }
    }

    // =========================================================================
    // 4. 路由解析
    // =========================================================================

    function stripAccountPrefix(pathname) {
        return pathname.replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
    }

    function extractChatId(pathname) {
        const normalized = stripAccountPrefix(pathname).replace(/\/+$/, '');
        const appMatch = normalized.match(/^\/app\/([^/?#]+)$/);
        if (appMatch) return appMatch[1];

        const gemMatch = normalized.match(/^\/gem\/[^/]+\/([^/?#]+)$/);
        return gemMatch ? gemMatch[1] : null;
    }

    function isNewChatPath(pathname) {
        const normalized = stripAccountPrefix(pathname).replace(/\/+$/, '');
        return normalized === '' || normalized === '/' || normalized === '/app' || /^\/gem\/[^/]+$/.test(normalized);
    }

    // =========================================================================
    // 5. 页面 Toast 提示与通用 DOM 工具
    // =========================================================================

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

    /** 使用原生 DOM API 创建节点，避免触发页面的 TrustedHTML CSP 限制。 */
    function createEl(tag, attrs = {}, children = []) {
        const el = document.createElement(tag);
        for (const [key, val] of Object.entries(attrs)) {
            if (key === 'className') el.className = val;
            else if (key === 'textContent') el.textContent = val;
            else if (key === 'style' && typeof val === 'object') Object.assign(el.style, val);
            else if (key === 'checked') el.checked = Boolean(val);
            else if (key === 'value') el.value = val;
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

    // =========================================================================
    // 6. 侧边栏对话定位与标题提取
    // =========================================================================

    function getSidebarRoot() {
        for (const sel of SELECTORS.sidebarPrimary) {
            const el = document.querySelector(sel);
            if (el && el.getBoundingClientRect().height > 200) {
                return el;
            }
        }

        // 基于左侧视觉位置与文案特征兜底定位侧边栏（兼容改版标签）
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
        if (convId) return convId;

        const href = el.getAttribute?.('href') || el.querySelector?.('a[href]')?.getAttribute('href') || '';
        if (!href) return null;

        try {
            return extractChatId(new URL(href, location.origin).pathname);
        } catch {
            return null;
        }
    }

    function getConversationListElements(sidebar = getSidebarRoot()) {
        return Array.from(sidebar.querySelectorAll(SELECTORS.conversationList)).filter(
            (el) => isElementVisible(el) && isConversationCandidate(el)
        );
    }

    function findConversationByChatId(sidebar, chatId) {
        const idPattern = new RegExp(`(?:^|/)${escapeRegExp(chatId)}(?:$|[/?#])`);
        const links = Array.from(sidebar.querySelectorAll('a[href]'));
        for (const link of links) {
            if (idPattern.test(link.getAttribute('href') || '')) {
                return link;
            }
        }

        // Gemini Angular 节点常在 jslog 或 data-* 属性中携带 chatId
        const attrCandidates = Array.from(sidebar.querySelectorAll(SELECTORS.conversationAttr));
        for (const el of attrCandidates) {
            const convId = el.getAttribute('data-conversation-id') || '';
            const jslog = el.getAttribute('jslog') || '';
            if (convId === chatId || jslog.includes(chatId)) {
                return el;
            }
        }
        return null;
    }

    function findConversationElement(chatId, { allowFirstFallback = false, ignoreEl = null } = {}) {
        const sidebar = getSidebarRoot();

        // 1. 通过 href / data-* / jslog 中的 chatId 精确匹配
        if (chatId) {
            const exact = findConversationByChatId(sidebar, chatId);
            if (exact) return exact;
        }

        const isCompatibleWithTarget = (el) => {
            if (!el || el === ignoreEl) return false;
            if (!chatId) return true;
            const foundId = getElementChatId(el);
            return !foundId || foundId === chatId;
        };

        // 2. 通过常见激活/选中态属性或类名匹配
        for (const sel of SELECTORS.activeConversation) {
            const el = sidebar.querySelector(sel);
            if (el && isConversationCandidate(el) && isCompatibleWithTarget(el)) {
                return el;
            }
        }

        // 3. 通过侧边栏高亮背景色识别当前选中对话（适配无 selected 类名的新版 UI）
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

        // 4. 若是刚创建的新对话且以上都没命中，仅在首行是新节点且非旧对话时兜底
        if (allowFirstFallback && convList.length > 0 && isCompatibleWithTarget(convList[0])) {
            return convList[0];
        }

        return null;
    }

    function getRowAncestors(convEl) {
        const list = [];
        let cur = convEl;
        for (let i = 0; i < 5 && cur && cur !== document.body; i++) {
            const rect = cur.getBoundingClientRect();
            // 单行对话项高度一般不超过 96px，避免向上爬到整个列表容器
            if (rect.height > 0 && rect.height <= 96) {
                list.push(cur);
            } else if (list.length > 0) {
                break;
            }
            cur = cur.parentElement;
        }
        return list.length > 0 ? list : [convEl];
    }

    // =========================================================================
    // 7. 官方 UI 重命名自动化流程
    // =========================================================================

    /** 不传 view 参数，避免 Tampermonkey 沙箱代理 window 导致 MouseEvent 构造失败。 */
    function triggerHover(el) {
        if (!el) return;
        const events = ['pointerenter', 'pointerover', 'mouseenter', 'mouseover', 'mousemove'];
        for (const type of events) {
            try {
                const isPointer = type.startsWith('pointer');
                const Ctor = isPointer && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
                el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true }));
            } catch {
                // 忽略个别浏览器事件构造差异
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

        // 兜底：单行内最右侧的小图标按钮
        for (const container of rowAncestors) {
            const smallBtns = Array.from(container.querySelectorAll('button')).filter((b) => {
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.width <= 48 && r.height > 0 && r.height <= 48;
            });
            if (smallBtns.length > 0) {
                return smallBtns[smallBtns.length - 1];
            }
        }
        return null;
    }

    function getOpenMenuPanel() {
        const panels = Array.from(document.querySelectorAll(SELECTORS.menuPanel));
        return panels.find((p) => isElementVisible(p)) || null;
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
        const overlayContainers = Array.from(document.querySelectorAll(SELECTORS.dialogOverlay)).filter((d) =>
            isElementVisible(d)
        );
        for (const container of overlayContainers) {
            const input = container.querySelector(SELECTORS.dialogInput);
            if (input && isElementVisible(input)) {
                return {
                    input,
                    dialog: container.closest(SELECTORS.dialogOverlay) || container,
                };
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
            const win = input.ownerDocument?.defaultView || window;
            const proto = input.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor?.set) {
                descriptor.set.call(input, value);
            } else {
                input.value = value;
            }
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

    function notifyRenameFailure(manual, message, ...logArgs) {
        showToast(manual ? message : `自动加时间戳失败：${message}`, 'error');
        if (logArgs.length > 0) {
            warn(...logArgs);
        }
    }

    async function openConversationActionMenu(convEl, rowAncestors, manual) {
        convEl.scrollIntoView({ block: 'nearest' });
        for (const el of rowAncestors) {
            triggerHover(el);
        }
        await sleep(160);

        const moreBtn = await waitForCondition(() => findMoreMenuButton(rowAncestors), 1500, 70);
        if (!moreBtn) {
            notifyRenameFailure(manual, '未找到该对话的“更多(⋮)”操作按钮，请按 F12 打开控制台反馈。', '未找到更多操作按钮, rowAncestors:', rowAncestors);
            return null;
        }

        moreBtn.click();
        const menuPanel = await waitForCondition(getOpenMenuPanel, 2200, 50);
        if (!menuPanel) {
            notifyRenameFailure(manual, '未能打开对话操作菜单。');
            return null;
        }
        return menuPanel;
    }

    async function openRenameDialogFromMenu(menuPanel, rowAncestors, manual) {
        const renameItem = findRenameMenuItem(menuPanel);
        if (!renameItem) {
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            notifyRenameFailure(manual, '菜单中未找到“重命名 / Rename”选项。');
            return null;
        }

        renameItem.click();
        const inputCtx = await waitForCondition(() => findRenameInput(rowAncestors), 2200, 50);
        if (!inputCtx) {
            notifyRenameFailure(manual, '未能打开重命名输入框。');
            return null;
        }
        return inputCtx;
    }

    async function submitRenameInput(input, dialog, newTitle) {
        setNativeInputValue(input, newTitle);
        await sleep(150);

        const confirmBtn = findConfirmButton(dialog);
        if (confirmBtn && !confirmBtn.disabled) {
            confirmBtn.click();
        } else {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }

        if (dialog) {
            await waitForCondition(() => !isElementVisible(dialog), 2200, 80);
        }
    }

    async function renameConversationWithTimestamp(chatId, { manual = false, allowFirstFallback = false } = {}) {
        if (state.isRenaming) {
            if (manual) showToast('正在处理重命名，请稍候…', 'info');
            return false;
        }
        if (!chatId) {
            if (manual) showToast('当前是空白新对话，请先发送消息生成对话后再补加。', 'warn');
            return false;
        }

        state.isRenaming = true;
        try {
            await ensureSidebarExpanded();

            const convEl = findConversationElement(chatId, { allowFirstFallback });
            if (!convEl) {
                notifyRenameFailure(manual, '未在左侧边栏找到当前对话，请展开侧边栏后重试。', '未找到侧边栏对话元素:', chatId);
                return false;
            }

            const originalTitle = extractCleanTitle(convEl);
            if (!originalTitle || PLACEHOLDER_TITLES.has(originalTitle.toLowerCase())) {
                if (manual) showToast('对话标题尚未生成，请稍等几秒后再试。', 'warn');
                log('标题仍为占位词:', originalTitle);
                return false;
            }

            if (hasTimestampPrefix(originalTitle)) {
                markChatProcessed(chatId);
                if (manual) showToast(`当前标题已包含时间戳：${originalTitle}`, 'info');
                log('已有时间戳前缀，跳过:', originalTitle);
                return true;
            }

            const newTitle = `${formatTimestamp(new Date())}${originalTitle}`;
            const rowAncestors = getRowAncestors(convEl);

            const menuPanel = await openConversationActionMenu(convEl, rowAncestors, manual);
            if (!menuPanel) return false;

            const inputCtx = await openRenameDialogFromMenu(menuPanel, rowAncestors, manual);
            if (!inputCtx) return false;

            await submitRenameInput(inputCtx.input, inputCtx.dialog, newTitle);

            markChatProcessed(chatId);
            showToast(`已重命名：${newTitle}`, 'success', 3600);
            log('重命名成功:', { chatId, originalTitle, newTitle });
            return true;
        } catch (err) {
            warn('重命名过程异常:', err);
            showToast(`添加时间戳失败：${err.message || '未知错误'}`, 'error');
            return false;
        } finally {
            state.isRenaming = false;
        }
    }

    // =========================================================================
    // 8. 新对话监听与 SPA 路由监控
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

        // 记录进入新对话前的顶部旧对话，防止新条目尚未渲染时误把旧对话当成新对话
        const previousTopEl = getConversationListElements()[0] || null;
        const previousTopId = getElementChatId(previousTopEl);
        const ignoreEl = previousTopEl && previousTopId !== chatId ? previousTopEl : null;

        log('检测到新对话，开始等待自动总结标题:', { chatId, previousTopId });
        const startTime = Date.now();
        let lastSeenTitle = '';
        let lastChangeTime = 0;

        while (!task.cancelled && Date.now() - startTime < TITLE_WATCH_TIMEOUT_MS) {
            if (!state.settings.enabled) return;
            if (extractChatId(location.pathname) !== chatId) {
                log('用户已切换离开当前对话，取消等待:', chatId);
                return;
            }

            const convEl = findConversationElement(chatId, { allowFirstFallback: true, ignoreEl });
            if (convEl) {
                const title = extractCleanTitle(convEl);
                const isValidTitle = title && !PLACEHOLDER_TITLES.has(title.toLowerCase());

                if (isValidTitle) {
                    if (hasTimestampPrefix(title)) {
                        markChatProcessed(chatId);
                        return;
                    }
                    if (title !== lastSeenTitle) {
                        lastSeenTitle = title;
                        lastChangeTime = Date.now();
                        log('捕获到候选标题，等待稳定:', title);
                    } else if (Date.now() - lastChangeTime >= Number(state.settings.stabilizeDelayMs || 2500)) {
                        log('标题已稳定，准备自动加时间戳:', title);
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
        log('等待新对话标题超时或被取消:', chatId);
    }

    function handleRouteChange(nextPath) {
        if (nextPath === state.currentPath) return;
        const prevPath = state.currentPath;
        state.currentPath = nextPath;

        const nextChatId = extractChatId(nextPath);
        const nextIsNewChat = isNewChatPath(nextPath);

        log('路由变化:', {
            prevPath,
            nextPath,
            wasOnNewChat: state.wasOnNewChat,
            nextChatId,
            lastPromptSubmitTime: state.lastPromptSubmitTime,
        });

        if (nextIsNewChat) {
            cancelActiveWatch();
            state.wasOnNewChat = true;
            state.lastSidebarNavClick = { time: 0, chatId: null, isNewChatBtn: false };
            return;
        }

        if (nextChatId && state.settings.enabled) {
            const { time, chatId, isNewChatBtn } = state.lastSidebarNavClick;
            const clickedExistingInSidebar =
                !isNewChatBtn && Date.now() - time < 1800 && (!chatId || chatId === nextChatId);
            const recentlySubmittedPrompt = Date.now() - state.lastPromptSubmitTime < 15000;

            if (
                (state.wasOnNewChat || recentlySubmittedPrompt) &&
                !clickedExistingInSidebar &&
                !isChatProcessed(nextChatId)
            ) {
                state.wasOnNewChat = false;
                watchAndAutoRenameNewChat(nextChatId);
                return;
            }
        }

        state.wasOnNewChat = false;
    }

    function bindSidebarClickTracker() {
        document.addEventListener(
            'pointerdown',
            (e) => {
                const sidebar = getSidebarRoot();
                if (!sidebar || !sidebar.contains(e.target)) return;
                const item = e.target.closest('a[href], [data-test-id="conversation"], [role="listitem"], button');
                if (!item) return;

                const text = (item.textContent || '').trim();
                const isNewChatBtn = text.includes('发起新对话') || /new chat/i.test(text);
                const href = item.getAttribute?.('href') || item.querySelector?.('a[href]')?.getAttribute('href') || '';
                const clickedId = href ? extractChatId(href) : null;

                state.lastSidebarNavClick = { time: Date.now(), chatId: clickedId, isNewChatBtn };
            },
            true
        );
    }

    function bindPromptSubmitTracker() {
        document.addEventListener(
            'keydown',
            (e) => {
                if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
                const target = e.target;
                if (
                    target &&
                    (target.getAttribute?.('contenteditable') === 'true' ||
                        target.tagName === 'TEXTAREA' ||
                        target.closest?.('rich-textarea, [role="textbox"]'))
                ) {
                    state.lastPromptSubmitTime = Date.now();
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
                }
            },
            true
        );
    }

    function bindHistoryListeners() {
        try {
            for (const method of ['pushState', 'replaceState']) {
                const raw = history[method];
                history[method] = function (...args) {
                    const ret = raw.apply(this, args);
                    handleRouteChange(location.pathname);
                    return ret;
                };
            }
        } catch {
            // 沙箱下忽略
        }

        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigatesuccess', () => handleRouteChange(location.pathname));
        }

        window.addEventListener('popstate', () => handleRouteChange(location.pathname));
        setInterval(() => handleRouteChange(location.pathname), ROUTE_POLL_INTERVAL_MS);
    }

    function setupRouteMonitor() {
        bindSidebarClickTracker();
        bindPromptSubmitTracker();
        bindHistoryListeners();
    }

    // =========================================================================
    // 9. 手动补加、设置面板与菜单控制
    // =========================================================================

    function triggerManualRename() {
        const chatId = extractChatId(location.pathname);
        renameConversationWithTimestamp(chatId, { manual: true, allowFirstFallback: false });
    }

    function createCheckboxRow(id, labelText, checked) {
        const input = createEl('input', { type: 'checkbox', id, checked });
        const row = createEl('label', { className: 'gemini-ts-row-check' }, [
            input,
            createEl('span', { textContent: labelText }),
        ]);
        return { input, row };
    }

    function createLabeledField(labelText, controlEl, extraAttrs = {}) {
        return createEl('label', { className: 'gemini-ts-field', ...extraAttrs }, [
            createEl('span', { textContent: labelText }),
            controlEl,
        ]);
    }

    function openSettingsModal() {
        try {
            const existing = document.getElementById('gemini-ts-modal-backdrop');
            if (existing) {
                existing.remove();
                return;
            }

            const closeBtn = createEl('button', {
                type: 'button',
                className: 'gemini-ts-close-btn',
                title: '关闭',
                textContent: '✕',
            });
            const header = createEl('div', { className: 'gemini-ts-modal-header' }, [
                createEl('h3', { textContent: '🕒 Gemini 对话时间戳设置' }),
                closeBtn,
            ]);

            const enabledCtl = createCheckboxRow('gts-enabled', '开启新对话自动添加时间戳', state.settings.enabled);

            const formatSelect = createEl('select', { id: 'gts-format' });
            for (const [key, item] of Object.entries(FORMAT_PRESETS)) {
                const opt = createEl('option', { value: key, textContent: item.label });
                if (state.settings.formatKey === key) opt.selected = true;
                formatSelect.appendChild(opt);
            }
            const formatField = createLabeledField('时间戳格式', formatSelect);

            const customInput = createEl('input', {
                type: 'text',
                id: 'gts-custom-template',
                placeholder: '[YYYY/MM/DD HH:mm] ',
                value: state.settings.customTemplate || '',
            });
            const customWrap = createLabeledField(
                '自定义模板（支持 YYYY / YY / MM / DD / HH / mm / ss）',
                customInput,
                {
                    id: 'gts-custom-wrap',
                    style: { display: state.settings.formatKey === 'custom' ? 'flex' : 'none' },
                }
            );

            const previewEl = createEl('code', { id: 'gts-preview-text' });
            const previewBox = createEl('div', { className: 'gemini-ts-preview' }, [
                createEl('span', { textContent: '效果预览：' }),
                previewEl,
            ]);

            const delayInput = createEl('input', {
                type: 'number',
                id: 'gts-delay',
                min: '500',
                max: '15000',
                step: '500',
                value: String(Number(state.settings.stabilizeDelayMs || 2500)),
            });
            const delayField = createLabeledField('标题稳定等待时间（毫秒，防止截断未总结完的标题）', delayInput);

            const floatingCtl = createCheckboxRow(
                'gts-floating',
                '在页面右下角显示快捷按钮（快捷键 Alt+Shift+T）',
                state.settings.showFloatingButton
            );
            const debugCtl = createCheckboxRow(
                'gts-debug',
                '输出调试日志到浏览器控制台（F12 Console）',
                state.settings.debug
            );

            const body = createEl('div', { className: 'gemini-ts-modal-body' }, [
                enabledCtl.row,
                formatField,
                customWrap,
                previewBox,
                delayField,
                floatingCtl.row,
                debugCtl.row,
            ]);

            const manualNowBtn = createEl('button', {
                type: 'button',
                className: 'gemini-ts-btn gemini-ts-btn-secondary',
                id: 'gts-manual-now',
                textContent: '立即给当前对话补加',
            });
            const cancelBtn = createEl('button', {
                type: 'button',
                className: 'gemini-ts-btn gemini-ts-btn-secondary',
                id: 'gts-cancel',
                textContent: '取消',
            });
            const saveBtn = createEl('button', {
                type: 'button',
                className: 'gemini-ts-btn gemini-ts-btn-primary',
                id: 'gts-save',
                textContent: '保存设置',
            });
            const footer = createEl('div', { className: 'gemini-ts-modal-footer' }, [
                manualNowBtn,
                createEl('div', { style: { flex: '1' } }),
                cancelBtn,
                saveBtn,
            ]);

            const modal = createEl(
                'div',
                {
                    className: 'gemini-ts-modal',
                    role: 'dialog',
                    'aria-modal': 'true',
                    'aria-label': 'Gemini 时间戳设置',
                },
                [header, body, footer]
            );
            const backdrop = createEl('div', { id: 'gemini-ts-modal-backdrop' }, [modal]);
            document.body.appendChild(backdrop);

            const updatePreview = () => {
                const key = formatSelect.value;
                customWrap.style.display = key === 'custom' ? 'flex' : 'none';
                const tpl = key === 'custom' ? customInput.value || '[YYYY/MM/DD HH:mm] ' : FORMAT_PRESETS[key].template;
                previewEl.textContent = `${formatTimestamp(new Date(), tpl)}量子力学基础介绍`;
            };

            formatSelect.addEventListener('change', updatePreview);
            customInput.addEventListener('input', updatePreview);
            updatePreview();

            const close = () => backdrop.remove();
            closeBtn.addEventListener('click', close);
            cancelBtn.addEventListener('click', close);
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop) close();
            });

            manualNowBtn.addEventListener('click', () => {
                close();
                triggerManualRename();
            });

            saveBtn.addEventListener('click', () => {
                const delayVal = Math.max(500, Math.min(15000, Number(delayInput.value) || 2500));
                saveSettings({
                    enabled: enabledCtl.input.checked,
                    formatKey: formatSelect.value,
                    customTemplate: customInput.value || DEFAULT_SETTINGS.customTemplate,
                    stabilizeDelayMs: delayVal,
                    showFloatingButton: floatingCtl.input.checked,
                    debug: debugCtl.input.checked,
                });
                close();
                showToast('设置已保存', 'success');
            });
        } catch (err) {
            warn('打开设置面板失败:', err);
            showToast(`打开设置面板失败：${err.message || err}`, 'error');
        }
    }

    function syncFloatingButton() {
        let wrap = document.getElementById('gemini-ts-floating-wrap');
        if (!state.settings.showFloatingButton) {
            if (wrap) wrap.remove();
            return;
        }
        if (wrap) return;

        const renameBtn = createEl('button', {
            id: 'gemini-ts-floating-btn',
            type: 'button',
            title: '给当前对话补加时间戳 (Alt+Shift+T)',
            textContent: '🕒 补加时间戳',
        });
        renameBtn.addEventListener('click', triggerManualRename);

        const gearBtn = createEl('button', {
            id: 'gemini-ts-floating-gear',
            type: 'button',
            title: '时间戳格式与设置',
            textContent: '⚙️',
        });
        gearBtn.addEventListener('click', openSettingsModal);

        wrap = createEl('div', { id: 'gemini-ts-floating-wrap' }, [renameBtn, gearBtn]);
        document.body.appendChild(wrap);
    }

    function registerMenuCommands() {
        for (const id of state.menuCommandIds) {
            try {
                GM_unregisterMenuCommand(id);
            } catch {
                // ignore
            }
        }

        state.menuCommandIds = [
            GM_registerMenuCommand('🕒 给当前对话补加时间戳 (Alt+Shift+T)', triggerManualRename),
            GM_registerMenuCommand('⚙️ 设置时间戳格式与选项', openSettingsModal),
            GM_registerMenuCommand(
                state.settings.enabled ? '🟢 自动添加：已开启（点击暂停）' : '⚪ 自动添加：已暂停（点击开启）',
                () => {
                    saveSettings({ enabled: !state.settings.enabled });
                    showToast(state.settings.enabled ? '已开启自动添加时间戳' : '已暂停自动添加时间戳', 'info');
                }
            ),
            GM_registerMenuCommand(
                state.settings.showFloatingButton ? '👁️ 隐藏右下角补加按钮' : '👁️ 显示右下角补加按钮',
                () => {
                    saveSettings({ showFloatingButton: !state.settings.showFloatingButton });
                }
            ),
        ];
    }

    function setupKeyboardShortcut() {
        document.addEventListener('keydown', (e) => {
            if (e.altKey && e.shiftKey && e.code === 'KeyT') {
                e.preventDefault();
                triggerManualRename();
            }
        });
    }

    // =========================================================================
    // 10. 样式注入与初始化入口
    // =========================================================================

    function injectStyles() {
        GM_addStyle(`
            #gemini-ts-toast-container {
                position: fixed;
                top: 16px;
                right: 20px;
                z-index: 2147483647;
                display: flex;
                flex-direction: column;
                gap: 8px;
                pointer-events: none;
            }
            .gemini-ts-toast {
                padding: 10px 14px;
                border-radius: 10px;
                font-size: 13px;
                line-height: 1.4;
                color: #fff;
                background: rgba(32, 33, 36, 0.92);
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
                opacity: 0;
                transform: translateY(-8px);
                transition: opacity 0.2s ease, transform 0.2s ease;
                max-width: 360px;
                word-break: break-word;
            }
            .gemini-ts-toast.show {
                opacity: 1;
                transform: translateY(0);
            }
            .gemini-ts-toast-success { background: rgba(24, 128, 56, 0.94); }
            .gemini-ts-toast-warn { background: rgba(227, 116, 0, 0.94); }
            .gemini-ts-toast-error { background: rgba(217, 48, 37, 0.94); }

            #gemini-ts-floating-wrap {
                position: fixed;
                right: 20px;
                bottom: 20px;
                z-index: 2147483000;
                display: flex;
                align-items: center;
                gap: 6px;
            }
            #gemini-ts-floating-btn,
            #gemini-ts-floating-gear {
                padding: 8px 13px;
                border-radius: 999px;
                border: 1px solid rgba(128, 134, 139, 0.35);
                background: rgba(255, 255, 255, 0.92);
                color: #1f1f1f;
                font-size: 12px;
                font-weight: 500;
                cursor: pointer;
                box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
                backdrop-filter: blur(8px);
                transition: transform 0.15s ease, box-shadow 0.15s ease;
            }
            #gemini-ts-floating-gear {
                padding: 8px 10px;
            }
            #gemini-ts-floating-btn:hover,
            #gemini-ts-floating-gear:hover {
                transform: translateY(-1px);
                box-shadow: 0 4px 14px rgba(0, 0, 0, 0.2);
            }
            @media (prefers-color-scheme: dark) {
                #gemini-ts-floating-btn,
                #gemini-ts-floating-gear {
                    background: rgba(40, 42, 46, 0.92);
                    color: #e3e3e3;
                    border-color: rgba(255, 255, 255, 0.18);
                }
            }

            #gemini-ts-modal-backdrop {
                position: fixed;
                inset: 0;
                z-index: 2147483646;
                background: rgba(0, 0, 0, 0.45);
                display: flex;
                align-items: center;
                justify-content: center;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
            }
            .gemini-ts-modal {
                width: 440px;
                max-width: calc(100vw - 32px);
                background: #ffffff;
                color: #1f1f1f;
                border-radius: 16px;
                box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
                overflow: hidden;
            }
            @media (prefers-color-scheme: dark) {
                .gemini-ts-modal {
                    background: #1e1f20;
                    color: #e3e3e3;
                    border: 1px solid #3c4043;
                }
            }
            .gemini-ts-modal-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 16px 20px;
                border-bottom: 1px solid rgba(128, 134, 139, 0.2);
            }
            .gemini-ts-modal-header h3 {
                margin: 0;
                font-size: 16px;
                font-weight: 600;
            }
            .gemini-ts-close-btn {
                border: none;
                background: transparent;
                color: inherit;
                font-size: 16px;
                cursor: pointer;
                padding: 4px 8px;
                border-radius: 6px;
            }
            .gemini-ts-close-btn:hover {
                background: rgba(128, 134, 139, 0.15);
            }
            .gemini-ts-modal-body {
                padding: 18px 20px;
                display: flex;
                flex-direction: column;
                gap: 14px;
                font-size: 13px;
            }
            .gemini-ts-row-check {
                display: flex;
                align-items: center;
                gap: 8px;
                cursor: pointer;
                user-select: none;
            }
            .gemini-ts-field {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .gemini-ts-field span {
                font-weight: 500;
                opacity: 0.88;
            }
            .gemini-ts-field select,
            .gemini-ts-field input {
                padding: 8px 10px;
                border-radius: 8px;
                border: 1px solid rgba(128, 134, 139, 0.4);
                background: transparent;
                color: inherit;
                font-size: 13px;
                outline: none;
            }
            .gemini-ts-field select option {
                background: #fff;
                color: #1f1f1f;
            }
            @media (prefers-color-scheme: dark) {
                .gemini-ts-field select option {
                    background: #2b2d30;
                    color: #e3e3e3;
                }
            }
            .gemini-ts-preview {
                padding: 10px 12px;
                border-radius: 8px;
                background: rgba(128, 134, 139, 0.12);
                font-size: 12px;
                word-break: break-all;
            }
            .gemini-ts-preview code {
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-weight: 600;
            }
            .gemini-ts-modal-footer {
                display: flex;
                align-items: center;
                gap: 8px;
                padding: 14px 20px;
                border-top: 1px solid rgba(128, 134, 139, 0.2);
            }
            .gemini-ts-btn {
                padding: 8px 14px;
                border-radius: 8px;
                border: none;
                font-size: 13px;
                font-weight: 500;
                cursor: pointer;
            }
            .gemini-ts-btn-primary {
                background: #1a73e8;
                color: #fff;
            }
            .gemini-ts-btn-primary:hover {
                background: #1765cc;
            }
            .gemini-ts-btn-secondary {
                background: rgba(128, 134, 139, 0.16);
                color: inherit;
            }
            .gemini-ts-btn-secondary:hover {
                background: rgba(128, 134, 139, 0.26);
            }
        `);
    }

    function init() {
        injectStyles();
        registerMenuCommands();
        syncFloatingButton();
        setupRouteMonitor();
        setupKeyboardShortcut();
        log('Gemini 自动时间戳脚本已初始化', {
            settings: state.settings,
            currentPath: state.currentPath,
            wasOnNewChat: state.wasOnNewChat,
        });
    }

    init();
})();
