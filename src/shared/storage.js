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
        return { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.SETTINGS] || {}) };
    }

    async function saveSettings(patch) {
        const current = await getSettings();
        const next = { ...current, ...patch };
        await storageSet({ [STORAGE_KEYS.SETTINGS]: next });
        return next;
    }

    async function getProcessedIds() {
        const res = await storageGet([STORAGE_KEYS.PROCESSED_IDS]);
        const list = res[STORAGE_KEYS.PROCESSED_IDS];
        return Array.isArray(list) ? list : [];
    }

    async function markChatProcessed(rawId) {
        const id = canonicalChatId(rawId);
        if (!id) return;
        const list = (await getProcessedIds()).filter((x) => canonicalChatId(x) !== id);
        list.push(id);
        if (list.length > MAX_PROCESSED_HISTORY) {
            list.splice(0, list.length - MAX_PROCESSED_HISTORY);
        }
        await storageSet({ [STORAGE_KEYS.PROCESSED_IDS]: list });
    }

    async function getChatsMap() {
        const res = await storageGet([STORAGE_KEYS.CHATS]);
        const map = res[STORAGE_KEYS.CHATS];
        return map && typeof map === 'object' ? map : {};
    }

    async function getArchivedIds() {
        const res = await storageGet([STORAGE_KEYS.ARCHIVED_IDS]);
        const list = res[STORAGE_KEYS.ARCHIVED_IDS];
        return Array.isArray(list) ? list.map(canonicalChatId).filter(Boolean) : [];
    }

    async function setArchivedIds(ids) {
        const unique = Array.from(new Set((ids || []).map(canonicalChatId).filter(Boolean)));
        await storageSet({ [STORAGE_KEYS.ARCHIVED_IDS]: unique });
        return unique;
    }

    async function setChatArchived(rawIds, archived) {
        const targets = (Array.isArray(rawIds) ? rawIds : [rawIds]).map(canonicalChatId).filter(Boolean);
        if (targets.length === 0) return [];
        const current = new Set(await getArchivedIds());
        for (const id of targets) {
            if (archived) current.add(id);
            else current.delete(id);
        }
        return setArchivedIds(Array.from(current));
    }

    function pickEarlierTimestamp(a, b) {
        const nums = [a, b].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
        return nums.length ? Math.min(...nums) : null;
    }

    function pickLaterTimestamp(a, b) {
        const nums = [a, b].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
        return nums.length ? Math.max(...nums) : null;
    }

    function mergeChatRecord(existing, incoming) {
        const id = canonicalChatId(incoming.id || existing?.id);
        const now = Date.now();
        const mergedMessages =
            Array.isArray(incoming.messages) && incoming.messages.length > 0
                ? incoming.messages
                : existing?.messages || [];

        const createdAt = pickEarlierTimestamp(existing?.createdAt, incoming.createdAt);
        const updatedAt = pickLaterTimestamp(existing?.updatedAt, incoming.updatedAt) || createdAt || existing?.lastSeenAt || now;
        const firstSeenAt = pickEarlierTimestamp(existing?.firstSeenAt, incoming.firstSeenAt || now) || now;

        const title =
            incoming.title && incoming.title.trim()
                ? incoming.title.trim()
                : existing?.title || '未命名对话';

        return {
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
        };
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
                (prev.messages?.length || 0) !== (next.messages?.length || 0)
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
        const archived = (await getArchivedIds()).filter((id) => !targets.has(id));
        await storageSet({
            [STORAGE_KEYS.CHATS]: map,
            [STORAGE_KEYS.ARCHIVED_IDS]: archived,
        });
    }

    ns.storage = {
        canonicalChatId,
        storageGet,
        storageSet,
        getSettings,
        saveSettings,
        getProcessedIds,
        markChatProcessed,
        getChatsMap,
        getArchivedIds,
        setArchivedIds,
        setChatArchived,
        upsertChats,
        deleteChats,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
