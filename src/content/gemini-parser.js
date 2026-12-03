(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { normalizeApiTimestamp } = ns.timestamp;
    const { canonicalChatId } = ns.storage;

    const CHAT_ID_RE = /^c_[0-9a-fA-F]{8,32}$/;
    const RESPONSE_ID_RE = /^r_[0-9a-fA-F]{8,32}$/;

    function safeJsonParse(str) {
        if (typeof str !== 'string') return null;
        try {
            return JSON.parse(str);
        } catch {
            return null;
        }
    }

    /**
     * 解析 Google batchexecute 响应文本，返回所有解包后的 JSON 数据块。
     */
    function parseBatchExecuteText(text) {
        if (!text || typeof text !== 'string') return [];
        const cleaned = text.replace(/^\)\]\}'\s*/, '');
        const results = [];

        const tryPushEnvelope = (parsed) => {
            if (!parsed) return;
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    if (Array.isArray(item) && item[0] === 'wrb.fr') {
                        const rpcId = item[1] || '';
                        const inner = typeof item[2] === 'string' ? safeJsonParse(item[2]) : item[2];
                        if (inner !== null && inner !== undefined) {
                            results.push({ rpcId, data: inner });
                        }
                    }
                }
            }
            results.push({ rpcId: '', data: parsed });
        };

        // 整段直接 JSON
        const direct = safeJsonParse(cleaned);
        if (direct) {
            tryPushEnvelope(direct);
            return results;
        }

        // 按行解析（常见为长度行 + JSON 数组行）
        const lines = cleaned.split(/\r?\n/);
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || /^\d+$/.test(trimmed)) continue;
            if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
                const parsed = safeJsonParse(trimmed);
                if (parsed) tryPushEnvelope(parsed);
            }
        }

        return results;
    }

    function collectTimestampsInShallowNode(node, maxDepth = 3, rootChatId = '') {
        const out = [];
        const walk = (val, depth) => {
            if (depth > maxDepth || val === null || val === undefined) return;
            const ts = normalizeApiTimestamp(val);
            if (ts) {
                out.push(ts);
                return;
            }
            if (Array.isArray(val)) {
                // 若子数组属于另一条对话，不借用其时间戳
                if (
                    depth > 0 &&
                    val.some((x) => typeof x === 'string' && CHAT_ID_RE.test(x) && x !== rootChatId)
                ) {
                    return;
                }
                for (let i = 0; i < val.length && i < 20; i++) {
                    walk(val[i], depth + 1);
                }
            }
        };
        walk(node, 0);
        return out;
    }

    function isLikelyNonTitleToken(s) {
        if (!s || CHAT_ID_RE.test(s) || RESPONSE_ID_RE.test(s)) return true;
        if (/^https?:\/\//i.test(s) || /^[0-9a-f]{16,}$/i.test(s)) return true;
        if (/^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(s)) return true; // locale codes like en, zh-CN
        if (/^[a-z]+\/[a-z0-9.+-]+$/i.test(s)) return true; // mime types
        if (/^\d+$/.test(s) || /^(true|false|null|undefined|generic)$/i.test(s)) return true;
        return false;
    }

    function pickCandidateTitle(arr, idIdx = 0) {
        // Gemini 会话元组通常为 ["c_xxx", "标题", ...]，优先只检查 ID 紧随其后的位置
        for (let i = idIdx + 1; i < Math.min(arr.length, idIdx + 4); i++) {
            const item = arr[i];
            if (typeof item !== 'string') continue;
            const s = item.replace(/\s+/g, ' ').trim();
            if (isLikelyNonTitleToken(s)) continue;
            if (s.length >= 1 && s.length <= 200) {
                return s;
            }
        }
        return '';
    }

    /**
     * 从解包后的 payload 中提取带真实时间戳的对话列表与消息记录。
     */
    function extractRecordsFromPayload(payload, currentChatIdHint = '', source = 'api') {
        const chatsById = new Map();

        const recordChat = (rawId, title, timestamps) => {
            const id = canonicalChatId(rawId);
            if (!id) return;
            const prev = chatsById.get(id) || {
                id,
                title: '',
                titleSource: source,
                createdAt: null,
                updatedAt: null,
                timestampSource: source,
            };

            if (title && !prev.title) {
                prev.title = title;
            }
            if (timestamps && timestamps.length > 0) {
                const minTs = Math.min(...timestamps);
                const maxTs = Math.max(...timestamps);
                prev.createdAt = prev.createdAt ? Math.min(prev.createdAt, minTs) : minTs;
                prev.updatedAt = prev.updatedAt ? Math.max(prev.updatedAt, maxTs) : maxTs;
            }
            chatsById.set(id, prev);
        };

        const walk = (node, depth) => {
            if (depth > 35 || node === null || node === undefined) return;
            if (!Array.isArray(node)) {
                if (typeof node === 'object') {
                    for (const val of Object.values(node)) {
                        walk(val, depth + 1);
                    }
                }
                return;
            }

            // 模式 1：数组元素中直接含 c_<hex> 对话 ID，且同层带有标题/时间戳
            let directChatId = null;
            let directIdx = -1;
            for (let i = 0; i < Math.min(node.length, 6); i++) {
                if (typeof node[i] === 'string' && CHAT_ID_RE.test(node[i])) {
                    directChatId = node[i];
                    directIdx = i;
                    break;
                }
            }

            if (directChatId) {
                const title = pickCandidateTitle(node, directIdx);
                const timestamps = collectTimestampsInShallowNode(node, 3, directChatId);
                if (title || timestamps.length > 0) {
                    recordChat(directChatId, title, timestamps);
                }
            }

            for (let i = 0; i < node.length; i++) {
                walk(node[i], depth + 1);
            }
        };

        walk(payload, 0);

        // 若已知当前所在对话 ID，但接口只带时间戳未把 c_ID 放在同一节点，做补充关联
        if (currentChatIdHint && !chatsById.has(canonicalChatId(currentChatIdHint))) {
            const topTs = collectTimestampsInShallowNode(payload, 4);
            if (topTs.length > 0) {
                recordChat(currentChatIdHint, '', topTs);
            }
        }

        return Array.from(chatsById.values()).filter((item) => item.title || item.createdAt || item.updatedAt);
    }

    function extractBalancedJsonArray(text, openBracketIdx) {
        if (openBracketIdx < 0 || text[openBracketIdx] !== '[') return null;
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = openBracketIdx; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '[') {
                depth++;
            } else if (ch === ']') {
                depth--;
                if (depth === 0) {
                    return text.slice(openBracketIdx, i + 1);
                }
            }
        }
        return null;
    }

    /**
     * 从页面初始化的 inline <script>（如 AF_initDataCallback）中解析对话时间戳。
     */
    function extractFromInlineScripts(doc) {
        const collected = new Map();
        const scripts = Array.from((doc || document).querySelectorAll('script:not([src])'));
        for (const s of scripts) {
            const text = s.textContent || '';
            if (!text.includes('c_') && !text.includes('AF_initDataCallback')) continue;

            // 匹配 AF_initDataCallback({..., data:[...]}) 或 data:function(){return [...]} 中的 data 数组
            const dataKeyRe = /data\s*:\s*(?:function\s*\([^)]*\)\s*\{\s*return\s*)?\[/g;
            let dk;
            while ((dk = dataKeyRe.exec(text)) !== null) {
                const openIdx = text.indexOf('[', dk.index);
                const jsonSlice = extractBalancedJsonArray(text, openIdx);
                if (!jsonSlice) continue;
                const parsed = safeJsonParse(jsonSlice);
                if (parsed) {
                    for (const rec of extractRecordsFromPayload(parsed, '', 'ssr')) {
                        const prev = collected.get(rec.id);
                        if (!prev) {
                            collected.set(rec.id, rec);
                        } else {
                            if (!prev.title && rec.title) prev.title = rec.title;
                            if (rec.createdAt) {
                                prev.createdAt = prev.createdAt ? Math.min(prev.createdAt, rec.createdAt) : rec.createdAt;
                            }
                            if (rec.updatedAt) {
                                prev.updatedAt = prev.updatedAt ? Math.max(prev.updatedAt, rec.updatedAt) : rec.updatedAt;
                            }
                        }
                    }
                }
            }

            // 兜底正则：匹配 ["c_xxxx", "标题", ..., [176..., ...]] 邻近片段
            const idRegex = /"(c_[0-9a-fA-F]{8,32})"/g;
            let m;
            while ((m = idRegex.exec(text)) !== null) {
                const rawId = m[1];
                const id = canonicalChatId(rawId);
                const slice = text.slice(Math.max(0, m.index - 80), Math.min(text.length, m.index + 420));
                const tupleRe = /\[(\d{10}),\s*(\d{1,9})\]/g;
                const timestamps = [];
                let tm;
                while ((tm = tupleRe.exec(slice)) !== null) {
                    const ts = normalizeApiTimestamp([Number(tm[1]), Number(tm[2])]);
                    if (ts) timestamps.push(ts);
                }
                if (timestamps.length > 0) {
                    const prev = collected.get(id) || {
                        id,
                        title: '',
                        titleSource: 'ssr',
                        createdAt: null,
                        updatedAt: null,
                        timestampSource: 'ssr',
                    };
                    const minTs = Math.min(...timestamps);
                    const maxTs = Math.max(...timestamps);
                    prev.createdAt = prev.createdAt ? Math.min(prev.createdAt, minTs) : minTs;
                    prev.updatedAt = prev.updatedAt ? Math.max(prev.updatedAt, maxTs) : maxTs;
                    collected.set(id, prev);
                }
            }
        }
        return Array.from(collected.values());
    }

    ns.parser = {
        parseBatchExecuteText,
        extractRecordsFromPayload,
        extractFromInlineScripts,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
