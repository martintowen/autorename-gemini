(function () {
    'use strict';

    const CHANNEL = 'GEMINI_EXT_BRIDGE_V2';
    if (window.__geminiExtInterceptorInstalled) return;
    window.__geminiExtInterceptorInstalled = true;

    function shouldInspectUrl(url) {
        if (!url || typeof url !== 'string') return false;
        return (
            url.includes('batchexecute') ||
            url.includes('BardChatUi') ||
            url.includes('/_/BardChatUi') ||
            url.includes('/app')
        );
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
    if (typeof origFetch === 'function') {
        window.fetch = async function (...args) {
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
