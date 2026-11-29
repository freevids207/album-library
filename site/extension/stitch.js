// stitch.js - HLS playlist parsing + segment assembly. Runs in THREE places:
//   * Chromium service worker (importScripts'd by background.js),
//   * Firefox background event page (loaded via manifest "background.scripts"),
//   * Chromium offscreen document (<script> in offscreen.html).
// So: no imports, no DOM assumptions, everything hung off self/globalThis.

(function (g) {
  'use strict';

  /** Resolve a possibly-relative URI against a base URL. */
  function abs(base, u) {
    try { return new URL(u, base).toString(); } catch (_) { return u; }
  }

  /**
   * Master playlist -> best (highest-BANDWIDTH) variant URL.
   * Returns null when the text is not a master playlist.
   */
  function bestVariant(masterText, masterUrl) {
    var lines = String(masterText).split(/\r?\n/);
    var best = null;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var bw = /BANDWIDTH=(\d+)/.exec(lines[i]);
      var bwN = bw ? parseInt(bw[1], 10) : 0;
      for (var j = i + 1; j < lines.length; j++) {
        var line = lines[j].trim();
        if (!line || line[0] === '#') continue;
        if (!best || bwN > best.bw) best = { bw: bwN, url: abs(masterUrl, line) };
        i = j;
        break;
      }
    }
    return best ? best.url : null;
  }

  /**
   * Master playlist -> [{ url, bw, height }] in document order.
   * height is 0 when the variant carries no RESOLUTION attribute.
   */
  function listVariants(masterText, masterUrl) {
    var lines = String(masterText).split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var bw = /BANDWIDTH=(\d+)/.exec(lines[i]);
      var res = /RESOLUTION=\d+x(\d+)/.exec(lines[i]);
      for (var j = i + 1; j < lines.length; j++) {
        var line = lines[j].trim();
        if (!line || line[0] === '#') continue;
        out.push({
          url: abs(masterUrl, line),
          bw: bw ? parseInt(bw[1], 10) : 0,
          height: res ? parseInt(res[1], 10) : 0
        });
        i = j;
        break;
      }
    }
    return out;
  }

  /**
   * Closest variant for a requested height: the highest rung <= target,
   * else the smallest rung above it, else null (caller falls back to best).
   */
  function variantForHeight(masterText, masterUrl, targetH) {
    var vs = listVariants(masterText, masterUrl).filter(function (v) { return v.height > 0; });
    if (!vs.length) return null;
    var le = null;
    var gt = null;
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i];
      if (v.height <= targetH && (!le || v.height > le.height)) le = v;
      else if (v.height > targetH && (!gt || v.height < gt.height)) gt = v;
    }
    return le || gt || null;
  }

  /**
   * Media playlist -> { segments: [url], init: url|null, key: {url, iv}|null }.
   * Handles EXT-X-MAP (fMP4 init) and EXT-X-KEY AES-128 (the common case).
   */
  function parseMedia(mediaText, mediaUrl) {
    var lines = String(mediaText).split(/\r?\n/);
    var out = { segments: [], init: null, key: null };
    var curKey = null;
    var seq = 0;
    var startSeq = 0;
    var bytePending = null; // {uri, len, off} awaiting continuation line? -> we ignore BYTERANGE (rare for this provider)
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) {
        startSeq = parseInt(line.split(':')[1], 10) || 0;
        seq = startSeq;
        continue;
      }
      if (line.indexOf('#EXT-X-MAP:') === 0) {
        var mu = /URI="([^"]+)"/.exec(line);
        if (mu) out.init = abs(mediaUrl, mu[1]);
        continue;
      }
      if (line.indexOf('#EXT-X-KEY:') === 0) {
        var method = /METHOD=([^,]+)/.exec(line);
        if (method && method[1].trim() === 'NONE') { curKey = null; continue; }
        var ku = /URI="([^"]+)"/.exec(line);
        var iv = /IV=0x([0-9a-fA-F]+)/.exec(line);
        curKey = ku
          ? { url: abs(mediaUrl, ku[1]), iv: iv ? iv[1] : null, seq: seq }
          : null;
        continue;
      }
      if (line[0] === '#') continue; // #EXTINF etc.
      out.segments.push({
        url: abs(mediaUrl, line),
        key: curKey ? { url: curKey.url, iv: curKey.iv, seq: seq } : null
      });
      seq++;
    }
    return out;
  }

  /**
   * Fetch with cookies first; retry anonymously when the host answers
   * ACAO:* (the CORS spec REJECTS credentialed fetches to such hosts, so
   * credentials:'include' alone throws "Failed to fetch"). Non-OK answers
   * (the segment CDN flaked with transient 403s that killed whole downloads)
   * are retried up to 4 attempts with backoff before giving up. Used
   * everywhere in this file so a download never dies on a header/CORS quirk
   * or one bad response.
   */
  function grab(url) {
    var tries = 0;
    function once() {
      // Absolute per-attempt deadline: a connection that stalls forever (no
      // RST, no data) used to hang the whole download as a frozen progress
      // dot. Generous (5 min) so a genuinely slow line still wins - only a
      // truly dead transfer ever hits it, and then it becomes a real error
      // instead of an eternal blue dot.
      var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var to = ac ? setTimeout(function () { try { ac.abort(); } catch (_) {} }, 5 * 60 * 1000) : 0;
      function isAbort(e) { return !!(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))); }
      function giveUp(e) {
        clearTimeout(to);
        var wasAbort = isAbort(e);
        if (++tries >= 4) {
          throw wasAbort ? new Error('timed out fetching ' + String(url).slice(0, 120)) : e;
        }
        return new Promise(function (r) { setTimeout(r, 750 * tries); }).then(once);
      }
      return fetch(url, { credentials: 'include', signal: ac ? ac.signal : undefined })
        .catch(function (e) {
          if (isAbort(e)) throw e; // stalled: no point trying the anonymous variant
          return fetch(url, { credentials: 'omit', signal: ac ? ac.signal : undefined });
        })
        .then(function (res) {
          clearTimeout(to);
          if (res.ok || ++tries >= 4) return res;
          return new Promise(function (r) { setTimeout(r, 750 * tries); }).then(once);
        }, giveUp);
    }
    // A network-level failure surfaces as the browser's bare "Failed to fetch",
    // which tells the owner nothing. Name the host and what to do about it.
    return once().catch(function (e) {
      var m = String((e && e.message) || e);
      if (/failed to fetch|networkerror|load failed|net::/i.test(m)) {
        var host = '';
        try { host = new URL(url).host; } catch (_) { /* relative */ }
        throw new Error('could not reach the video server' + (host ? ' (' + host + ')' : '') +
          ' - check the connection and retry');
      }
      throw e;
    });
  }

  /** hex string -> Uint8Array (16 bytes for AES IV). */
  function hexToBytes(hex) {
    var clean = hex.replace(/^0x/i, '');
    if (clean.length % 2) clean = '0' + clean;
    var out = new Uint8Array(clean.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  /** 16-byte big-endian media sequence number (used when playlist gives no explicit IV). */
  function seqIv(seq) {
    var out = new Uint8Array(16);
    for (var i = 15; i >= 8; i--) { out[i] = seq & 0xff; seq = Math.floor(seq / 256); }
    return out;
  }

  /** One AES-128-CBC decrypt via WebCrypto (available in all three contexts). */
  async function decryptAes128(data, keyUrl, ivHexOrSeq) {
    var keyBuf = await (await grab(keyUrl)).arrayBuffer();
    var cryptoObj = g.crypto || g.msCrypto;
    var key = await cryptoObj.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
    var iv = typeof ivHexOrSeq === 'string' ? hexToBytes(ivHexOrSeq) : seqIv(ivHexOrSeq);
    var plain = await cryptoObj.subtle.decrypt({ name: 'AES-CBC', iv: iv }, key, data);
    return new Uint8Array(plain);
  }

  /**
   * Fetch one segment (decrypting when the playlist asked for it).
   * `opts.concurrency` is advisory; this fetches a SINGLE segment.
   */
  async function fetchSegment(seg) {
    var res = await grab(seg.url);
    if (!res.ok) throw new Error('segment HTTP ' + res.status + ' for ' + seg.url.slice(0, 120));
    var buf = await res.arrayBuffer();
    if (seg.key) buf = await decryptAes128(buf, seg.key.url, seg.key.iv || seg.key.seq);
    return new Uint8Array(buf);
  }

  /**
   * Full pipeline: master URL -> best variant -> media playlist -> all parts.
   * onProgress(done, total) is called per segment.
   * Returns { parts: [Uint8Array], type: 'video/mp4'|'video/mp2t', count }.
   */
  async function assemble(masterUrl, onProgress, opts) {
    var head = await grab(masterUrl);
    if (!head.ok) throw new Error('playlist HTTP ' + head.status);
    var headText = await head.text();

    var mediaUrl = masterUrl;
    var mediaText = headText;
    var chosen = null;
    if (/#EXT-X-STREAM-INF/.test(headText)) {
      var variants = listVariants(headText, masterUrl);
      // Requested height first (closest rung: highest <= target, else the
      // smallest above), else the highest-BANDWIDTH variant = best quality.
      if (opts && opts.targetHeight > 0) chosen = variantForHeight(headText, masterUrl, opts.targetHeight);
      if (!chosen && variants.length) {
        chosen = variants[0];
        for (var vi = 1; vi < variants.length; vi++) if (variants[vi].bw > chosen.bw) chosen = variants[vi];
      }
      mediaUrl = chosen ? chosen.url : bestVariant(headText, masterUrl);
      if (!mediaUrl) throw new Error('master playlist had no usable variant');
      var mres = await grab(mediaUrl);
      if (!mres.ok) throw new Error('variant playlist HTTP ' + mres.status);
      mediaText = await mres.text();
    }

    var plan = parseMedia(mediaText, mediaUrl);
    if (!plan.segments.length) throw new Error('media playlist had no segments');

    // Every host this download will touch, handed to the caller BEFORE the
    // first byte is requested - segment CDNs (node-*.v01d.lol and friends)
    // answer 403 unless the request carries the provider Referer/session, and
    // the caller can only inject that with a declarativeNetRequest rule.
    if (opts && typeof opts.onHosts === 'function') {
      var hosts = [];
      [masterUrl, mediaUrl, plan.init].forEach(function (u) {
        try { if (u) hosts.push(new URL(u, masterUrl).host); } catch (_) { /* relative */ }
      });
      plan.segments.forEach(function (s) {
        try { hosts.push(new URL(s.url, mediaUrl).host); } catch (_) { /* relative */ }
      });
      try { await opts.onHosts(hosts); } catch (_) { /* never block the download */ }
    }

    var parts = [];
    var isFmp4 = !!plan.init;
    if (plan.init) {
      var initRes = await grab(plan.init);
      if (!initRes.ok) throw new Error('init segment HTTP ' + initRes.status);
      parts.push(new Uint8Array(await initRes.arrayBuffer()));
    }

    var done = 0;
    var total = plan.segments.length;
    var CONC = 6;
    var idx = 0;
    var failed = 0;
    // Bounded parallel fetch, results assembled IN ORDER: segment order is
    // mandatory for both TS continuity and fMP4 moof/mdat sequencing.
    async function worker() {
      while (idx < total) {
        var my = idx++;
        var seg = plan.segments[my];
        var bytes = await fetchSegment(seg); // throws -> bubble via Promise.all
        results[my] = bytes;
        done++;
        if (onProgress) { try { onProgress(done, total); } catch (_) {} }
      }
    }
    var results = new Array(total);
    var workers = [];
    for (var w = 0; w < CONC; w++) workers.push(worker());
    await Promise.all(workers);

    for (var r = 0; r < total; r++) parts.push(results[r]);

    return {
      parts: parts,
      type: isFmp4 ? 'video/mp4' : 'video/mp2t',
      count: total,
      // What was actually assembled (height only when the ladder declared it)
      // so the queue can show "Queen.mp4 · 720p".
      variant: chosen && chosen.height ? { height: chosen.height, bw: chosen.bw } : null
    };
  }

  g.ALBStitch = {
    bestVariant: bestVariant,
    listVariants: listVariants,
    variantForHeight: variantForHeight,
    parseMedia: parseMedia,
    assemble: assemble
  };
})(typeof self !== 'undefined' ? self : globalThis);
