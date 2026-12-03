(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});

    ns.STORAGE_KEYS = {
        SETTINGS: 'gemini_ext_settings_v2',
        PROCESSED_IDS: 'gemini_ext_processed_ids_v2',
        CHATS: 'gemini_ext_chats_v2',
        RPC_TEMPLATE: 'gemini_ext_rpc_template_v1',
        LIST_RPC_TEMPLATE: 'gemini_ext_list_rpc_template_v2',
        DETAIL_RPC_TEMPLATE: 'gemini_ext_detail_rpc_template_v1',
    };

    ns.MESSAGE_CHANNEL = 'GEMINI_EXT_BRIDGE_V2';

    ns.MAX_PROCESSED_HISTORY = 1000;
    ns.TITLE_WATCH_TIMEOUT_MS = 45000;
    ns.TITLE_POLL_INTERVAL_MS = 400;
    ns.ROUTE_POLL_INTERVAL_MS = 400;

    ns.FORMAT_PRESETS = {
        bracket_hm: {
            label: '[2026-11-28 23:26]',
            template: '[YYYY-MM-DD HH:mm]',
        },
        bracket_hms: {
            label: '[2026-11-28 23:26:45]',
            template: '[YYYY-MM-DD HH:mm:ss]',
        },
        bracket_date: {
            label: '[2026-11-28]',
            template: '[YYYY-MM-DD]',
        },
        plain_hm: {
            label: '2026-11-28 23:26',
            template: 'YYYY-MM-DD HH:mm',
        },
        pipe_hm: {
            label: '2026-11-28 23:26 |',
            template: 'YYYY-MM-DD HH:mm |',
        },
        slash_hm: {
            label: '[2026/11/28 23:26]',
            template: '[YYYY/MM/DD HH:mm]',
        },
        short_bracket: {
            label: '[11-28 23:26]',
            template: '[MM-DD HH:mm]',
        },
        cn_date_hm: {
            label: '2026年11月28日 23:26',
            template: 'YYYY年MM月DD日 HH:mm',
        },
        compact: {
            label: '20261128_2326',
            template: 'YYYYMMDD_HHmm',
        },
        custom: {
            label: '自定义模板',
            template: '[YYYY/MM/DD HH:mm]',
        },
    };

    ns.TAG_STYLES = {
        bracket: { label: '[标签]', open: '[', close: ']' },
        corner: { label: '【标签】', open: '【', close: '】' },
        hash: { label: '#标签', open: '#', close: '' },
        paren: { label: '(标签)', open: '(', close: ')' },
    };

    ns.POSITION_OPTIONS = {
        prefix: { label: '在系统命名前面（前缀）' },
        suffix: { label: '在系统命名后面（后缀）' },
    };

    ns.TAG_SYNC_MODES = {
        sync_title: { label: '同步到 Gemini 标题（侧边栏可见）' },
        local_only: { label: '仅在扩展内添加标签和时间戳（毫秒级，不改 Gemini 标题）' },
    };

    ns.DEFAULT_TAGS = ['归档', '学习', '工作', '重要'];

    ns.DEFAULT_SETTINGS = {
        enabled: true,
        formatKey: 'bracket_hm',
        customTemplate: '[YYYY/MM/DD HH:mm]',
        position: 'prefix', // 'prefix' | 'suffix'
        tagStyle: 'bracket', // 'bracket' | 'corner' | 'hash' | 'paren'
        tagSyncMode: 'sync_title', // 'sync_title' | 'local_only'
        defaultTag: '', // 新对话或快捷补加时默认附带的标签，留空则仅加时间
        tagList: [...ns.DEFAULT_TAGS],
        stabilizeDelayMs: 2500,
        showFloatingButton: true,
        preferCapturedTime: true,
        debug: false,
    };

    ns.PLACEHOLDER_TITLES = new Set([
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

    ns.EXCLUDED_SIDEBAR_LABELS = new Set([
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
        'gems',
        '探索 gem',
        'explore gems',
    ]);

    ns.SELECTORS = {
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
            '[data-test-id="conversation"], .conversation, .conversation-item, a[href*="/app/"]',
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
})(typeof globalThis !== 'undefined' ? globalThis : self);
