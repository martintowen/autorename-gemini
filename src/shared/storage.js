(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { STORAGE_KEYS, DEFAULT_SETTINGS, MAX_PROCESSED_HISTORY } = ns;

    function canonicalChatId(rawId) {
        if (!rawId || typeof rawId !== 'string') return '';
        return rawId.trim().replace(/^c_/, '');
    }

    function storageGet(keys) {
        return new Promise((resolve) => {
            if (!root.chrome?.storage?.local) {
                resolve({});
                return;
            }
            chrome.storage.local.get(keys, (res) => resolve(res || {}));
        });
    }

    function storageSet(obj) {
        return new Promise((resolve) => {
            if (!root.chrome?.storage?.local) {
                resolve();
                return;
            }
            chrome.storage.local.set(obj, () => resolve());
        });
    }

    async function getSettings() {
        const res = await storageGet([STORAGE_KEYS.SETTINGS]);
        const merged = { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.SETTINGS] || {}) };
        if (!Array.isArray(merged.tagList)) {
            merged.tagList = [...DEFAULT_SETTINGS.tagList];
        }
        return merged;
    }

    async function saveSettings(patch) {
        const current = await getSettings();
        const next = { ...current, ...patch };
        if (Array.isArray(next.tagList)) {
            next.tagList = Array.from(new Set(next.tagList.map((t) => String(t || '').trim()).filter(Boolean)));
        }
        await storageSet({ [STORAGE_KEYS.SETTINGS]: next });
        return next;
    }

    async function getProcessedIds() {
        const res = await storageGet([STORAGE_KEYS.PROCESSED_IDS]);
        const list = res[STORAGE_KEYS.PROCESSED_IDS];
        return Array.isArray(list) ? list : [];
    }

    async function markChatsProcessed(rawIds) {
        const incoming = (Array.isArray(rawIds) ? rawIds : [rawIds]).map(canonicalChatId).filter(Boolean);
        if (incoming.length === 0) return;
        const incomingSet = new Set(incoming);
        const list = (await getProcessedIds()).filter((x) => !incomingSet.has(canonicalChatId(x)));
        for (const id of incoming) {
            if (!list.includes(id)) list.push(id);
        }
        if (list.length > MAX_PROCESSED_HISTORY) {
            list.splice(0, list.length - MAX_PROCESSED_HISTORY);
        }
        await storageSet({ [STORAGE_KEYS.PROCESSED_IDS]: list });
    }

    async function markChatProcessed(rawId) {
        return markChatsProcessed([rawId]);
    }

    async function getRpcTemplate() {
        const res = await storageGet([STORAGE_KEYS.RPC_TEMPLATE]);
        const tpl = res[STORAGE_KEYS.RPC_TEMPLATE];
        return tpl && typeof tpl === 'object' && tpl.rpcId ? tpl : null;
    }

    async function saveRpcTemplate(tpl) {
        if (!tpl || !tpl.rpcId) {
            await storageSet({ [STORAGE_KEYS.RPC_TEMPLATE]: null });
            return null;
        }
        await storageSet({ [STORAGE_KEYS.RPC_TEMPLATE]: tpl });
        return tpl;
    }

    async function unmarkChatProcessed(rawIds) {
        const targets = new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).map(canonicalChatId).filter(Boolean));
        if (targets.size === 0) return;
        const list = (await getProcessedIds()).filter((x) => !targets.has(canonicalChatId(x)));
        await storageSet({ [STORAGE_KEYS.PROCESSED_IDS]: list });
    }

    async function getChatsMap() {
        const res = await storageGet([STORAGE_KEYS.CHATS]);
        const map = res[STORAGE_KEYS.CHATS];
        return map && typeof map === 'object' ? map : {};
    }

    function pickEarlierTimestamp(a, b) {
        const nums = [a, b].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
        return nums.length ? Math.min(...nums) : null;
    }

    function pickLaterTimestamp(a, b) {
        const nums = [a, b].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
        return nums.length ? Math.max(...nums) : null;
    }

    function messagesCharScore(msgs) {
        if (!Array.isArray(msgs)) return 0;
        let sum = 0;
        for (const m of msgs) {
            sum += (m?.content?.length || 0) + (m?.thinking?.length || 0);
        }
        return sum;
    }

    function messagesEqual(a, b) {
        const listA = Array.isArray(a) ? a : [];
        const listB = Array.isArray(b) ? b : [];
        if (listA.length !== listB.length) return false;
        for (let i = 0; i < listA.length; i++) {
            if (
                listA[i]?.role !== listB[i]?.role ||
                (listA[i]?.content || '') !== (listB[i]?.content || '') ||
                (listA[i]?.thinking || '') !== (listB[i]?.thinking || '')
            ) {
                return false;
            }
        }
        return true;
    }

    function mergeChatRecord(existing, incoming) {
        const id = canonicalChatId(incoming.id || existing?.id);
        const now = Date.now();
        const existingMsgs = Array.isArray(existing?.messages) ? existing.messages : [];
        const incomingMsgs = Array.isArray(incoming.messages) ? incoming.messages : [];

        // 防止短暂加载空数组或明显残缺的骨架覆盖已有完整正文；若强制同步或内容更完整则更新
        let mergedMessages = existingMsgs;
        if (incomingMsgs.length > 0) {
            const shouldReplace =
                incoming.forceMessages === true ||
                existingMsgs.length === 0 ||
                incomingMsgs.length > existingMsgs.length ||
                (incomingMsgs.length === existingMsgs.length &&
                    messagesCharScore(incomingMsgs) >= messagesCharScore(existingMsgs));
            if (shouldReplace) {
                mergedMessages = incomingMsgs;
            }
        }

        const createdAt = pickEarlierTimestamp(existing?.createdAt, incoming.createdAt);
        const updatedAt =
            pickLaterTimestamp(existing?.updatedAt, incoming.updatedAt) || createdAt || existing?.lastSeenAt || now;
        const firstSeenAt = pickEarlierTimestamp(existing?.firstSeenAt, incoming.firstSeenAt || now) || now;

        const title =
            incoming.title && incoming.title.trim() ? incoming.title.trim() : existing?.title || '未命名对话';

        const lastRename =
            incoming.lastRename !== undefined ? incoming.lastRename : existing?.lastRename || null;

        let localTags;
        if (incoming.localTags !== undefined) {
            localTags = Array.isArray(incoming.localTags)
                ? Array.from(new Set(incoming.localTags.map((t) => String(t || '').trim()).filter(Boolean)))
                : null;
        } else if (existing?.localTags !== undefined) {
            localTags = existing.localTags;
        }

        const record = {
            id,
            title,
            url: incoming.url || existing?.url || `https://gemini.google.com/app/${id}`,
            createdAt,
            updatedAt,
            firstSeenAt,
            lastSeenAt: now,
            timestampSource: incoming.timestampSource || existing?.timestampSource || (createdAt ? 'api' : 'observed'),
            messages: mergedMessages,
            messageCount: mergedMessages.length || incoming.messageCount || existing?.messageCount || 0,
            lastRename,
        };
        if (localTags !== undefined) {
            record.localTags = localTags;
        }
        return record;
    }

    async function upsertChats(records) {
        if (!Array.isArray(records) || records.length === 0) return {};
        const map = await getChatsMap();
        let changed = false;

        for (const raw of records) {
            const id = canonicalChatId(raw?.id);
            if (!id) continue;
            const prev = map[id];
            const next = mergeChatRecord(prev, { ...raw, id });
            if (
                !prev ||
                prev.title !== next.title ||
                prev.createdAt !== next.createdAt ||
                prev.updatedAt !== next.updatedAt ||
                prev.url !== next.url ||
                JSON.stringify(prev.lastRename || null) !== JSON.stringify(next.lastRename || null) ||
                JSON.stringify(prev.localTags ?? null) !== JSON.stringify(next.localTags ?? null) ||
                !messagesEqual(prev.messages, next.messages)
            ) {
                map[id] = next;
                changed = true;
            }
        }

        if (changed) {
            await storageSet({ [STORAGE_KEYS.CHATS]: map });
        }
        return map;
    }

    async function deleteChats(rawIds) {
        const targets = new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).map(canonicalChatId).filter(Boolean));
        if (targets.size === 0) return;
        const map = await getChatsMap();
        for (const id of targets) {
            delete map[id];
        }
        await storageSet({ [STORAGE_KEYS.CHATS]: map });
    }

    ns.storage = {
        canonicalChatId,
        storageGet,
        storageSet,
        getSettings,
        saveSettings,
        getProcessedIds,
        markChatProcessed,
        markChatsProcessed,
        unmarkChatProcessed,
        getRpcTemplate,
        saveRpcTemplate,
        getChatsMap,
        upsertChats,
        deleteChats,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
