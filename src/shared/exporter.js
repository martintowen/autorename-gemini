(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { formatDisplayDate, stripTimestampAndTags } = ns.timestamp;
    const normalizeChatId = (raw) =>
        ns.storage?.canonicalChatId ? ns.storage.canonicalChatId(raw) : String(raw || '').trim().replace(/^c_/, '');

    function sanitizeFilename(name, fallback = 'gemini-chat') {
        const cleaned = String(name || '')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80);
        return cleaned || fallback;
    }

    function formatRoleLabel(role) {
        if (role === 'user') return 'User';
        if (role === 'model' || role === 'assistant') return 'Gemini';
        return role || 'Message';
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function renderInlineMarkdownToHtml(rawText) {
        const codeTokens = [];
        let s = String(rawText || '').replace(/`([^`\n]+)`/g, (_m, code) => {
            const idx = codeTokens.length;
            codeTokens.push(`<code>${escapeHtml(code)}</code>`);
            return `\u0000CODE${idx}\u0000`;
        });

        s = escapeHtml(s);
        s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_m, label, url) => {
            return `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`;
        });
        s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
        s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
        s = s.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
        s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
        return s;
    }

    function renderMarkdownToHtml(markdownText) {
        const src = String(markdownText || '').replace(/\r\n/g, '\n');
        if (!src.trim()) return '';

        // 1. 提取 fenced code blocks，避免内部被误解析为标题/列表
        const codeBlocks = [];
        const withPlaceholders = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
            const idx = codeBlocks.length;
            const langBadge = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : '';
            codeBlocks.push(
                `<div class="code-wrap">${langBadge}<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`
            );
            return `\n\u0000BLOCK${idx}\u0000\n`;
        });

        const lines = withPlaceholders.split('\n');
        const html = [];
        let i = 0;

        while (i < lines.length) {
            const line = lines[i];
            const trimmed = line.trim();

            if (!trimmed) {
                i++;
                continue;
            }

            const blockMatch = trimmed.match(/^\u0000BLOCK(\d+)\u0000$/);
            if (blockMatch) {
                html.push(codeBlocks[Number(blockMatch[1])] || '');
                i++;
                continue;
            }

            if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
                html.push('<hr />');
                i++;
                continue;
            }

            const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
            if (headingMatch) {
                const level = headingMatch[1].length;
                html.push(`<h${level}>${renderInlineMarkdownToHtml(headingMatch[2])}</h${level}>`);
                i++;
                continue;
            }

            // Markdown table
            if (
                trimmed.includes('|') &&
                i + 1 < lines.length &&
                /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1])
            ) {
                const parseRow = (rowLine) =>
                    rowLine
                        .trim()
                        .replace(/^\|/, '')
                        .replace(/\|$/, '')
                        .split('|')
                        .map((c) => c.trim());
                const headers = parseRow(line);
                i += 2;
                const rows = [];
                while (i < lines.length && lines[i].trim().includes('|')) {
                    rows.push(parseRow(lines[i]));
                    i++;
                }
                const ths = headers.map((h) => `<th>${renderInlineMarkdownToHtml(h)}</th>`).join('');
                const trs = rows
                    .map((r) => `<tr>${r.map((c) => `<td>${renderInlineMarkdownToHtml(c)}</td>`).join('')}</tr>`)
                    .join('');
                html.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
                continue;
            }

            // Blockquote
            if (/^>\s?/.test(trimmed)) {
                const quoteLines = [];
                while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
                    quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
                    i++;
                }
                html.push(`<blockquote>${quoteLines.map(renderInlineMarkdownToHtml).join('<br />')}</blockquote>`);
                continue;
            }

            // Unordered list
            if (/^[-*+]\s+/.test(trimmed)) {
                const items = [];
                while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                    items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
                    i++;
                }
                html.push(`<ul>${items.map((it) => `<li>${renderInlineMarkdownToHtml(it)}</li>`).join('')}</ul>`);
                continue;
            }

            // Ordered list
            if (/^\d+\.\s+/.test(trimmed)) {
                const items = [];
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
                    i++;
                }
                html.push(`<ol>${items.map((it) => `<li>${renderInlineMarkdownToHtml(it)}</li>`).join('')}</ol>`);
                continue;
            }

            // Paragraph
            const paraLines = [];
            while (i < lines.length) {
                const cur = lines[i];
                const curTrim = cur.trim();
                if (
                    !curTrim ||
                    /^\u0000BLOCK\d+\u0000$/.test(curTrim) ||
                    /^(#{1,6})\s+/.test(curTrim) ||
                    /^>\s?/.test(curTrim) ||
                    /^\s*[-*+]\s+/.test(cur) ||
                    /^\s*\d+\.\s+/.test(cur) ||
                    /^(?:---+|___+|\*\*\*+)$/.test(curTrim)
                ) {
                    break;
                }
                paraLines.push(cur);
                i++;
            }
            html.push(`<p>${paraLines.map(renderInlineMarkdownToHtml).join('<br />')}</p>`);
        }

        return html.join('\n');
    }

    /** 将 Markdown 文本转换为无 Markdown 语法的干净纯文本（用于 Plain Text 预览与 .txt 导出）。 */
    function markdownToPlainText(markdownText) {
        const src = String(markdownText || '').replace(/\r\n/g, '\n');
        if (!src.trim()) return '';

        // 1. 提取 fenced code blocks，避免内部符号被当作 Markdown 语法剥离
        const codeBlocks = [];
        let out = src.replace(/(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\1/g, (_m, _fence, lang, code) => {
            const idx = codeBlocks.length;
            const cleanLang = String(lang || '').trim();
            const cleanCode = String(code || '').replace(/\n+$/, '');
            const header = cleanLang ? `[${cleanLang}]\n` : '';
            codeBlocks.push(`${header}${cleanCode}`);
            return `\u0000PTCODE${idx}\u0000`;
        });

        // 2. 提取行内代码，避免内部 * / # / _ 被误剥离
        const inlineCodes = [];
        out = out.replace(/``\s*([^\n]+?)\s*``|`([^`\n]+)`/g, (_m, c1, c2) => {
            const idx = inlineCodes.length;
            inlineCodes.push(c1 !== undefined ? c1 : c2 || '');
            return `\u0000PTINLINE${idx}\u0000`;
        });

        // 3. 逐行处理块级语法（标题、分隔线、表格、引用、列表、块级公式）
        const lines = out.split('\n');
        const processed = [];
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            const trimmed = line.trim();

            if (/^\$\$$/.test(trimmed)) {
                continue;
            }
            if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
                processed.push('────────────────────');
                continue;
            }
            // 跳过 Markdown 表格分隔行 | --- | --- |
            if (/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line)) {
                continue;
            }
            // 表格数据行：去掉首尾竖线并保留分隔
            if (/^\s*\|.*\|\s*$/.test(line)) {
                const cells = line
                    .trim()
                    .replace(/^\|/, '')
                    .replace(/\|$/, '')
                    .split('|')
                    .map((c) => c.trim());
                line = cells.join(' | ');
            } else {
                // 标题
                line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
                // 引用块
                line = line.replace(/^\s*(?:>\s?)+/, '');
                // 无序列表
                line = line.replace(/^(\s*)[-*+]\s+/, '$1• ');
            }
            processed.push(line);
        }
        out = processed.join('\n');

        // 4. 行内语法：图片、链接、加粗、斜体、删除线、转义符
        out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt) => (alt ? `[图片: ${alt}]` : '[图片]'));
        out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_m, label, url) =>
            label === url ? url : `${label} (${url})`
        );
        out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
        out = out.replace(/__([^_\n]+)__/g, '$1');
        out = out.replace(/~~([^~\n]+)~~/g, '$1');
        out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
        out = out.replace(/(^|[^\w_])_([^_\n]+)_(?=[^\w_]|$)/g, '$1$2');
        out = out.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');

        // 5. 还原行内代码与代码块
        out = out.replace(/\u0000PTINLINE(\d+)\u0000/g, (_m, idx) => inlineCodes[Number(idx)] || '');
        out = out.replace(/\u0000PTCODE(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] || '');

        return out.replace(/\n{3,}/g, '\n\n').trim();
    }

    function getFormatMeta(format) {
        switch (format) {
            case 'markdown':
                return { ext: 'md', mime: 'text/markdown;charset=utf-8' };
            case 'json':
                return { ext: 'json', mime: 'application/json;charset=utf-8' };
            case 'html':
                return { ext: 'html', mime: 'text/html;charset=utf-8' };
            case 'text':
            default:
                return { ext: 'txt', mime: 'text/plain;charset=utf-8' };
        }
    }

    function serializeChat(chat, options = {}) {
        const format = options.format || 'markdown';
        const includeChat = options.includeChat !== false;
        const includeThinking = Boolean(options.includeThinking);
        const includeMetadata = Boolean(options.includeMetadata);
        const messages = Array.isArray(chat.messages) ? chat.messages : [];
        const tags = Array.isArray(chat.tags) ? chat.tags : [];
        const exportTitle = chat.displayTitle || chat.title || '未命名对话';

        if (format === 'json') {
            const payload = {
                id: chat.id,
                title: exportTitle,
            };
            if (includeMetadata) {
                payload.url = chat.url;
                payload.createdAt = chat.createdAt ? new Date(chat.createdAt).toISOString() : null;
                payload.updatedAt = chat.updatedAt ? new Date(chat.updatedAt).toISOString() : null;
                payload.tags = tags;
                payload.timestampSource = chat.timestampSource || null;
            }
            if (includeChat) {
                payload.messages = messages.map((m) => {
                    const item = { role: m.role, content: m.content || '' };
                    if (includeThinking && m.thinking) {
                        item.thinking = m.thinking;
                    }
                    if (includeMetadata && m.timestamp) {
                        item.timestamp = new Date(m.timestamp).toISOString();
                    }
                    return item;
                });
            }
            return JSON.stringify(payload, null, 2);
        }

        if (format === 'html') {
            const tagsHtml = tags.length > 0 ? `<span>Tags: ${escapeHtml(tags.join(', '))}</span>` : '';
            const metaHtml = includeMetadata
                ? `<div class="meta">
                    <span>ID: ${escapeHtml(chat.id)}</span>
                    <span>Created: ${escapeHtml(formatDisplayDate(chat.createdAt || chat.firstSeenAt))}</span>
                    <span>Updated: ${escapeHtml(formatDisplayDate(chat.updatedAt || chat.createdAt || chat.firstSeenAt))}</span>
                    ${tagsHtml}
                    <span>URL: <a href="${escapeHtml(chat.url)}">${escapeHtml(chat.url)}</a></span>
                   </div>`
                : '';

            const bodyHtml = !includeChat
                ? '<p class="empty">Chat content excluded by export options.</p>'
                : messages.length === 0
                  ? '<p class="empty">尚未捕获该对话正文（请在管理面板点击「补全缺失正文」或在 Gemini 中打开该对话）。</p>'
                  : messages
                        .map((m) => {
                            const thinkingHtml =
                                includeThinking && m.thinking
                                    ? `<details class="thinking"><summary>Thinking</summary><div class="md-body">${renderMarkdownToHtml(m.thinking)}</div></details>`
                                    : '';
                            return `<section class="msg ${escapeHtml(m.role)}">
                                <div class="msg-role">${escapeHtml(formatRoleLabel(m.role))}</div>
                                ${thinkingHtml}
                                <div class="md-body">${renderMarkdownToHtml(m.content || '')}</div>
                            </section>`;
                        })
                        .join('\n');

            return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(exportTitle)}</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 880px; margin: 36px auto; padding: 0 22px; color: #1f2328; line-height: 1.7; background: #fff; }
h1 { font-size: 24px; margin-bottom: 10px; line-height: 1.35; }
.meta { font-size: 12px; color: #57606a; display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 24px; padding-bottom: 12px; border-bottom: 1px solid #d0d7de; }
.msg { margin: 18px 0; padding: 16px 18px; border-radius: 12px; background: #f6f8fa; border: 1px solid #e5e7eb; }
.msg.user { background: #eef5ff; border-color: #d0e2ff; }
.msg-role { margin: 0 0 10px; font-size: 12px; font-weight: 700; color: #0969da; text-transform: uppercase; letter-spacing: 0.04em; }
.md-body h1, .md-body h2, .md-body h3, .md-body h4 { margin: 14px 0 8px; line-height: 1.35; }
.md-body h1 { font-size: 19px; } .md-body h2 { font-size: 17px; } .md-body h3 { font-size: 15px; }
.md-body p { margin: 8px 0; }
.md-body ul, .md-body ol { margin: 8px 0; padding-left: 22px; }
.md-body li { margin: 4px 0; }
.md-body blockquote { margin: 10px 0; padding: 4px 12px; border-left: 3px solid #9ca3af; color: #4b5563; background: rgba(0,0,0,0.025); }
.md-body code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: rgba(175, 184, 193, 0.22); padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
.code-wrap { margin: 10px 0; border-radius: 8px; overflow: hidden; border: 1px solid #d0d7de; background: #0f172a; color: #e2e8f0; }
.code-lang { padding: 4px 12px; font-size: 11px; color: #94a3b8; background: #1e293b; border-bottom: 1px solid #334155; }
.code-wrap pre { margin: 0; padding: 12px; overflow-x: auto; }
.code-wrap pre code { background: transparent; padding: 0; color: inherit; font-size: 13px; }
.md-body table { border-collapse: collapse; margin: 10px 0; width: 100%; font-size: 13px; }
.md-body th, .md-body td { border: 1px solid #d0d7de; padding: 6px 10px; text-align: left; }
.md-body th { background: rgba(0,0,0,0.04); }
.thinking { margin-bottom: 12px; padding: 8px 12px; background: rgba(0,0,0,0.04); border-radius: 8px; font-size: 13px; }
</style>
</head>
<body>
<h1>${escapeHtml(exportTitle)}</h1>
${metaHtml}
${bodyHtml}
</body>
</html>`;
        }

        const isMd = format === 'markdown';
        const lines = [];
        lines.push(isMd ? `# ${exportTitle}` : exportTitle);
        lines.push('');

        if (includeMetadata) {
            lines.push(isMd ? '## Metadata' : '--- Metadata ---');
            lines.push(`- ID: ${chat.id}`);
            lines.push(`- URL: ${chat.url}`);
            lines.push(`- Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)}`);
            lines.push(`- Updated: ${formatDisplayDate(chat.updatedAt || chat.createdAt || chat.firstSeenAt)}`);
            if (tags.length > 0) {
                lines.push(`- Tags: ${tags.join(', ')}`);
            }
            lines.push('');
        }

        if (includeChat) {
            if (messages.length === 0) {
                lines.push('(尚未捕获该对话正文：请在管理面板点击「补全缺失正文」或在 Gemini 网页中打开该对话一次)');
            } else {
                messages.forEach((m, idx) => {
                    const role = formatRoleLabel(m.role);
                    if (idx > 0) {
                        lines.push(isMd ? '---' : '────────────────────────────────────────');
                        lines.push('');
                    }
                    lines.push(isMd ? `## ${role}` : `[${role}]`);
                    lines.push('');
                    if (includeThinking && m.thinking) {
                        if (isMd) {
                            lines.push('<details><summary>Thinking</summary>');
                            lines.push('');
                            lines.push(m.thinking);
                            lines.push('');
                            lines.push('</details>');
                            lines.push('');
                        } else {
                            lines.push('--- Thinking ---');
                            lines.push(markdownToPlainText(m.thinking));
                            lines.push('----------------');
                            lines.push('');
                        }
                    }
                    const bodyText = isMd ? (m.content || '').trim() : markdownToPlainText(m.content || '');
                    lines.push(bodyText);
                    lines.push('');
                });
            }
        }

        return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    }

    function buildExportFilename(chat, format) {
        const { ext } = getFormatMeta(format);
        const base = sanitizeFilename(chat.displayTitle || chat.title, `gemini-${chat.id}`);
        return `${base}.${ext}`;
    }

    function buildTitleBackupPayload(chats, settings = {}) {
        const list = Array.isArray(chats) ? chats : [];
        const items = [];
        const seen = new Set();
        for (const c of list) {
            const id = normalizeChatId(c?.id);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            items.push({
                id,
                title: String(c.title || '').trim(),
                url: c.url || `https://gemini.google.com/app/${id}`,
                localTimestamp:
                    c.localTimestamp && typeof c.localTimestamp === 'object'
                        ? {
                              ms: Number(c.localTimestamp.ms) || Date.now(),
                              text: String(c.localTimestamp.text || ''),
                              position: c.localTimestamp.position === 'suffix' ? 'suffix' : 'prefix',
                          }
                        : null,
                localTags: Array.isArray(c.localTags) ? c.localTags.filter(Boolean) : [],
                appliedTags: Array.isArray(c.appliedTags) && c.appliedTags.length > 0 ? c.appliedTags.filter(Boolean) : null,
            });
        }
        return {
            type: 'gemini-ext-title-backup',
            schemaVersion: 1,
            exportedAt: new Date().toISOString(),
            tagSyncMode: settings.tagSyncMode || 'sync_title',
            count: items.length,
            items,
        };
    }

    function parseTitleBackupJson(jsonText) {
        if (!jsonText || typeof jsonText !== 'string') {
            return { ok: false, error: '文件内容为空' };
        }
        let parsed;
        try {
            parsed = JSON.parse(jsonText);
        } catch {
            return { ok: false, error: 'JSON 格式解析失败，请确认选择的是有效的备份文件' };
        }

        const rawItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
        if (!rawItems) {
            return { ok: false, error: '备份文件缺少 items 列表字段' };
        }
        if (parsed && !Array.isArray(parsed) && parsed.type && parsed.type !== 'gemini-ext-title-backup') {
            return { ok: false, error: `不支持的备份类型：${parsed.type}` };
        }

        const items = [];
        const seen = new Set();
        for (const entry of rawItems) {
            const id = normalizeChatId(entry?.id);
            const title = typeof entry?.title === 'string' ? entry.title.trim() : '';
            if (!id || !title || seen.has(id)) continue;
            seen.add(id);
            items.push({
                id,
                title,
                url: typeof entry.url === 'string' && entry.url ? entry.url : `https://gemini.google.com/app/${id}`,
                localTimestamp:
                    entry.localTimestamp && typeof entry.localTimestamp === 'object'
                        ? {
                              ms: Number(entry.localTimestamp.ms) || Date.now(),
                              text: String(entry.localTimestamp.text || ''),
                              position: entry.localTimestamp.position === 'suffix' ? 'suffix' : 'prefix',
                          }
                        : null,
                localTags: Array.isArray(entry.localTags)
                    ? Array.from(new Set(entry.localTags.map((t) => String(t || '').trim()).filter(Boolean)))
                    : [],
                appliedTags:
                    Array.isArray(entry.appliedTags) && entry.appliedTags.length > 0
                        ? Array.from(new Set(entry.appliedTags.map((t) => String(t || '').trim()).filter(Boolean)))
                        : null,
            });
        }

        if (items.length === 0) {
            return { ok: false, error: '备份文件中没有有效的对话命名记录' };
        }

        return {
            ok: true,
            backup: {
                exportedAt: parsed?.exportedAt || null,
                tagSyncMode: parsed?.tagSyncMode || null,
                count: items.length,
                items,
            },
        };
    }

    /**
     * 基于备份文件与当前对话映射计算差量恢复计划：仅处理备份文件中存在的对话，绝不改动新增对话。
     */
    function buildTitleRestorePlan(backupItems, currentChats, { mode = 'as_backup', settings = {} } = {}) {
        const currentById = new Map();
        for (const c of Array.isArray(currentChats) ? currentChats : []) {
            const id = normalizeChatId(c?.id);
            if (id) currentById.set(id, c);
        }

        const backupIds = new Set();
        const changed = [];
        const unchanged = [];
        const missing = [];

        for (const item of Array.isArray(backupItems) ? backupItems : []) {
            const id = normalizeChatId(item?.id);
            if (!id) continue;
            backupIds.add(id);

            const current = currentById.get(id);
            if (!current) {
                missing.push(item);
                continue;
            }

            const isClean = mode === 'clean_title';
            const cleanStripped = isClean
                ? stripTimestampAndTags(item.title, settings, item.appliedTags || []) || item.title
                : item.title;
            const targetTitle = String(cleanStripped || item.title || '').trim();
            const targetLocalTimestamp = isClean ? null : item.localTimestamp || null;
            const targetLocalTags = isClean ? [] : Array.isArray(item.localTags) ? item.localTags : [];
            const targetAppliedTags = isClean
                ? null
                : Array.isArray(item.appliedTags) && item.appliedTags.length > 0
                  ? item.appliedTags
                  : null;

            const curTitle = String(current.title || '').trim();
            const needsGeminiRename = Boolean(targetTitle && targetTitle !== curTitle);
            const curLocalTsJson = JSON.stringify(current.localTimestamp ?? null);
            const targetLocalTsJson = JSON.stringify(targetLocalTimestamp ?? null);
            const curLocalTagsJson = JSON.stringify(Array.isArray(current.localTags) ? current.localTags : []);
            const targetLocalTagsJson = JSON.stringify(targetLocalTags);
            const curAppliedTagsJson = JSON.stringify(
                Array.isArray(current.appliedTags) && current.appliedTags.length > 0 ? current.appliedTags : null
            );
            const targetAppliedTagsJson = JSON.stringify(targetAppliedTags);

            const needsLocalUpdate =
                curLocalTsJson !== targetLocalTsJson ||
                curLocalTagsJson !== targetLocalTagsJson ||
                curAppliedTagsJson !== targetAppliedTagsJson;

            if (!needsGeminiRename && !needsLocalUpdate) {
                unchanged.push(item);
                continue;
            }

            changed.push({
                id,
                currentTitle: curTitle,
                currentDisplayTitle: current.displayTitle || curTitle,
                targetTitle,
                targetLocalTimestamp,
                targetLocalTags,
                targetAppliedTags,
                needsGeminiRename,
                needsLocalUpdate,
            });
        }

        let untouchedNewCount = 0;
        for (const id of currentById.keys()) {
            if (!backupIds.has(id)) untouchedNewCount++;
        }

        return {
            totalBackup: backupIds.size,
            changed,
            unchanged,
            missing,
            untouchedNewCount,
        };
    }

    ns.exporter = {
        sanitizeFilename,
        getFormatMeta,
        renderMarkdownToHtml,
        markdownToPlainText,
        serializeChat,
        buildExportFilename,
        buildTitleBackupPayload,
        parseTitleBackupJson,
        buildTitleRestorePlan,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
