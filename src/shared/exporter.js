(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});
    const { formatDisplayDate } = ns.timestamp;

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

        if (format === 'json') {
            const payload = {
                id: chat.id,
                title: chat.title,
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
                    <span>Updated: ${escapeHtml(formatDisplayDate(chat.updatedAt))}</span>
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
                                    ? `<details class="thinking"><summary>Thinking</summary><pre>${escapeHtml(m.thinking)}</pre></details>`
                                    : '';
                            return `<section class="msg ${escapeHtml(m.role)}">
                                <h3>${escapeHtml(formatRoleLabel(m.role))}</h3>
                                ${thinkingHtml}
                                <pre class="content">${escapeHtml(m.content || '')}</pre>
                            </section>`;
                        })
                        .join('\n');

            return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(chat.title)}</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 860px; margin: 32px auto; padding: 0 20px; color: #1f2328; line-height: 1.6; }
h1 { font-size: 22px; margin-bottom: 8px; }
.meta { font-size: 12px; color: #57606a; display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 24px; padding-bottom: 12px; border-bottom: 1px solid #d0d7de; }
.msg { margin: 16px 0; padding: 14px 16px; border-radius: 10px; background: #f6f8fa; }
.msg.user { background: #eef5ff; }
.msg h3 { margin: 0 0 8px; font-size: 13px; color: #0969da; text-transform: uppercase; }
.content, .thinking pre { white-space: pre-wrap; word-break: break-word; font-family: inherit; margin: 0; }
.thinking { margin-bottom: 10px; padding: 8px 10px; background: rgba(0,0,0,0.04); border-radius: 6px; font-size: 12px; }
</style>
</head>
<body>
<h1>${escapeHtml(chat.title)}</h1>
${metaHtml}
${bodyHtml}
</body>
</html>`;
        }

        const isMd = format === 'markdown';
        const lines = [];
        lines.push(isMd ? `# ${chat.title}` : chat.title);
        lines.push('');

        if (includeMetadata) {
            lines.push(isMd ? '## Metadata' : '--- Metadata ---');
            lines.push(`- ID: ${chat.id}`);
            lines.push(`- URL: ${chat.url}`);
            lines.push(`- Created: ${formatDisplayDate(chat.createdAt || chat.firstSeenAt)}`);
            lines.push(`- Updated: ${formatDisplayDate(chat.updatedAt)}`);
            if (tags.length > 0) {
                lines.push(`- Tags: ${tags.join(', ')}`);
            }
            lines.push('');
        }

        if (includeChat) {
            if (messages.length === 0) {
                lines.push('(尚未捕获该对话正文：请在管理面板点击「补全缺失正文」或在 Gemini 网页中打开该对话一次)');
            } else {
                for (const m of messages) {
                    const role = formatRoleLabel(m.role);
                    lines.push(isMd ? `## ${role}` : `=== ${role} ===`);
                    if (includeThinking && m.thinking) {
                        if (isMd) {
                            lines.push('<details><summary>Thinking</summary>');
                            lines.push('');
                            lines.push(m.thinking);
                            lines.push('');
                            lines.push('</details>');
                            lines.push('');
                        } else {
                            lines.push('[Thinking]');
                            lines.push(m.thinking);
                            lines.push('[/Thinking]');
                        }
                    }
                    lines.push(m.content || '');
                    lines.push('');
                }
            }
        }

        return lines.join('\n');
    }

    function buildExportFilename(chat, format) {
        const { ext } = getFormatMeta(format);
        const base = sanitizeFilename(chat.title, `gemini-${chat.id}`);
        return `${base}.${ext}`;
    }

    ns.exporter = {
        sanitizeFilename,
        getFormatMeta,
        serializeChat,
        buildExportFilename,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
