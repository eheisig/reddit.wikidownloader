// ==UserScript==
// @name         Reddit Wiki Downloader
// @namespace    https://github.com/eheisig/reddit.wikidownloader
// @version      1.0.0
// @description  Download every wiki page of a subreddit as its original markdown source, in one zip
// @match        https://old.reddit.com/r/*/wiki*
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const DELAY_MS = 1000; // one request per second, well under Reddit's logged-in limit
  const EXT = {
    'automoderator-schedule': 'yaml',
    'config/automoderator': 'yaml',
    'config/stylesheet': 'css',
    usernotes: 'json',
    tbsettings: 'json',
    toolbox: 'json',
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  function crc32(bytes) {
    let c = 0xffffffff;
    for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // shortcut: stored (uncompressed) zip without zip64, fine for wiki text; breaks past 4 GB or 65535 files
  function makeZip(files, now = new Date()) {
    const enc = new TextEncoder();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const body = [];
    const central = [];
    let offset = 0;
    for (const { name, text } of files) {
      const n = enc.encode(name);
      const d = enc.encode(text);
      const crc = crc32(d);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true);
      h.setUint16(4, 20, true);
      h.setUint16(6, 0x0800, true); // UTF-8 names
      h.setUint16(10, time, true);
      h.setUint16(12, date, true);
      h.setUint32(14, crc, true);
      h.setUint32(18, d.length, true);
      h.setUint32(22, d.length, true);
      h.setUint16(26, n.length, true);
      body.push(h, n, d);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(12, time, true);
      c.setUint16(14, date, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, d.length, true);
      c.setUint32(24, d.length, true);
      c.setUint16(28, n.length, true);
      c.setUint32(42, offset, true);
      central.push(c, n);
      offset += 30 + n.length + d.length;
    }
    const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...body, ...central, end], { type: 'application/zip' });
  }

  // Page names come from the API: refuse anything that would escape the subreddit folder
  const isSafeName = (name) =>
    !name.includes('\\') && name.split('/').every((s) => s && s !== '.' && s !== '..');

  async function getJSON(url, log) {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.status === 429 && attempt < 3) {
        const wait = (Number(r.headers.get('retry-after')) || 60) * 1000;
        log(`Rate limited, waiting ${wait / 1000}s…`);
        await sleep(wait);
        continue;
      }
      if (r.redirected && r.url.includes('/login')) throw new Error('not logged in to Reddit');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }
  }

  async function downloadWiki(sub, log, delay = DELAY_MS) {
    const base = `${location.origin}/r/${sub}/wiki`;
    const names = (await getJSON(`${base}/pages.json`, log)).data;
    const files = [];
    const errors = [];
    for (const [i, name] of names.entries()) {
      log(`${i + 1}/${names.length}: ${name}`);
      if (!isSafeName(name)) {
        errors.push(`${name} (unsafe page name, skipped)`);
        continue;
      }
      await sleep(delay);
      try {
        const page = await getJSON(`${base}/${name.split('/').map(encodeURIComponent).join('/')}.json`, log);
        const text = page.data.content_md;
        if (text) files.push({ name: `${sub}/${name}.${EXT[name] || 'md'}`, text });
        else errors.push(`${name} (empty, skipped)`);
      } catch (e) {
        if (e.message === 'not logged in to Reddit') throw e;
        errors.push(`${name} (${e.message})`);
      }
    }
    return { files, errors, total: names.length };
  }

  if (typeof module !== 'undefined') {
    module.exports = { crc32, makeZip, isSafeName, downloadWiki };
    return;
  }

  const sub = location.pathname.match(/^\/r\/([^/]+)\/wiki/)?.[1];
  if (!sub) return;

  const btn = document.createElement('button');
  btn.textContent = `Download r/${sub} wiki`;
  Object.assign(btn.style, {
    position: 'fixed', right: '16px', bottom: '16px', zIndex: 9999,
    padding: '8px 12px', font: '13px sans-serif', cursor: 'pointer',
  });
  const log = (msg) => { btn.textContent = msg; };

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { files, errors, total } = await downloadWiki(sub, log);
      if (files.length) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(makeZip(files));
        a.download = `wikis_${sub}_${stamp}.zip`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
      if (errors.length) console.warn('[wiki downloader] skipped:\n' + errors.join('\n'));
      log(`Saved ${files.length}/${total} pages` + (errors.length ? ` (${errors.length} skipped, see console)` : ''));
    } catch (e) {
      log(`Failed: ${e.message}`);
    } finally {
      btn.disabled = false;
    }
  });
  document.body.appendChild(btn);
})();
