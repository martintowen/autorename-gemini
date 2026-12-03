(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { FORMAT_PRESETS, TAG_STYLES, DEFAULT_SETTINGS } = ns;

    const MIN_PLAUSIBLE_SEC = 1672531200; // 2023-01-01T00:00:00Z
    const MAX_PLAUSIBLE_SEC = 2524608000; // 2050-01-01T00:00:00Z

    // 单个时间戳核心正则（不带 ^ / $，用于构造前缀与后缀匹配）
    const CORE_TIMESTAMP_PATTERNS = [
        '\\[\\d{2,4}[-/年]\\d{1,2}[-/月]\\d{1,2}[日]?(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?)?\\]',
        '\\[\\d{1,2}[-/]\\d{1,2}\\s+\\d{2}:\\d{2}(?::\\d{2})?\\]',
        '\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}\\s+\\d{2}:\\d{2}(?::\\d{2})?(?:\\s*[|｜\\-–—])?',
        '\\d{4}年\\d{1,2}月\\d{1,2}日(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?)?',
        '\\d{6,8}[_-]\\d{4,6}',
    ];

    const PREFIX_REGEXES = CORE_TIMESTAMP_PATTERNS.map((p) => new RegExp(`^${p}(?:\\s+|(?=[【\\[(#])|$)`));
    const SUFFIX_REGEXES = CORE_TIMESTAMP_PATTERNS.map(
        (p) => new RegExp(`(?:^|\\s+|(?<=[】\\])]))(?:[|｜\\-–—]\\s*)?${p}$`)
    );

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function escapeRegExp(str) {
        return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function getActiveTemplate(settings) {
        const s = settings || DEFAULT_SETTINGS;
        const tpl =
            s.formatKey === 'custom'
                ? s.customTemplate || DEFAULT_SETTINGS.customTemplate
                : (FORMAT_PRESETS[s.formatKey] || FORMAT_PRESETS.bracket_hm).template;
        return String(tpl || DEFAULT_SETTINGS.customTemplate).trim();
    }

    function formatTimestamp(input = new Date(), template = getActiveTemplate()) {
        const date = input instanceof Date ? input : new Date(input);
        const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
        const yyyy = String(safeDate.getFullYear());
        const tokens = {
            YYYY: yyyy,
            YY: yyyy.slice(-2),
            MM: pad2(safeDate.getMonth() + 1),
            DD: pad2(safeDate.getDate()),
            HH: pad2(safeDate.getHours()),
            mm: pad2(safeDate.getMinutes()),
            ss: pad2(safeDate.getSeconds()),
        };
        return String(template || '').trim().replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) => tokens[t]);
    }

    function formatTag(tag, tagStyle = DEFAULT_SETTINGS.tagStyle) {
        const clean = String(tag || '').trim();
        if (!clean) return '';
        const style = TAG_STYLES[tagStyle] || TAG_STYLES.bracket;
        return `${style.open}${clean}${style.close}`;
    }

    function getTagList(settings, extraTags = []) {
        const raw = settings?.tagList;
        const base = Array.isArray(raw) ? raw : [...(ns.DEFAULT_TAGS || [])];
        const extras = Array.isArray(extraTags) ? extraTags : [];
        return Array.from(new Set([...base, ...extras].map((t) => String(t || '').trim()).filter(Boolean)));
    }

    function buildTagVariantsRegex(tag) {
        const escaped = escapeRegExp(tag);
        // 支持 [tag]、【tag】、(tag)、#tag 四种样式（允许与时间戳括号紧邻）
        return new RegExp(
            `(?:^|[\\s\\]】)])(\\[${escaped}\\]|【${escaped}】|\\(${escaped}\\)|#${escaped})(?=$|[\\s\\[【(#])`,
            'g'
        );
    }

    function extractTagsFromTitle(title, settings, extraTags = []) {
        if (!title) return [];
        const tagList = getTagList(settings, extraTags);
        const found = [];
        for (const tag of tagList) {
            const re = buildTagVariantsRegex(tag);
            if (re.test(title)) {
                found.push(tag);
            }
        }
        return found;
    }

    function stripTagsFromTitle(title, settings, extraTags = []) {
        if (!title) return '';
        let out = String(title).trim();
        const tagList = getTagList(settings, extraTags);
        for (let pass = 0; pass < 2; pass++) {
            const before = out;
            for (const tag of tagList) {
                const escaped = escapeRegExp(tag);
                const re = new RegExp(
                    `(^|[\\s\\]】)])(?:\\[${escaped}\\]|【${escaped}】|\\(${escaped}\\)|#${escaped})(?=$|[\\s\\[【(#])`,
                    'g'
                );
                out = out.replace(re, '$1 ');
            }
            out = out.replace(/\s+/g, ' ').trim();
            if (out === before) break;
        }
        return out;
    }

    function formatDisplayDate(ms) {
        if (!ms || !Number.isFinite(Number(ms))) return '—';
        const d = new Date(Number(ms));
        if (Number.isNaN(d.getTime())) return '—';
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    function formatShortDate(ms) {
        if (!ms || !Number.isFinite(Number(ms))) return '—';
        const d = new Date(Number(ms));
        if (Number.isNaN(d.getTime())) return '—';
        return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${d.getFullYear()}`;
    }

    function templateToCorePattern(template) {
        return escapeRegExp(String(template || '').trim()).replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) =>
            t === 'YYYY' ? '\\d{4}' : '\\d{2}'
        );
    }

    function templateToRegex(template) {
        return new RegExp(`^${templateToCorePattern(template)}`);
    }

    function matchTimestampEdge(title, settings) {
        if (!title) return null;
        const trimmed = String(title).trim();

        const tryPatterns = (patterns, position) => {
            for (const re of patterns) {
                const m = trimmed.match(re);
                if (m) {
                    const matched = m[0].trim();
                    const rest = (
                        position === 'prefix'
                            ? trimmed.slice(m[0].length)
                            : trimmed.slice(0, trimmed.length - m[0].length)
                    ).trim();
                    return { position, matched, rest };
                }
            }
            return null;
        };

        // 1. 先检查自定义模板（首/尾）
        try {
            const core = templateToCorePattern(getActiveTemplate(settings));
            if (core) {
                const customPrefix = new RegExp(`^${core}(?:\\s+|$)`);
                const customSuffix = new RegExp(`(?:^|\\s+)${core}$`);
                const hit =
                    tryPatterns([customPrefix], 'prefix') || tryPatterns([customSuffix], 'suffix');
                if (hit) return hit;
            }
        } catch {
            // ignore
        }

        // 2. 检查内置前缀格式，再检查内置后缀格式
        const prefixHit = tryPatterns(PREFIX_REGEXES, 'prefix');
        if (prefixHit) return prefixHit;

        const suffixHit = tryPatterns(SUFFIX_REGEXES, 'suffix');
        if (suffixHit) return suffixHit;

        // 3. 若标题先带了标签再带时间戳（例如 "[学习] [2026-11-28 23:26] 标题" 或 "标题 [学习] [2026-11-28 23:26]"），剥去标签后重试
        const withoutTags = stripTagsFromTitle(trimmed, settings);
        if (withoutTags && withoutTags !== trimmed) {
            return matchTimestampEdge(withoutTags, settings);
        }

        return null;
    }

    function hasTimestamp(title, settings) {
        return Boolean(matchTimestampEdge(title, settings));
    }

    function buildKnownTagUnitPattern(settings, extraTags = []) {
        const tagList = getTagList(settings, extraTags);
        if (tagList.length === 0) return null;
        const alts = tagList.map((tag) => {
            const e = escapeRegExp(tag);
            return `(?:\\[${e}\\]|【${e}】|\\(${e}\\)|#${e})`;
        });
        return `(?:${alts.join('|')})`;
    }

    function stripTimestamp(title, settings, extraTags = []) {
        if (!title) return '';
        let out = String(title).trim();
        const tagUnit = buildKnownTagUnitPattern(settings, extraTags);
        const corePatterns = [...CORE_TIMESTAMP_PATTERNS];
        try {
            const core = templateToCorePattern(getActiveTemplate(settings));
            if (core) corePatterns.unshift(core);
        } catch {
            // ignore
        }

        const leadingTagsRe = tagUnit ? `(?:${tagUnit}\\s*)*` : '';
        const trailingTagsRe = tagUnit ? `(?:\\s*${tagUnit})*` : '';

        for (let i = 0; i < 3; i++) {
            let changed = false;
            for (const core of corePatterns) {
                const prefixRe = new RegExp(`^(${leadingTagsRe})${core}(?:\\s+|(?=[【\\[(#])|$)`);
                const suffixRe = new RegExp(
                    `(?:^|\\s+|(?<=[】\\])]))(?:[|｜\\-–—]\\s*)?${core}(${trailingTagsRe})$`
                );

                let next = out.replace(prefixRe, '$1 ').replace(/\s+/g, ' ').trim();
                if (next === out) {
                    next = out.replace(suffixRe, ' $1').replace(/\s+/g, ' ').trim();
                }
                if (next !== out) {
                    out = next;
                    changed = true;
                }
            }
            if (!changed) break;
        }
        return out.replace(/^[|｜\-–—]\s*/, '').replace(/\s*[|｜\-–—]$/, '').trim();
    }

    function stripTimestampAndTags(title, settings, extraTags = []) {
        const noTs = stripTimestamp(title, settings, extraTags);
        const noTags = stripTagsFromTitle(noTs, settings, extraTags);
        return stripTimestamp(noTags, settings, extraTags);
    }

    /** 解析标题中的所有结构化信息：纯标题、时间戳、位置、标签列表。 */
    function parseTitleMeta(title, settings, extraTags = []) {
        const raw = String(title || '').trim();
        const tags = extractTagsFromTitle(raw, settings, extraTags);
        const edge = matchTimestampEdge(raw, settings);
        const cleanTitle = stripTimestampAndTags(raw, settings, extraTags) || raw;
        const parsedMs = parseTimestampFromTitle(raw);
        return {
            rawTitle: raw,
            cleanTitle,
            hasTimestamp: Boolean(edge),
            timestampText: edge ? edge.matched : '',
            timestampPosition: edge ? edge.position : null,
            parsedMs,
            tags,
        };
    }

    /** 结合 Gemini 原生标题与扩展内本地时间戳/标签，生成用于界面展示和导出的完整标题。 */
    function buildDisplayTitleFromRecord(record, settings = DEFAULT_SETTINGS) {
        const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
        const rawTitle = String(record?.title || '').trim() || '未命名对话';
        const extraTags = Array.isArray(record?.appliedTags) ? record.appliedTags : [];
        const meta = parseTitleMeta(rawTitle, s, extraTags);

        const localTags = Array.isArray(record?.localTags) ? record.localTags.filter(Boolean) : [];
        const mergedTags = Array.from(new Set([...meta.tags, ...localTags]));
        const hasLocalTs = Boolean(record?.localTimestamp && (record.localTimestamp.text || record.localTimestamp.ms));

        // 若没有扩展内本地追加的时间戳与标签，直接保留原展示标题
        if (!hasLocalTs && localTags.length === 0) {
            return rawTitle;
        }

        const pos = record?.localTimestamp?.position || s.position || 'prefix';
        const timePart = meta.hasTimestamp
            ? meta.timestampText
            : hasLocalTs
              ? record.localTimestamp.text || formatTimestamp(record.localTimestamp.ms, getActiveTemplate(s))
              : '';
        let normalizedTime = String(timePart || '').trim();
        if (pos === 'suffix' && normalizedTime.endsWith('|')) {
            normalizedTime = normalizedTime.replace(/\s*\|$/, '').trim();
        }
        const tagPart = mergedTags.map((t) => formatTag(t, s.tagStyle)).filter(Boolean).join(' ');
        const badges = [normalizedTime, tagPart].filter(Boolean).join(' ').trim();
        if (!badges) return meta.cleanTitle || rawTitle;

        const core = meta.cleanTitle || rawTitle;
        return (pos === 'suffix' ? `${core} ${badges}` : `${badges} ${core}`).replace(/\s+/g, ' ').trim();
    }

    /** 构造带时间戳和可选标签的新标题（支持前缀/后缀位置）。 */
    function buildFormattedTitle({
        rawTitle,
        timestampMs = Date.now(),
        settings = DEFAULT_SETTINGS,
        tag = undefined,
        includeTimestamp = true,
        position = undefined,
        preserveExistingTags = false,
        useDefaultTag = false,
        extraTags = [],
    }) {
        const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
        const meta = parseTitleMeta(rawTitle, s, extraTags);
        const coreTitle = meta.cleanTitle || String(rawTitle || '').trim();

        let effectiveTags = [];
        if (tag !== undefined) {
            const cleanTag = String(tag || '').trim();
            if (cleanTag) effectiveTags = [cleanTag];
        } else if (preserveExistingTags && meta.tags.length > 0) {
            effectiveTags = meta.tags;
        } else if (useDefaultTag) {
            const def = String(s.defaultTag || '').trim();
            if (def) effectiveTags = [def];
        }

        const timePart = includeTimestamp ? formatTimestamp(timestampMs, getActiveTemplate(s)).trim() : '';
        const tagPart = effectiveTags.map((t) => formatTag(t, s.tagStyle)).filter(Boolean).join(' ');

        // 当用户只选后缀且模板末尾带 '|'（如 YYYY-MM-DD HH:mm |）时，把 '|' 改成前置分隔或去掉尾部 '|' 更美观
        let normalizedTimePart = timePart;
        const pos = position || s.position || 'prefix';
        if (pos === 'suffix' && normalizedTimePart.endsWith('|')) {
            normalizedTimePart = normalizedTimePart.replace(/\s*\|$/, '').trim();
        }

        const badgeParts = [normalizedTimePart, tagPart].filter(Boolean).join(' ').trim();
        if (!badgeParts) return coreTitle;

        if (pos === 'suffix') {
            return `${coreTitle} ${badgeParts}`.replace(/\s+/g, ' ').trim();
        }
        return `${badgeParts} ${coreTitle}`.replace(/\s+/g, ' ').trim();
    }

    /** 从带时间戳（前缀或后缀）的标题中解析出毫秒时间戳。 */
    function parseTimestampFromTitle(title) {
        if (!title) return null;
        const trimmed = String(title).trim();

        // 匹配任意位置的 YYYY-MM-DD HH:mm[:ss] 或 YYYY年MM月DD日 HH:mm
        let m = trimmed.match(
            /(?:^|\s)\[?(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日]?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\]?(?=\s|$|\|)/
        );
        if (m) {
            const d = new Date(
                Number(m[1]),
                Number(m[2]) - 1,
                Number(m[3]),
                Number(m[4] || 0),
                Number(m[5] || 0),
                Number(m[6] || 0)
            );
            const ms = d.getTime();
            if (!Number.isNaN(ms)) return ms;
        }

        // 20261128_2326
        m = trimmed.match(/(?:^|\s)(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})?(?=\s|$)/);
        if (m) {
            const d = new Date(
                Number(m[1]),
                Number(m[2]) - 1,
                Number(m[3]),
                Number(m[4]),
                Number(m[5]),
                Number(m[6] || 0)
            );
            const ms = d.getTime();
            if (!Number.isNaN(ms)) return ms;
        }

        return null;
    }

    /** 将 API 返回的秒、毫秒、或 [seconds, nanos] 元组标准化为毫秒时间戳。 */
    function normalizeApiTimestamp(raw) {
        if (Array.isArray(raw) && raw.length === 2) {
            const sec = Number(raw[0]);
            const nanos = Number(raw[1]);
            if (
                Number.isInteger(sec) &&
                Number.isInteger(nanos) &&
                sec >= MIN_PLAUSIBLE_SEC &&
                sec <= MAX_PLAUSIBLE_SEC &&
                nanos >= 0 &&
                nanos < 1e9
            ) {
                return sec * 1000 + Math.floor(nanos / 1e6);
            }
            return null;
        }

        if (typeof raw === 'number' && Number.isFinite(raw)) {
            if (raw >= MIN_PLAUSIBLE_SEC && raw <= MAX_PLAUSIBLE_SEC) {
                return Math.floor(raw * 1000);
            }
            if (raw >= MIN_PLAUSIBLE_SEC * 1000 && raw <= MAX_PLAUSIBLE_SEC * 1000) {
                return Math.floor(raw);
            }
        }

        if (typeof raw === 'string' && /^\d{10,13}$/.test(raw)) {
            return normalizeApiTimestamp(Number(raw));
        }

        return null;
    }

    ns.timestamp = {
        pad2,
        escapeRegExp,
        getActiveTemplate,
        formatTimestamp,
        formatTag,
        getTagList,
        extractTagsFromTitle,
        stripTagsFromTitle,
        formatDisplayDate,
        formatShortDate,
        templateToRegex,
        hasTimestamp,
        hasTimestampPrefix: hasTimestamp,
        stripTimestamp,
        stripTimestampPrefix: stripTimestamp,
        stripTimestampAndTags,
        parseTitleMeta,
        buildFormattedTitle,
        buildDisplayTitleFromRecord,
        parseTimestampFromTitle,
        normalizeApiTimestamp,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
