(function () {
    'use strict';

    const CHANNEL = 'GEMINI_EXT_BRIDGE_V2';
    if (window.__geminiExtInterceptorInstalled) return;
    window.__geminiExtInterceptorInstalled = true;

    const liveRpcContext = {
        at: '',
        bl: '',
        fSid: '',
        hl: '',
        batchexecutePath: '',
    };
    let renameHint = null; // { chatId, newTitle, expiresAt }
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

    function inspectOutgoingBatchexecute(url, body) {
        if (!url || typeof url !== 'string' || !url.includes('batchexecute')) return;
        try {
            const u = new URL(url, location.origin);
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
        if (!params) return;
        const at = params.get('at');
        if (at && typeof at === 'string') {
            liveRpcContext.at = at;
        }

        if (!renameHint || Date.now() > renameHint.expiresAt) {
            renameHint = null;
            return;
        }

        const fReqStr = params.get('f.req');
        if (!fReqStr || typeof fReqStr !== 'string') return;
        const outer = safeJsonParse(fReqStr);
        if (!Array.isArray(outer)) return;

        // f.req 结构通常为 [[[rpcId, innerJsonStr, null, ord], ...]]
        const batchList = Array.isArray(outer[0]) && Array.isArray(outer[0][0]) ? outer[0] : outer;
        for (const entry of batchList) {
            if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
            const rpcId = entry[0];
            const inner = typeof entry[1] === 'string' ? safeJsonParse(entry[1]) : entry[1];
            if (!inner) continue;

            const stats = { hasId: false, hasTitle: false };
            const innerTemplate = buildInnerTemplate(inner, renameHint.chatId, renameHint.newTitle, stats);
            if (stats.hasId && stats.hasTitle) {
                const template = {
                    rpcId,
                    innerTemplate,
                    ord: typeof entry[3] === 'string' ? entry[3] : 'generic',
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
                return;
            }
        }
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

    function verifyBatchExecuteResponse(text, rpcId) {
        if (!text || typeof text !== 'string') return { ok: false, reason: 'empty_response' };
        const cleaned = text.replace(/^\)\]\}'\s*/, '');
        let foundSuccess = false;
        let foundError = false;

        const walkParsed = (node, depth = 0) => {
            if (!Array.isArray(node) || depth > 5) return;
            if (node[0] === 'wrb.fr' && node[1] === rpcId) {
                if (Array.isArray(node[5])) {
                    foundError = true;
                } else {
                    foundSuccess = true;
                }
                return;
            }
            if (node[0] === 'er') {
                foundError = true;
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

        if (foundError) return { ok: false, reason: 'rpc_error' };
        if (foundSuccess) return { ok: true };
        return { ok: false, reason: 'unexpected_response' };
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

    async function executeRenameRpc(chatId, newTitle, template) {
        if (typeof origFetch !== 'function') {
            return { ok: false, reason: 'no_fetch', shouldFallback: true };
        }
        if (!template || !template.rpcId || !template.innerTemplate) {
            return { ok: false, reason: 'bad_template', shouldFallback: true };
        }
        const ctx = getAuthContext();
        if (!ctx.at) {
            return { ok: false, reason: 'no_auth_token', shouldFallback: true };
        }

        const id = canonicalId(chatId);
        if (!id) return { ok: false, reason: 'no_chat_id', shouldFallback: false };

        const acctMatch = location.pathname.match(/^\/u\/\d+/);
        const path = `${acctMatch ? acctMatch[0] : ''}/_/BardChatUi/data/batchexecute`;

        const url = new URL(path, location.origin);
        url.searchParams.set('rpcids', template.rpcId);
        url.searchParams.set('source-path', location.pathname);
        if (ctx.bl) url.searchParams.set('bl', ctx.bl);
        if (ctx.fSid) url.searchParams.set('f.sid', ctx.fSid);
        if (ctx.hl) url.searchParams.set('hl', ctx.hl);
        url.searchParams.set('_reqid', String(nextReqId()));
        url.searchParams.set('rt', 'c');

        const innerPayload = instantiateTemplate(template.innerTemplate, id, newTitle);
        const fReq = JSON.stringify([[[template.rpcId, JSON.stringify(innerPayload), null, template.ord || 'generic']]]);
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
            const verified = verifyBatchExecuteResponse(text, template.rpcId);
            if (!verified.ok) {
                return { ok: false, reason: verified.reason, shouldFallback: true };
            }
            return { ok: true };
        } catch (err) {
            return {
                ok: false,
                reason: 'network_error',
                error: err?.message || String(err),
                shouldFallback: true,
            };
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
        } else if (msg.type === 'EXEC_RENAME_RPC') {
            executeRenameRpc(msg.chatId, msg.newTitle, msg.template).then((result) => {
                try {
                    window.postMessage(
                        {
                            source: CHANNEL,
                            type: 'EXEC_RENAME_RPC_RESULT',
                            requestId: msg.requestId,
                            ...result,
                        },
                        '*'
                    );
                } catch {
                    // ignore
                }
            });
        }
    });

    if (typeof origFetch === 'function') {
        window.fetch = async function (...args) {
            try {
                const req = args[0];
                const url = typeof req === 'string' ? req : req?.url || '';
                const body = args[1]?.body;
                if (body !== undefined) {
                    inspectOutgoingBatchexecute(url, body);
                } else if (typeof Request !== 'undefined' && req instanceof Request && req.method === 'POST') {
                    req.clone()
                        .text()
                        .then((txt) => inspectOutgoingBatchexecute(url, txt))
                        .catch(() => {});
                } else {
                    inspectOutgoingBatchexecute(url, null);
                }
            } catch {
                // ignore
            }
            const response = await origFetch.apply(this, args);
            try {
                const req = args[0];
                const url = typeof req === 'string' ? req : req?.url || response.url || '';
                if (shouldInspectUrl(url)) {
                    response
                        .clone()
                        .text()
                        .then((text) => emitPayload(url, text))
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
        try {
            inspectOutgoingBatchexecute(this.__geminiExtUrl, args[0]);
        } catch {
            // ignore
        }
        if (shouldInspectUrl(this.__geminiExtUrl)) {
            this.addEventListener('load', () => {
                try {
                    if (!this.responseType || this.responseType === 'text') {
                        emitPayload(this.__geminiExtUrl, this.responseText);
                    }
                } catch {
                    // ignore
                }
            });
        }
        return origSend.apply(this, args);
    };
})();
