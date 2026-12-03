(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { normalizeApiTimestamp } = ns.timestamp;
    const { canonicalChatId } = ns.storage;

    const CHAT_ID_RE = /^c_[0-9a-fA-F]{8,32}$/;
    const RESPONSE_ID_RE = /^r_[0-9a-fA-F]{8,32}$/;
    const CANDIDATE_ID_RE = /^rc_[0-9a-fA-F]{6,32}$/;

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

    function collectTextLeaves(node, out = [], depth = 0, maxDepth = 4) {
        if (depth > maxDepth || node === null || node === undefined) return out;
        if (typeof node === 'string') {
            const trimmed = node.trim();
            if (
                trimmed &&
                !CHAT_ID_RE.test(trimmed) &&
                !RESPONSE_ID_RE.test(trimmed) &&
                !CANDIDATE_ID_RE.test(trimmed)
            ) {
                out.push(node);
            }
            return out;
        }
        if (Array.isArray(node)) {
            for (const item of node) {
                collectTextLeaves(item, out, depth + 1, maxDepth);
            }
        }
        return out;
    }

    function findFirstCandidateNode(node, depth = 0) {
        if (depth > 4 || !Array.isArray(node)) return null;
        if (typeof node[0] === 'string' && CANDIDATE_ID_RE.test(node[0])) {
            return node;
        }
        for (const item of node) {
            if (Array.isArray(item)) {
                const found = findFirstCandidateNode(item, depth + 1);
                if (found) return found;
            }
        }
        return null;
    }

    function isLikelyTurnNode(node) {
        if (!Array.isArray(node) || node.length < 3) return false;
        // 典型 turn 节点在头部含 ["c_...", "r_..."]，或直接包含 rc_ 候选回复
        const head = node[0];
        const hasTurnHeader =
            Array.isArray(head) &&
            head.some((x) => typeof x === 'string' && RESPONSE_ID_RE.test(x));
        if (hasTurnHeader) return true;
        return Boolean(findFirstCandidateNode(node, 0));
    }

    function extractUserTextFromTurn(turn) {
        if (!Array.isArray(turn)) return '';
        const candidates = [];
        if (Array.isArray(turn[2])) {
            // 常见结构：turn[2] = [[["用户文本"]], ...]
            const primary = Array.isArray(turn[2][0]) ? turn[2][0] : turn[2];
            collectTextLeaves(primary, candidates, 0, 3);
        }
        if (candidates.length === 0) {
            for (let i = 1; i < Math.min(turn.length, 5); i++) {
                const slot = turn[i];
                if (!Array.isArray(slot) || findFirstCandidateNode(slot, 0)) continue;
                collectTextLeaves(slot, candidates, 0, 2);
                if (candidates.length > 0) break;
            }
        }
        const cleaned = candidates
            .map((s) => s.trim())
            .filter((s) => s && !isLikelyNonTitleToken(s));
        return cleaned.join('\n').trim();
    }

    /**
     * 从 hNvQHb 对话详情 RPC 响应中解析按时间正序排列的 Markdown 消息列表。
     */
    function extractMessagesFromDetailPayload(payload, chatIdHint = '') {
        if (!payload || !Array.isArray(payload)) return [];

        let turnNodes = [];
        const findTurnList = (node, depth = 0) => {
            if (depth > 3 || !Array.isArray(node) || turnNodes.length > 0) return;
            const matching = node.filter(isLikelyTurnNode);
            if (matching.length > 0) {
                turnNodes = matching;
                return;
            }
            for (const item of node) {
                if (Array.isArray(item)) {
                    findTurnList(item, depth + 1);
                    if (turnNodes.length > 0) return;
                }
            }
        };
        findTurnList(payload, 0);
        if (turnNodes.length === 0) return [];

        const parsedTurns = [];
        const canonicalHint = canonicalChatId(chatIdHint);
        for (const turn of turnNodes) {
            const userText = extractUserTextFromTurn(turn);
            const rcNode = findFirstCandidateNode(turn, 0);
            let modelText = '';
            let thinkingText = '';

            if (rcNode) {
                const rawModelChunks = collectTextLeaves(rcNode[1], [], 0, 3);
                modelText = rawModelChunks
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .join('\n\n')
                    .trim();

                if (rcNode.length > 37 && rcNode[37]) {
                    const rawThinkingChunks = collectTextLeaves(rcNode[37], [], 0, 3);
                    const candidateThinking = rawThinkingChunks
                        .map((s) => s.trim())
                        .filter(Boolean)
                        .join('\n\n')
                        .trim();
                    if (candidateThinking && candidateThinking !== modelText) {
                        thinkingText = candidateThinking;
                    }
                }
            }

            const tsList = collectTimestampsInShallowNode(turn, 3, canonicalHint ? `c_${canonicalHint}` : '');
            const ts = tsList.length > 0 ? Math.min(...tsList) : null;
            if (userText || modelText || thinkingText) {
                parsedTurns.push({ userText, modelText, thinkingText, ts });
            }
        }

        if (parsedTurns.length > 1) {
            const withTs = parsedTurns.filter((t) => typeof t.ts === 'number');
            if (withTs.length >= 2 && withTs[0].ts < withTs[withTs.length - 1].ts) {
                // 已经是正序
            } else {
                // Gemini hNvQHb 默认按时间倒序（最新回合在前）返回
                parsedTurns.reverse();
            }
        }

        const messages = [];
        for (const t of parsedTurns) {
            if (t.userText) {
                messages.push({ role: 'user', content: t.userText });
            }
            if (t.modelText || t.thinkingText) {
                messages.push({ role: 'model', content: t.modelText, thinking: t.thinkingText });
            }
        }
        return messages;
    }

    ns.parser = {
        parseBatchExecuteText,
        extractRecordsFromPayload,
        extractFromInlineScripts,
        extractMessagesFromDetailPayload,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
