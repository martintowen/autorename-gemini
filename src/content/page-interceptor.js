(function () {
    'use strict';

    const CHANNEL = 'GEMINI_EXT_BRIDGE_V2';
    if (window.__geminiExtInterceptorInstalled) return;
    window.__geminiExtInterceptorInstalled = true;

    const CHAT_ID_RE = /^c_[0-9a-fA-F]{8,32}$/;
    const RESPONSE_ID_RE = /^r_[0-9a-fA-F]{8,32}$/;
    const CANDIDATE_ID_RE = /^rc_[0-9a-fA-F]{6,32}$/;
    const CURSOR_PLACEHOLDER = '__GEMINI_EXT_CURSOR__';

    const BUILTIN_LIST_RPC = {
        rpcId: 'MaZiqc',
        innerTemplate: [50, CURSOR_PLACEHOLDER, [0, null, 1]],
        cursorPath: [1],
        responseCursorPath: null,
        page1Inner: [50, null, [0, null, 1]],
        ord: 'generic',
        confidence: 'builtin',
    };

    const BUILTIN_DETAIL_RPC = {
        rpcId: 'hNvQHb',
        innerTemplate: ['__GEMINI_EXT_CHAT_ID_C__', 500, null, 1, [0], [4], null, 1],
        ord: 'generic',
        confidence: 'builtin',
    };

    const liveRpcContext = {
        at: '',
        bl: '',
        fSid: '',
        hl: '',
        batchexecutePath: '',
    };
    let renameHint = null; // { chatId, newTitle, expiresAt }
    let learnedListTemplate = null;
    let learnedDetailTemplate = null;
    let lastObservedListPage = null;
    const seenListCursors = new Set();
    let reqIdCounter = Math.floor(100000 + Math.random() * 800000);

    function nextReqId() {
        reqIdCounter += 100000;
        return reqIdCounter;
    }

    function canonicalId(raw) {
        return String(raw || '').trim().replace(/^c_/, '');
    }

    function safeJsonParse(str) {
        if (typeof str !== 'string') return null;
        try {
            return JSON.parse(str);
        } catch {
            return null;
        }
    }

    function shouldInspectUrl(url) {
        if (!url || typeof url !== 'string') return false;
        return (
            url.includes('batchexecute') ||
            url.includes('BardChatUi') ||
            url.includes('/_/BardChatUi') ||
            url.includes('/app')
        );
    }

    function extractBodyParams(body) {
        if (!body) return null;
        try {
            if (typeof body === 'string') {
                return new URLSearchParams(body);
            }
            if (body instanceof URLSearchParams) {
                return body;
            }
            if (typeof FormData !== 'undefined' && body instanceof FormData) {
                return body;
            }
            if (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
                const decoded = new TextDecoder().decode(body);
                return new URLSearchParams(decoded);
            }
        } catch {
            // ignore
        }
        return null;
    }

    function buildInnerTemplate(node, targetId, targetTitle, stats) {
        if (typeof node === 'string') {
            if (node === `c_${targetId}`) {
                stats.hasId = true;
                return '__GEMINI_EXT_CHAT_ID_C__';
            }
            if (node === targetId) {
                stats.hasId = true;
                return '__GEMINI_EXT_CHAT_ID_RAW__';
            }
            if (node === targetTitle) {
                stats.hasTitle = true;
                return '__GEMINI_EXT_NEW_TITLE__';
            }
            return node;
        }
        if (Array.isArray(node)) {
            return node.map((item) => buildInnerTemplate(item, targetId, targetTitle, stats));
        }
        if (node && typeof node === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(node)) {
                out[k] = buildInnerTemplate(v, targetId, targetTitle, stats);
            }
            return out;
        }
        return node;
    }

    function instantiateTemplate(node, targetId, targetTitle) {
        if (typeof node === 'string') {
            if (node === '__GEMINI_EXT_CHAT_ID_C__') return `c_${targetId}`;
            if (node === '__GEMINI_EXT_CHAT_ID_RAW__') return targetId;
            if (node === '__GEMINI_EXT_NEW_TITLE__') return targetTitle;
            return node;
        }
        if (Array.isArray(node)) {
            return node.map((item) => instantiateTemplate(item, targetId, targetTitle));
        }
        if (node && typeof node === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(node)) {
                out[k] = instantiateTemplate(v, targetId, targetTitle);
            }
            return out;
        }
        return node;
    }

    function parseOutgoingBatchEntries(url, body) {
        if (!url || typeof url !== 'string' || !url.includes('batchexecute')) return [];
        let queryParams = null;
        try {
            const u = new URL(url, location.origin);
            queryParams = u.searchParams;
            liveRpcContext.batchexecutePath = u.pathname;
            const bl = u.searchParams.get('bl');
            const fSid = u.searchParams.get('f.sid');
            const hl = u.searchParams.get('hl');
            if (bl) liveRpcContext.bl = bl;
            if (fSid) liveRpcContext.fSid = fSid;
            if (hl) liveRpcContext.hl = hl;
        } catch {
            // ignore
        }

        const params = extractBodyParams(body);
        const at = params?.get('at') || queryParams?.get('at');
        if (at && typeof at === 'string') {
            liveRpcContext.at = at;
        }

        const fReqStr = params?.get('f.req') || queryParams?.get('f.req');
        if (!fReqStr || typeof fReqStr !== 'string') return [];
        const outer = safeJsonParse(fReqStr);
        if (!Array.isArray(outer)) return [];

        const batchList = Array.isArray(outer[0]) && Array.isArray(outer[0][0]) ? outer[0] : outer;
        const entries = [];
        for (const entry of batchList) {
            if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
            const rpcId = entry[0];
            const inner = typeof entry[1] === 'string' ? safeJsonParse(entry[1]) : entry[1];
            if (inner === null || inner === undefined) continue;
            entries.push({
                rpcId,
                inner,
                ord: typeof entry[3] === 'string' ? entry[3] : 'generic',
            });
        }
        return entries;
    }

    function inspectOutgoingBatchexecute(url, body) {
        const entries = parseOutgoingBatchEntries(url, body);
        if (!entries.length) return [];

        if (!renameHint || Date.now() > renameHint.expiresAt) {
            renameHint = null;
            return entries;
        }

        // f.req 结构通常为 [[[rpcId, innerJsonStr, null, ord], ...]]
        for (const entry of entries) {
            const stats = { hasId: false, hasTitle: false };
            const innerTemplate = buildInnerTemplate(entry.inner, renameHint.chatId, renameHint.newTitle, stats);
            if (stats.hasId && stats.hasTitle) {
                const template = {
                    rpcId: entry.rpcId,
                    innerTemplate,
                    ord: entry.ord,
                    batchexecutePath: liveRpcContext.batchexecutePath || '',
                    learnedAt: Date.now(),
                };
                renameHint = null;
                try {
                    window.postMessage(
                        {
                            source: CHANNEL,
                            type: 'LEARNED_RENAME_RPC',
                            template,
                        },
                        '*'
                    );
                } catch {
                    // ignore
                }
                break;
            }
        }
        return entries;
    }

    function getAuthContext() {
        const wiz = window.WIZ_global_data || {};
        return {
            at: (typeof wiz.SNlM0e === 'string' && wiz.SNlM0e) || liveRpcContext.at || '',
            bl: (typeof wiz.cfb2h === 'string' && wiz.cfb2h) || liveRpcContext.bl || '',
            fSid: (typeof wiz.FdrFJe === 'string' && wiz.FdrFJe) || liveRpcContext.fSid || '',
            hl: liveRpcContext.hl || document.documentElement?.lang || 'zh-CN',
        };
    }

    function parseWrbEnvelopes(text) {
        if (!text || typeof text !== 'string') return { envelopes: [], hasGlobalError: false };
        const cleaned = text.replace(/^\)\]\}'\s*/, '');
        const envelopes = [];
        let hasGlobalError = false;

        const walkParsed = (node, depth = 0) => {
            if (!Array.isArray(node) || depth > 5) return;
            if (node[0] === 'wrb.fr' && typeof node[1] === 'string') {
                const rpcId = node[1];
                const hasError = Array.isArray(node[5]);
                const data = typeof node[2] === 'string' ? safeJsonParse(node[2]) : node[2];
                envelopes.push({ rpcId, data, hasError });
                return;
            }
            if (node[0] === 'er') {
                hasGlobalError = true;
                return;
            }
            for (const item of node) {
                if (Array.isArray(item)) {
                    walkParsed(item, depth + 1);
                }
            }
        };

        const direct = safeJsonParse(cleaned);
        if (direct) {
            walkParsed(direct);
        } else {
            for (const line of cleaned.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || /^\d+$/.test(trimmed)) continue;
                if (trimmed.startsWith('[')) {
                    const parsed = safeJsonParse(trimmed);
                    if (parsed) walkParsed(parsed);
                }
            }
        }

        return { envelopes, hasGlobalError };
    }

    function verifyBatchExecuteResponse(text, rpcId) {
        if (!text || typeof text !== 'string') return { ok: false, reason: 'empty_response' };
        const { envelopes, hasGlobalError } = parseWrbEnvelopes(text);
        let foundSuccess = false;
        let foundError = hasGlobalError;
        for (const env of envelopes) {
            if (env.rpcId !== rpcId) continue;
            if (env.hasError) foundError = true;
            else foundSuccess = true;
        }
        if (foundError) return { ok: false, reason: 'rpc_error' };
        if (foundSuccess) return { ok: true };
        return { ok: false, reason: 'unexpected_response' };
    }

    function cloneJson(val) {
        try {
            return JSON.parse(JSON.stringify(val));
        } catch {
            return val;
        }
    }

    function getAtPath(root, path) {
        let cur = root;
        if (!Array.isArray(path)) return undefined;
        for (const key of path) {
            if (cur === null || cur === undefined) return undefined;
            cur = cur[key];
        }
        return cur;
    }

    function setAtPath(root, path, value) {
        if (!Array.isArray(path) || path.length === 0 || !root || typeof root !== 'object') return false;
        let cur = root;
        for (let i = 0; i < path.length - 1; i++) {
            const key = path[i];
            if (cur[key] === null || cur[key] === undefined || typeof cur[key] !== 'object') return false;
            cur = cur[key];
        }
        cur[path[path.length - 1]] = value;
        return true;
    }

    function isLikelyPaginationCursor(val) {
        if (typeof val !== 'string') return false;
        if (val.length < 8 || val.length > 2048) return false;
        if (/\s/.test(val)) return false;
        if (CHAT_ID_RE.test(val) || RESPONSE_ID_RE.test(val)) return false;
        if (/^https?:\/\//i.test(val) || /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(val)) return false;
        if (/^[a-z]+\/[a-z0-9.+-]+$/i.test(val)) return false;
        if (/^\d+$/.test(val)) return false;
        if (!/^[A-Za-z0-9+/_=.~:-]+$/.test(val)) return false;
        return /[0-9+/_=.~:-]/.test(val) || (/[a-z]/.test(val) && /[A-Z]/.test(val));
    }

    function analyzeChatListPayloadStats(node) {
        const chatIds = new Set();
        let hasResponseId = false;
        const walk = (val, depth) => {
            if (depth > 30 || val === null || val === undefined) return;
            if (typeof val === 'string') {
                if (CHAT_ID_RE.test(val)) chatIds.add(val);
                else if (RESPONSE_ID_RE.test(val)) hasResponseId = true;
                return;
            }
            if (Array.isArray(val)) {
                for (let i = 0; i < val.length; i++) {
                    walk(val[i], depth + 1);
                }
            }
        };
        walk(node, 0);
        return { chatCount: chatIds.size, hasResponseId };
    }

    function arrayContainsChatId(node, depth = 0) {
        if (depth > 4 || node === null || node === undefined) return false;
        if (typeof node === 'string') return CHAT_ID_RE.test(node);
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length && i < 12; i++) {
                if (arrayContainsChatId(node[i], depth + 1)) return true;
            }
        }
        return false;
    }

    function findCursorCandidatesInListResponse(data, preferredPath = null) {
        if (!Array.isArray(data)) return [];
        const results = [];
        const seen = new Set();
        const pushCandidate = (cursor, path) => {
            if (!isLikelyPaginationCursor(cursor) || seen.has(cursor)) return;
            seen.add(cursor);
            results.push({ cursor, path });
        };

        if (Array.isArray(preferredPath) && preferredPath.length > 0) {
            const preferredVal = getAtPath(data, preferredPath);
            if (isLikelyPaginationCursor(preferredVal)) {
                pushCandidate(preferredVal, preferredPath);
            } else if (preferredVal === null || preferredVal === '') {
                return [];
            }
        }

        const walk = (node, depth, path) => {
            if (depth > 4 || !Array.isArray(node)) return;
            if (depth > 0 && arrayContainsChatId(node)) return;
            for (let i = 0; i < node.length; i++) {
                const item = node[i];
                const nextPath = [...path, i];
                if (isLikelyPaginationCursor(item)) {
                    pushCandidate(item, nextPath);
                } else if (Array.isArray(item) && !arrayContainsChatId(item)) {
                    walk(item, depth + 1, nextPath);
                }
            }
        };
        walk(data, 0, []);
        return results;
    }

    function findCursorInListResponse(data, preferredPath = null) {
        const candidates = findCursorCandidatesInListResponse(data, preferredPath);
        return candidates[0] || null;
    }

    function containsDetailIds(node, depth = 0) {
        if (depth > 8 || node === null || node === undefined) return false;
        if (typeof node === 'string') {
            return RESPONSE_ID_RE.test(node) || CANDIDATE_ID_RE.test(node);
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                if (containsDetailIds(node[i], depth + 1)) return true;
            }
        }
        return false;
    }

    function findFirstChatIdInNode(node, depth = 0) {
        if (depth > 3 || node === null || node === undefined) return '';
        if (typeof node === 'string' && CHAT_ID_RE.test(node)) return node;
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length && i < 10; i++) {
                const found = findFirstChatIdInNode(node[i], depth + 1);
                if (found) return found;
            }
        }
        return '';
    }

    function findExactPathInNode(node, predicate, maxDepth = 2, path = []) {
        if (maxDepth < 0 || node === null || node === undefined) return null;
        if (predicate(node, path)) return path;
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length && i < 10; i++) {
                const found = findExactPathInNode(node[i], predicate, maxDepth - 1, [...path, i]);
                if (found) return found;
            }
        }
        return null;
    }

    function instantiateCursorTemplate(node, cursor) {
        if (node === CURSOR_PLACEHOLDER) return cursor || null;
        if (Array.isArray(node)) {
            return node.map((item) => instantiateCursorTemplate(item, cursor));
        }
        if (node && typeof node === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(node)) {
                out[k] = instantiateCursorTemplate(v, cursor);
            }
            return out;
        }
        return node;
    }

    function inspectBatchPair(url, outgoingEntries, responseText) {
        if (!responseText || typeof responseText !== 'string') return;
        const { envelopes } = parseWrbEnvelopes(responseText);
        if (!envelopes.length) return;

        const outgoingByRpc = new Map();
        if (Array.isArray(outgoingEntries)) {
            for (const entry of outgoingEntries) {
                if (!outgoingByRpc.has(entry.rpcId)) {
                    outgoingByRpc.set(entry.rpcId, entry);
                }
            }
        }

        for (const env of envelopes) {
            if (env.hasError || !env.data) continue;
            const out = outgoingByRpc.get(env.rpcId);
            if (!out || !Array.isArray(out.inner)) continue;

            // 识别对话详情 RPC（如 hNvQHb：请求含单个 c_xxx 且响应含 r_xxx / rc_xxx）
            const reqRawChatId = findFirstChatIdInNode(out.inner, 0);
            if (reqRawChatId && containsDetailIds(env.data, 0)) {
                const stats = { hasId: false, hasTitle: false };
                const detailInnerTpl = buildInnerTemplate(out.inner, canonicalId(reqRawChatId), '__GEMINI_EXT_UNUSED__', stats);
                if (stats.hasId) {
                    const detailTpl = {
                        rpcId: env.rpcId,
                        innerTemplate: detailInnerTpl,
                        ord: out.ord || 'generic',
                        batchexecutePath: liveRpcContext.batchexecutePath || '',
                        confidence: 'exact',
                        learnedAt: Date.now(),
                    };
                    if (!learnedDetailTemplate || learnedDetailTemplate.rpcId !== detailTpl.rpcId) {
                        learnedDetailTemplate = detailTpl;
                        try {
                            window.postMessage(
                                { source: CHANNEL, type: 'LEARNED_DETAIL_RPC', template: detailTpl },
                                '*'
                            );
                        } catch {
                            // ignore
                        }
                    }
                }
                continue;
            }

            if (arrayContainsChatId(out.inner, 0)) continue;

            const stats = analyzeChatListPayloadStats(env.data);
            const matchesKnownRpc = learnedListTemplate && learnedListTemplate.rpcId === env.rpcId;
            const isListCandidate =
                stats.chatCount >= 3 || (!stats.hasResponseId && matchesKnownRpc && stats.chatCount >= 1);
            if (!isListCandidate) continue;

            const foundCursor = findCursorInListResponse(
                env.data,
                matchesKnownRpc ? learnedListTemplate.responseCursorPath : null
            );
            if (foundCursor?.cursor) {
                seenListCursors.add(foundCursor.cursor);
            }

            // 分析出站参数中的游标位置，学习/升级列表分页模板
            let cursorPath = findExactPathInNode(
                out.inner,
                (val) => typeof val === 'string' && seenListCursors.has(val),
                2
            );
            let confidence = cursorPath ? 'exact' : '';

            if (!cursorPath) {
                const tokenPath = findExactPathInNode(
                    out.inner,
                    (val, p) => p.length > 0 && isLikelyPaginationCursor(val),
                    2
                );
                if (tokenPath) {
                    cursorPath = tokenPath;
                    confidence = 'exact';
                }
            }

            let isPage1 = false;
            if (!cursorPath && foundCursor?.cursor) {
                isPage1 = true;
                if (out.inner.length >= 2 && out.inner[1] === null) {
                    cursorPath = [1];
                    confidence = 'inferred';
                } else if (out.inner.length === 1 && typeof out.inner[0] === 'number') {
                    cursorPath = [1];
                    confidence = 'inferred';
                } else {
                    const nullPath = findExactPathInNode(out.inner, (val, p) => p.length > 0 && val === null, 1);
                    if (nullPath) {
                        cursorPath = nullPath;
                        confidence = 'inferred';
                    }
                }
            }

            if (cursorPath) {
                const innerTemplate = cloneJson(out.inner);
                if (Array.isArray(innerTemplate) && cursorPath.length === 1 && cursorPath[0] >= innerTemplate.length) {
                    while (innerTemplate.length <= cursorPath[0]) innerTemplate.push(null);
                }
                setAtPath(innerTemplate, cursorPath, CURSOR_PLACEHOLDER);

                const prevPage1 =
                    matchesKnownRpc && learnedListTemplate.page1Inner ? learnedListTemplate.page1Inner : null;
                const template = {
                    rpcId: env.rpcId,
                    innerTemplate,
                    cursorPath,
                    responseCursorPath: foundCursor?.path || learnedListTemplate?.responseCursorPath || null,
                    page1Inner: isPage1 ? cloneJson(out.inner) : prevPage1,
                    ord: out.ord || 'generic',
                    batchexecutePath: liveRpcContext.batchexecutePath || '',
                    confidence,
                    learnedAt: Date.now(),
                };

                const shouldPublish =
                    !learnedListTemplate ||
                    learnedListTemplate.rpcId !== template.rpcId ||
                    (learnedListTemplate.confidence !== 'exact' && template.confidence === 'exact') ||
                    (!learnedListTemplate.responseCursorPath && template.responseCursorPath) ||
                    (!learnedListTemplate.page1Inner && template.page1Inner);

                learnedListTemplate = template;
                if (shouldPublish) {
                    try {
                        window.postMessage(
                            {
                                source: CHANNEL,
                                type: 'LEARNED_LIST_RPC',
                                template,
                                nextCursor: foundCursor?.cursor || null,
                            },
                            '*'
                        );
                    } catch {
                        // ignore
                    }
                }
            }

            lastObservedListPage = {
                rpcId: env.rpcId,
                nextCursor: foundCursor?.cursor || null,
                chatCount: stats.chatCount,
                text: responseText,
                capturedAt: Date.now(),
            };

            try {
                window.postMessage(
                    {
                        source: CHANNEL,
                        type: 'LIST_RPC_PAGE_OBSERVED',
                        rpcId: env.rpcId,
                        nextCursor: foundCursor?.cursor || null,
                        chatCount: stats.chatCount,
                        capturedAt: lastObservedListPage.capturedAt,
                    },
                    '*'
                );
            } catch {
                // ignore
            }
        }
    }

    function emitPayload(url, text) {
        if (!text || typeof text !== 'string' || text.length < 16) return;
        try {
            window.postMessage(
                {
                    source: CHANNEL,
                    type: 'NETWORK_PAYLOAD',
                    url,
                    text,
                    capturedAt: Date.now(),
                },
                '*'
            );
        } catch {
            // 忽略 postMessage 序列化异常
        }
    }

    // Hook window.fetch
    const origFetch = window.fetch;

    async function sendBatchexecute(rpcId, innerPayload, ord = 'generic', batchexecutePath = '') {
        if (typeof origFetch !== 'function') {
            return { ok: false, reason: 'no_fetch', shouldFallback: true };
        }
        const ctx = getAuthContext();
        if (!ctx.at) {
            return { ok: false, reason: 'no_auth_token', shouldFallback: true };
        }

        const acctMatch = location.pathname.match(/^\/u\/\d+/);
        const defaultPath = `${acctMatch ? acctMatch[0] : ''}/_/BardChatUi/data/batchexecute`;
        const path = defaultPath || (batchexecutePath && batchexecutePath.includes('batchexecute') ? batchexecutePath : '');

        const url = new URL(path, location.origin);
        url.searchParams.set('rpcids', rpcId);
        url.searchParams.set('source-path', location.pathname);
        if (ctx.bl) url.searchParams.set('bl', ctx.bl);
        if (ctx.fSid) url.searchParams.set('f.sid', ctx.fSid);
        if (ctx.hl) url.searchParams.set('hl', ctx.hl);
        url.searchParams.set('_reqid', String(nextReqId()));
        url.searchParams.set('rt', 'c');

        const fReq = JSON.stringify([[[rpcId, JSON.stringify(innerPayload), null, ord || 'generic']]]);
        const body = new URLSearchParams({ 'f.req': fReq, at: ctx.at }).toString();

        try {
            const resp = await origFetch.call(window, url.toString(), {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                },
                body,
            });
            if (!resp.ok) {
                return {
                    ok: false,
                    reason: resp.status === 429 ? 'rate_limited' : 'http_error',
                    status: resp.status,
                    shouldFallback: true,
                };
            }
            const text = await resp.text();
            const verified = verifyBatchExecuteResponse(text, rpcId);
            if (!verified.ok) {
                return { ok: false, reason: verified.reason, shouldFallback: true };
            }
            return { ok: true, text, url: url.toString() };
        } catch (err) {
            return {
                ok: false,
                reason: 'network_error',
                error: err?.message || String(err),
                shouldFallback: true,
            };
        }
    }

    async function executeRenameRpc(chatId, newTitle, template) {
        if (!template || !template.rpcId || !template.innerTemplate) {
            return { ok: false, reason: 'bad_template', shouldFallback: true };
        }
        const id = canonicalId(chatId);
        if (!id) return { ok: false, reason: 'no_chat_id', shouldFallback: false };

        const innerPayload = instantiateTemplate(template.innerTemplate, id, newTitle);
        const res = await sendBatchexecute(
            template.rpcId,
            innerPayload,
            template.ord || 'generic',
            template.batchexecutePath
        );
        return res.ok ? { ok: true } : res;
    }

    async function executeListPageRpc(template, cursor = null) {
        const activeTpl = template?.rpcId && template?.innerTemplate ? template : learnedListTemplate || BUILTIN_LIST_RPC;
        const innerPayload =
            !cursor && activeTpl.page1Inner
                ? cloneJson(activeTpl.page1Inner)
                : instantiateCursorTemplate(activeTpl.innerTemplate, cursor || null);

        let res = await sendBatchexecute(
            activeTpl.rpcId,
            innerPayload,
            activeTpl.ord || 'generic',
            activeTpl.batchexecutePath
        );
        // 若内置模板页大小较大被拒，自动回退标准页大小 20；若第 2 页学得无 page1Inner 且传 null 被拒，尝试截断尾参
        if (!res.ok && res.reason === 'rpc_error') {
            if (activeTpl.confidence === 'builtin' && Array.isArray(innerPayload) && innerPayload[0] > 20) {
                const retryPayload = [20, cursor || null, ...(innerPayload.slice(2))];
                res = await sendBatchexecute(
                    activeTpl.rpcId,
                    retryPayload,
                    activeTpl.ord || 'generic',
                    activeTpl.batchexecutePath
                );
                if (res.ok) {
                    BUILTIN_LIST_RPC.innerTemplate[0] = 20;
                    BUILTIN_LIST_RPC.page1Inner[0] = 20;
                }
            } else if (
                !cursor &&
                !activeTpl.page1Inner &&
                Array.isArray(innerPayload) &&
                Array.isArray(activeTpl.cursorPath) &&
                activeTpl.cursorPath.length === 1 &&
                activeTpl.cursorPath[0] > 0
            ) {
                const trimmedPayload = innerPayload.slice(0, activeTpl.cursorPath[0]);
                res = await sendBatchexecute(
                    activeTpl.rpcId,
                    trimmedPayload,
                    activeTpl.ord || 'generic',
                    activeTpl.batchexecutePath
                );
            }
        }
        if (!res.ok) return res;

        const { envelopes } = parseWrbEnvelopes(res.text);
        const env = envelopes.find((e) => e.rpcId === activeTpl.rpcId && !e.hasError && e.data);
        if (!env) {
            return { ok: false, reason: 'unexpected_response', shouldFallback: true };
        }

        const cursorCandidates = findCursorCandidatesInListResponse(env.data, activeTpl.responseCursorPath);
        const foundCursor = cursorCandidates[0] || null;
        if (foundCursor?.cursor) {
            seenListCursors.add(foundCursor.cursor);
        }
        return {
            ok: true,
            rpcId: activeTpl.rpcId,
            text: res.text,
            nextCursor: foundCursor?.cursor || null,
            cursorCandidates: cursorCandidates.map((c) => c.cursor),
            responseCursorPath: foundCursor?.path || activeTpl.responseCursorPath || null,
        };
    }

    async function executeChatDetailRpc(chatId, template = null) {
        const id = canonicalId(chatId);
        if (!id) return { ok: false, reason: 'no_chat_id', shouldFallback: false };
        const activeTpl = template?.rpcId && template?.innerTemplate ? template : learnedDetailTemplate || BUILTIN_DETAIL_RPC;
        const innerPayload = instantiateTemplate(activeTpl.innerTemplate, id, '');
        const res = await sendBatchexecute(
            activeTpl.rpcId,
            innerPayload,
            activeTpl.ord || 'generic',
            activeTpl.batchexecutePath
        );
        if (!res.ok) return res;
        return {
            ok: true,
            rpcId: activeTpl.rpcId,
            text: res.text,
        };
    }

    function replyBridgeRpcResult(type, requestId, result) {
        try {
            window.postMessage({ source: CHANNEL, type, requestId, ...result }, '*');
        } catch {
            // ignore
        }
    }

    window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== CHANNEL) return;

        if (msg.type === 'SET_RENAME_HINT') {
            renameHint = {
                chatId: canonicalId(msg.chatId),
                newTitle: String(msg.newTitle || ''),
                expiresAt: Date.now() + 8000,
            };
        } else if (msg.type === 'CLEAR_RENAME_HINT') {
            renameHint = null;
        } else if (msg.type === 'SEED_LIST_RPC_TEMPLATE') {
            if (msg.template?.rpcId && (!learnedListTemplate || msg.template.confidence === 'exact')) {
                learnedListTemplate = msg.template;
            }
        } else if (msg.type === 'SEED_DETAIL_RPC_TEMPLATE') {
            if (msg.template?.rpcId && (!learnedDetailTemplate || msg.template.confidence === 'exact')) {
                learnedDetailTemplate = msg.template;
            }
        } else if (msg.type === 'GET_PAGE_LIST_STATE') {
            try {
                window.postMessage(
                    {
                        source: CHANNEL,
                        type: 'PAGE_LIST_STATE',
                        template: learnedListTemplate,
                        detailTemplate: learnedDetailTemplate,
                        lastObserved: lastObservedListPage,
                    },
                    '*'
                );
            } catch {
                // ignore
            }
        } else if (msg.type === 'EXEC_RENAME_RPC') {
            executeRenameRpc(msg.chatId, msg.newTitle, msg.template).then((result) =>
                replyBridgeRpcResult('EXEC_RENAME_RPC_RESULT', msg.requestId, result)
            );
        } else if (msg.type === 'EXEC_LIST_PAGE_RPC') {
            executeListPageRpc(msg.template, msg.cursor || null).then((result) =>
                replyBridgeRpcResult('EXEC_LIST_PAGE_RPC_RESULT', msg.requestId, result)
            );
        } else if (msg.type === 'EXEC_CHAT_DETAIL_RPC') {
            executeChatDetailRpc(msg.chatId, msg.template).then((result) =>
                replyBridgeRpcResult('EXEC_CHAT_DETAIL_RPC_RESULT', msg.requestId, result)
            );
        }
    });

    if (typeof origFetch === 'function') {
        window.fetch = async function (...args) {
            let reqUrl = '';
            let outgoingEntriesPromise = Promise.resolve([]);
            try {
                const req = args[0];
                reqUrl = typeof req === 'string' ? req : req?.url || '';
                const body = args[1]?.body;
                if (body !== undefined) {
                    outgoingEntriesPromise = Promise.resolve(inspectOutgoingBatchexecute(reqUrl, body));
                } else if (typeof Request !== 'undefined' && req instanceof Request && req.method === 'POST') {
                    outgoingEntriesPromise = req
                        .clone()
                        .text()
                        .then((txt) => inspectOutgoingBatchexecute(reqUrl, txt))
                        .catch(() => []);
                } else {
                    outgoingEntriesPromise = Promise.resolve(inspectOutgoingBatchexecute(reqUrl, null));
                }
            } catch {
                // ignore
            }
            const response = await origFetch.apply(this, args);
            try {
                const url = reqUrl || response.url || '';
                if (shouldInspectUrl(url)) {
                    Promise.all([response.clone().text(), outgoingEntriesPromise])
                        .then(([text, outgoingEntries]) => {
                            emitPayload(url, text);
                            if (url.includes('batchexecute') && outgoingEntries?.length) {
                                inspectBatchPair(url, outgoingEntries, text);
                            }
                        })
                        .catch(() => {});
                }
            } catch {
                // 不影响原页面请求
            }
            return response;
        };
    }

    // Hook XMLHttpRequest
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__geminiExtUrl = typeof url === 'string' ? url : String(url || '');
        return origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        let outgoingEntries = [];
        try {
            outgoingEntries = inspectOutgoingBatchexecute(this.__geminiExtUrl, args[0]);
        } catch {
            // ignore
        }
        if (shouldInspectUrl(this.__geminiExtUrl)) {
            this.addEventListener('load', () => {
                try {
                    if (!this.responseType || this.responseType === 'text') {
                        emitPayload(this.__geminiExtUrl, this.responseText);
                        if (this.__geminiExtUrl.includes('batchexecute') && outgoingEntries.length) {
                            inspectBatchPair(this.__geminiExtUrl, outgoingEntries, this.responseText);
                        }
                    }
                } catch {
                    // ignore
                }
            });
        }
        return origSend.apply(this, args);
    };
})();
