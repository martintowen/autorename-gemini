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

    async function getTemplateByKey(storageKey) {
        const res = await storageGet([storageKey]);
        const tpl = res[storageKey];
        return tpl && typeof tpl === 'object' && tpl.rpcId ? tpl : null;
    }

    async function saveTemplateByKey(storageKey, tpl) {
        if (!tpl || !tpl.rpcId) {
            await storageSet({ [storageKey]: null });
            return null;
        }
        await storageSet({ [storageKey]: tpl });
        return tpl;
    }

    function getRpcTemplate() {
        return getTemplateByKey(STORAGE_KEYS.RPC_TEMPLATE);
    }

    function saveRpcTemplate(tpl) {
        return saveTemplateByKey(STORAGE_KEYS.RPC_TEMPLATE, tpl);
    }

    function getListRpcTemplate() {
        return getTemplateByKey(STORAGE_KEYS.LIST_RPC_TEMPLATE);
    }

    function saveListRpcTemplate(tpl) {
        return saveTemplateByKey(STORAGE_KEYS.LIST_RPC_TEMPLATE, tpl);
    }

    function getDetailRpcTemplate() {
        return getTemplateByKey(STORAGE_KEYS.DETAIL_RPC_TEMPLATE);
    }

    function saveDetailRpcTemplate(tpl) {
        return saveTemplateByKey(STORAGE_KEYS.DETAIL_RPC_TEMPLATE, tpl);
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

    function hasMarkdownMarkup(msgs) {
        if (!Array.isArray(msgs)) return false;
        for (const m of msgs) {
            const text = `${m?.content || ''}\n${m?.thinking || ''}`;
            if (
                /(^|\n)\s{0,3}#{1,6}\s|\*\*[^*\n]+\*\*|```|`[^`\n]+`|(^|\n)\s*[-*+]\s+\S|(^|\n)\s*\d+\.\s+\S|(^|\n)\s*>\s+\S|\[[^\]]+\]\(https?:\/\/|\|[^\n]+\|/.test(
                    text
                )
            ) {
                return true;
            }
        }
        return false;
    }

    function titleSourceRank(src) {
        if (src === 'rename' || src === 'dom') return 3;
        if (src === 'page_header') return 2;
        if (src === 'api' || src === 'ssr') return 1;
        return 0;
    }

    function isRealTimestampSource(src) {
        return src === 'api' || src === 'ssr' || src === 'activity';
    }

    function mergeChatRecord(existing, incoming) {
        const id = canonicalChatId(incoming.id || existing?.id);
        const now = Date.now();
        const existingMsgs = Array.isArray(existing?.messages) ? existing.messages : [];
        const incomingMsgs = Array.isArray(incoming.messages) ? incoming.messages : [];

        const existingBodyFormat =
            existing?.bodyFormat || (existingMsgs.length > 0 && hasMarkdownMarkup(existingMsgs) ? 'markdown' : 'plain');
        const incomingBodyFormat =
            incoming.bodyFormat || (incomingMsgs.length > 0 && hasMarkdownMarkup(incomingMsgs) ? 'markdown' : 'plain');

        // 防止短暂加载空数组或明显残缺的骨架覆盖已有完整正文；若强制同步、升级为 Markdown 或内容更完整则更新
        let mergedMessages = existingMsgs;
        let mergedBodyFormat = existingMsgs.length > 0 ? existingBodyFormat : incomingBodyFormat;
        if (incomingMsgs.length > 0) {
            const mdUpgrade =
                incomingBodyFormat === 'markdown' &&
                existingBodyFormat !== 'markdown' &&
                incomingMsgs.length >= existingMsgs.length;
            const shouldReplace =
                incoming.forceMessages === true ||
                existingMsgs.length === 0 ||
                incomingMsgs.length > existingMsgs.length ||
                mdUpgrade ||
                (incomingMsgs.length === existingMsgs.length &&
                    messagesCharScore(incomingMsgs) >= messagesCharScore(existingMsgs));
            if (shouldReplace) {
                mergedMessages = incomingMsgs;
                mergedBodyFormat = incomingBodyFormat;
            }
        }

        const prevSrc = existing?.timestampSource || 'observed';
        const incSrc = incoming.timestampSource || (incoming.createdAt || incoming.updatedAt ? 'api' : 'observed');
        const prevIsReal = isRealTimestampSource(prevSrc);
        const incIsReal = isRealTimestampSource(incSrc);

        let createdAt;
        let updatedAt;
        let timestampSource;

        if (incIsReal && !prevIsReal) {
            // 真实的 API/SSR/活动时间优先覆盖早期仅观察到或仅来自标题的时间
            createdAt = incoming.createdAt || null;
            updatedAt = incoming.updatedAt || incoming.createdAt || null;
            timestampSource = incSrc;
        } else if (prevIsReal && !incIsReal) {
            createdAt = existing?.createdAt || null;
            updatedAt = existing?.updatedAt || existing?.createdAt || null;
            timestampSource = prevSrc;
        } else if (incIsReal && prevIsReal) {
            createdAt = pickEarlierTimestamp(existing?.createdAt, incoming.createdAt);
            updatedAt = pickLaterTimestamp(existing?.updatedAt, incoming.updatedAt) || createdAt || null;
            timestampSource =
                incSrc === 'api' || prevSrc === 'api'
                    ? 'api'
                    : incSrc === 'ssr' || prevSrc === 'ssr'
                      ? 'ssr'
                      : incSrc;
        } else {
            // 非真实 API 时间（title / observed）：仅用于补充创建时间，绝不伪造 updatedAt
            createdAt = pickEarlierTimestamp(existing?.createdAt, incoming.createdAt);
            updatedAt = existing?.updatedAt || null;
            timestampSource = incSrc === 'title' || prevSrc === 'title' ? 'title' : 'observed';
        }

        let activityUpdatedAt =
            typeof existing?.activityUpdatedAt === 'number' && Number.isFinite(existing.activityUpdatedAt)
                ? existing.activityUpdatedAt
                : null;
        if (typeof incoming.activityUpdatedAt === 'number' && incoming.activityUpdatedAt > 0) {
            activityUpdatedAt = pickLaterTimestamp(activityUpdatedAt, incoming.activityUpdatedAt);
            updatedAt = pickLaterTimestamp(updatedAt, incoming.activityUpdatedAt);
            if (!isRealTimestampSource(timestampSource)) {
                timestampSource = 'activity';
            }
        }

        const firstSeenAt = pickEarlierTimestamp(existing?.firstSeenAt, incoming.firstSeenAt || now) || now;

        const incomingTitle = typeof incoming.title === 'string' ? incoming.title.trim() : '';
        const existingTitle = typeof existing?.title === 'string' ? existing.title.trim() : '';
        const incTitleSrc = incoming.titleSource || (incSrc === 'api' || incSrc === 'ssr' ? 'api' : 'dom');
        const prevTitleSrc = existing?.titleSource || (existingTitle ? 'dom' : 'fallback');

        let title = existingTitle || '未命名对话';
        let titleSource = prevTitleSrc;
        if (incomingTitle) {
            if (
                !existingTitle ||
                existingTitle === '未命名对话' ||
                titleSourceRank(incTitleSrc) >= titleSourceRank(prevTitleSrc)
            ) {
                title = incomingTitle;
                titleSource = incTitleSrc;
            }
        }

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

        let localTimestamp;
        if (incoming.localTimestamp !== undefined) {
            localTimestamp =
                incoming.localTimestamp && typeof incoming.localTimestamp === 'object'
                    ? {
                          ms: Number(incoming.localTimestamp.ms) || now,
                          text: String(incoming.localTimestamp.text || ''),
                          position: incoming.localTimestamp.position === 'suffix' ? 'suffix' : 'prefix',
                      }
                    : null;
        } else if (existing?.localTimestamp !== undefined) {
            localTimestamp = existing.localTimestamp;
        }

        let appliedTags;
        if (incoming.appliedTags !== undefined) {
            appliedTags = Array.isArray(incoming.appliedTags)
                ? Array.from(new Set(incoming.appliedTags.map((t) => String(t || '').trim()).filter(Boolean)))
                : null;
        } else if (existing?.appliedTags !== undefined) {
            appliedTags = existing.appliedTags;
        }

        const sidebarOrder =
            typeof incoming.sidebarOrder === 'number' && Number.isFinite(incoming.sidebarOrder)
                ? incoming.sidebarOrder
                : existing?.sidebarOrder ?? null;
        const sidebarSyncedAt =
            typeof incoming.sidebarSyncedAt === 'number' && Number.isFinite(incoming.sidebarSyncedAt)
                ? incoming.sidebarSyncedAt
                : existing?.sidebarSyncedAt ?? null;

        const record = {
            id,
            title,
            titleSource,
            url: incoming.url || existing?.url || `https://gemini.google.com/app/${id}`,
            createdAt,
            updatedAt,
            activityUpdatedAt,
            firstSeenAt,
            lastSeenAt: now,
            sidebarOrder,
            sidebarSyncedAt,
            timestampSource,
            messages: mergedMessages,
            bodyFormat: mergedMessages.length > 0 ? mergedBodyFormat : undefined,
            messageCount: mergedMessages.length || incoming.messageCount || existing?.messageCount || 0,
            lastRename,
        };
        if (localTags !== undefined) {
            record.localTags = localTags;
        }
        if (localTimestamp !== undefined) {
            record.localTimestamp = localTimestamp;
        }
        if (appliedTags !== undefined) {
            record.appliedTags = appliedTags;
        }
        return record;
    }

    function chatRecordEqual(prev, next) {
        return (
            prev &&
            prev.title === next.title &&
            prev.titleSource === next.titleSource &&
            prev.createdAt === next.createdAt &&
            prev.updatedAt === next.updatedAt &&
            prev.activityUpdatedAt === next.activityUpdatedAt &&
            prev.sidebarOrder === next.sidebarOrder &&
            prev.sidebarSyncedAt === next.sidebarSyncedAt &&
            prev.timestampSource === next.timestampSource &&
            prev.bodyFormat === next.bodyFormat &&
            prev.url === next.url &&
            JSON.stringify(prev.lastRename || null) === JSON.stringify(next.lastRename || null) &&
            JSON.stringify(prev.localTags ?? null) === JSON.stringify(next.localTags ?? null) &&
            JSON.stringify(prev.localTimestamp ?? null) === JSON.stringify(next.localTimestamp ?? null) &&
            JSON.stringify(prev.appliedTags ?? null) === JSON.stringify(next.appliedTags ?? null) &&
            messagesEqual(prev.messages, next.messages)
        );
    }

    function shiftDisplacedSidebarOrders(map, topOrderedIds) {
        if (!Array.isArray(topOrderedIds) || topOrderedIds.length === 0) return false;
        const topSet = new Set(topOrderedIds.map(canonicalChatId).filter(Boolean));
        const k = topSet.size;
        let changed = false;
        for (const [id, rec] of Object.entries(map)) {
            if (!topSet.has(canonicalChatId(id)) && typeof rec?.sidebarOrder === 'number' && rec.sidebarOrder < k) {
                map[id] = { ...rec, sidebarOrder: k + rec.sidebarOrder };
                changed = true;
            }
        }
        return changed;
    }

    async function upsertChats(records, { topOrderedIds = null } = {}) {
        if (!Array.isArray(records) || records.length === 0) return {};
        const map = await getChatsMap();
        let changed = false;

        for (const raw of records) {
            const id = canonicalChatId(raw?.id);
            if (!id) continue;
            const prev = map[id];
            const next = mergeChatRecord(prev, { ...raw, id });
            if (!chatRecordEqual(prev, next)) {
                map[id] = next;
                changed = true;
            }
        }

        if (shiftDisplacedSidebarOrders(map, topOrderedIds)) {
            changed = true;
        }

        if (changed) {
            await storageSet({ [STORAGE_KEYS.CHATS]: map });
        }
        return map;
    }

    async function reconcileChats(records, liveIds, { pruneMissing = false, topOrderedIds = null } = {}) {
        const map = await getChatsMap();
        let changed = false;

        if (Array.isArray(records)) {
            for (const raw of records) {
                const id = canonicalChatId(raw?.id);
                if (!id) continue;
                const prev = map[id];
                const next = mergeChatRecord(prev, { ...raw, id });
                if (!chatRecordEqual(prev, next)) {
                    map[id] = next;
                    changed = true;
                }
            }
        }

        if (shiftDisplacedSidebarOrders(map, topOrderedIds)) {
            changed = true;
        }

        const removedIds = [];
        if (pruneMissing && Array.isArray(liveIds)) {
            const liveSet = new Set(liveIds.map(canonicalChatId).filter(Boolean));
            for (const id of Object.keys(map)) {
                if (!liveSet.has(canonicalChatId(id))) {
                    delete map[id];
                    removedIds.push(id);
                    changed = true;
                }
            }
        }

        if (changed) {
            await storageSet({ [STORAGE_KEYS.CHATS]: map });
        }
        if (removedIds.length > 0) {
            await unmarkChatProcessed(removedIds);
        }
        return { map, removedCount: removedIds.length };
    }

    async function deleteChats(rawIds) {
        const targets = new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).map(canonicalChatId).filter(Boolean));
        if (targets.size === 0) return;
        const map = await getChatsMap();
        let changed = false;
        for (const id of targets) {
            if (Object.prototype.hasOwnProperty.call(map, id)) {
                delete map[id];
                changed = true;
            }
        }
        if (changed) {
            await storageSet({ [STORAGE_KEYS.CHATS]: map });
        }
        await unmarkChatProcessed(Array.from(targets));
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
        getListRpcTemplate,
        saveListRpcTemplate,
        getDetailRpcTemplate,
        saveDetailRpcTemplate,
        getChatsMap,
        upsertChats,
        reconcileChats,
        deleteChats,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
