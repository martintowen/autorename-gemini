(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { FORMAT_PRESETS, DEFAULT_SETTINGS } = ns;

    const MIN_PLAUSIBLE_SEC = 1672531200; // 2023-01-01T00:00:00Z
    const MAX_PLAUSIBLE_SEC = 2524608000; // 2050-01-01T00:00:00Z

    const TIMESTAMP_PREFIX_PATTERNS = [
        /^\[\d{2,4}[-/年]\d{1,2}[-/月]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\]\s*/,
        /^\[\d{1,2}[-/]\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?\]\s*/,
        /^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?\s*[|｜\-–—]\s*/,
        /^\d{6,8}[_-]\d{4,6}\s+/,
    ];

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function escapeRegExp(str) {
        return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function getActiveTemplate(settings) {
        const s = settings || DEFAULT_SETTINGS;
        if (s.formatKey === 'custom') {
            return s.customTemplate || DEFAULT_SETTINGS.customTemplate;
        }
        return (FORMAT_PRESETS[s.formatKey] || FORMAT_PRESETS.bracket_hm).template;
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
        return template.replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) => tokens[t]);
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

    function templateToRegex(template) {
        const pattern = escapeRegExp(template).replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (t) =>
            t === 'YYYY' ? '\\d{4}' : '\\d{2}'
        );
        return new RegExp('^' + pattern.trimStart());
    }

    function hasTimestampPrefix(title, settings) {
        if (!title) return false;
        const trimmed = title.trim();
        if (TIMESTAMP_PREFIX_PATTERNS.some((re) => re.test(trimmed))) {
            return true;
        }
        try {
            return templateToRegex(getActiveTemplate(settings)).test(trimmed);
        } catch {
            return false;
        }
    }

    function stripTimestampPrefix(title) {
        if (!title) return '';
        let out = title.trim();
        for (const re of TIMESTAMP_PREFIX_PATTERNS) {
            out = out.replace(re, '');
        }
        return out.trim();
    }

    /** 从带时间戳前缀的标题中解析出毫秒时间戳（用于老对话兜底）。 */
    function parseTimestampFromTitle(title) {
        if (!title) return null;
        const trimmed = title.trim();

        // [2026-11-28 23:26] or 2026-11-28 23:26 | or [2026/11/28 23:26:45]
        let m = trimmed.match(/^\[?(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日]?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\]?/);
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
            return Number.isNaN(ms) ? null : ms;
        }

        // 20261128_2326
        m = trimmed.match(/^(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})?\s+/);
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
            return Number.isNaN(ms) ? null : ms;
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
        formatDisplayDate,
        formatShortDate,
        templateToRegex,
        hasTimestampPrefix,
        stripTimestampPrefix,
        parseTimestampFromTitle,
        normalizeApiTimestamp,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
