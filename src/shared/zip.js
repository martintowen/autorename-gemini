(function (root) {
    'use strict';

    const ns = (root.GeminiExt = root.GeminiExt || {});

    const CRC_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            }
            table[i] = c >>> 0;
        }
        return table;
    })();

    function crc32(bytes) {
        let crc = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) {
            crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    function dosTimeDate(date = new Date()) {
        const year = Math.max(1980, date.getFullYear());
        const dosTime =
            ((date.getHours() & 0x1f) << 11) |
            ((date.getMinutes() & 0x3f) << 5) |
            ((date.getSeconds() >> 1) & 0x1f);
        const dosDate =
            (((year - 1980) & 0x7f) << 9) |
            (((date.getMonth() + 1) & 0x0f) << 5) |
            (date.getDate() & 0x1f);
        return { dosTime, dosDate };
    }

    /**
     * 零依赖构建标准 UTF-8 ZIP 归档（STORE 模式，兼容 Windows / macOS / Linux 解压）。
     * @param {Array<{ name: string, content: string | Uint8Array, date?: Date }>} files
     * @returns {Uint8Array}
     */
    function createZipBytes(files) {
        const encoder = new TextEncoder();
        const usedNames = new Set();
        const localParts = [];
        const centralParts = [];
        let offset = 0;

        for (const file of files) {
            let safeName = String(file.name || 'file.txt').replace(/^\/+/, '');
            if (usedNames.has(safeName)) {
                const dot = safeName.lastIndexOf('.');
                const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
                const ext = dot > 0 ? safeName.slice(dot) : '';
                let idx = 2;
                while (usedNames.has(`${stem}_${idx}${ext}`)) idx++;
                safeName = `${stem}_${idx}${ext}`;
            }
            usedNames.add(safeName);

            const nameBytes = encoder.encode(safeName);
            const dataBytes =
                file.content instanceof Uint8Array ? file.content : encoder.encode(String(file.content || ''));
            const crc = crc32(dataBytes);
            const { dosTime, dosDate } = dosTimeDate(file.date || new Date());

            // Local file header (30 bytes + filename)
            const localHeader = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(localHeader.buffer);
            lv.setUint32(0, 0x04034b50, true);
            lv.setUint16(4, 20, true); // version needed
            lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
            lv.setUint16(8, 0, true); // STORE compression
            lv.setUint16(10, dosTime, true);
            lv.setUint16(12, dosDate, true);
            lv.setUint32(14, crc, true);
            lv.setUint32(18, dataBytes.length, true);
            lv.setUint32(22, dataBytes.length, true);
            lv.setUint16(26, nameBytes.length, true);
            lv.setUint16(28, 0, true);
            localHeader.set(nameBytes, 30);

            localParts.push(localHeader, dataBytes);

            // Central directory header (46 bytes + filename)
            const centralHeader = new Uint8Array(46 + nameBytes.length);
            const cv = new DataView(centralHeader.buffer);
            cv.setUint32(0, 0x02014b50, true);
            cv.setUint16(4, 20, true);
            cv.setUint16(6, 20, true);
            cv.setUint16(8, 0x0800, true);
            cv.setUint16(10, 0, true);
            cv.setUint16(12, dosTime, true);
            cv.setUint16(14, dosDate, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, dataBytes.length, true);
            cv.setUint32(24, dataBytes.length, true);
            cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true);
            cv.setUint16(32, 0, true);
            cv.setUint16(34, 0, true);
            cv.setUint16(36, 0, true);
            cv.setUint32(38, 0, true);
            cv.setUint32(42, offset, true);
            centralHeader.set(nameBytes, 46);

            centralParts.push(centralHeader);
            offset += localHeader.length + dataBytes.length;
        }

        const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, centralParts.length, true);
        ev.setUint16(10, centralParts.length, true);
        ev.setUint32(12, centralSize, true);
        ev.setUint32(16, offset, true);
        ev.setUint16(20, 0, true);

        const totalSize = offset + centralSize + eocd.length;
        const out = new Uint8Array(totalSize);
        let pos = 0;
        for (const p of [...localParts, ...centralParts, eocd]) {
            out.set(p, pos);
            pos += p.length;
        }
        return out;
    }

    ns.zip = {
        crc32,
        createZipBytes,
    };
})(typeof globalThis !== 'undefined' ? globalThis : self);
