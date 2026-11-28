// PNG Squeeze — a lossless PNG compressor for make.fun png-squeeze-01-run-20261127.
//
// One program, one run, eight 1280x720 RGBA screenshots. For each it picks the
// smallest lossless form (palette / grey / grey+alpha / RGB / RGBA, with a tRNS
// key when a single transparent colour can stand in for an alpha channel),
// chooses each row's filter (fixed, minimum-sum, fewest-pairs, or brute force
// by real zlib size), and writes the winner with a two-pass cost-aware lazy
// DEFLATE of my own (hash-chain matching, bit-cost decisions from a first
// pass's Huffman code lengths, optimal length-limited Huffman per block).
// Deterministic: the work is budgeted by data size, never by the wall clock.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

// ---------------------------------------------------------------- PNG decode
// Reads a stored (or any) PNG of bit depth 8, not interlaced, colour type
// 0/2/3/4/6, and returns its pixels as RGBA. Only the chunks the contest
// allows are expected, but the decoder tolerates any chunk order.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const total = idat.reduce((a, c) => a + c.length, 0);
  const z = new Uint8Array(total);
  let at = 0;
  for (const c of idat) { z.set(c, at); at += c.length; }
  const raw = inflateSync(z);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const row = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilter(f, src, prev, channels, row);
    for (let x = 0; x < width; x++) {
      const s = x * channels, d = (y * width + x) * 4;
      if (colourType === 0) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[s]; rgba[d + 3] = 255;
      } else if (colourType === 2) {
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = 255;
      } else if (colourType === 3) {
        const idx = row[s] * 3;
        rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2];
        rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      } else if (colourType === 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[s]; rgba[d + 3] = row[s + 1];
      } else {
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = row[s + 3];
      }
    }
    prev = row.slice();
  }
  // A tRNS key on grey/RGB (no alpha channel) makes its colour transparent.
  if ((colourType === 0 || colourType === 2) && trns) {
    const key = colourType === 0 ? trns[1] : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0; i < rgba.length; i += 4) {
      const v = colourType === 0 ? rgba[i] : (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      if (v === key) rgba[i + 3] = 0;
    }
  }
  return { rgba, width, height };
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function unfilter(f, src, prev, bpp, out) {
  const n = src.length;
  if (f === 0) { out.set(src); return; }
  if (f === 1) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + prev[i]) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (src[i] + ((a + prev[i]) >> 1)) & 0xff;
    }
  } else if (f === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      out[i] = (src[i] + paeth(a, b, c)) & 0xff;
    }
  } else throw new Error('unknown filter ' + f);
}

// ---------------------------------------------------------------- image analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      out[i] = (cur[i] - ((a + (prev ? prev[i] : 0)) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        let n = 0;
        const row = trial[t].subarray(1);
        stamp++;
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE (own implementation)
// Length / distance tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const MAX_MATCH = 258, MIN_MATCH = 3, WINDOW = 32768;
function lenCode(len) {
  if (len < 11) return [257 + (len - 3), 0, 0];
  for (let s = 8; s < 28; s++) if (len >= LEN_BASE[s] && len < LEN_BASE[s + 1]) return [257 + s, LEN_EXT[s], len - LEN_BASE[s]];
  return [285, 0, 0];
}
function distCode(d) {
  if (d < 5) return [d - 1, 0, 0];
  for (let s = 4; s < 30; s++) { const next = s === 29 ? 32769 : DIST_BASE[s + 1]; if (d >= DIST_BASE[s] && d < next) return [s, DIST_EXT[s], d - DIST_BASE[s]]; }
  return [29, 13, d - 24577];
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, n) {
    this.acc |= (value & (n === 32 ? 0xffffffff : (1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeRev(code, n) { for (let i = n - 1; i >= 0; i--) this.write((code >>> i) & 1, 1); }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  result() { this.align(); return new Uint8Array(this.bytes); }
}
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const active = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) active.push(i);
  if (active.length === 0) return new Uint8Array(n);
  if (active.length === 1) { const l = new Uint8Array(n); l[active[0]] = 1; return l; }
  const nodes = active.map((s) => ({ sym: s, f: freq[s], left: null, right: null }));
  nodes.sort((a, b) => a.f - b.f);
  const pq = nodes.slice();
  while (pq.length > 1) {
    const a = pq.shift(), b = pq.shift();
    const nd = { sym: -1, f: a.f + b.f, left: a, right: b };
    let i = 0; while (i < pq.length && pq[i].f < nd.f) i++;
    pq.splice(i, 0, nd);
  }
  const lens = new Uint8Array(n);
  const walk = (nd, d) => { if (nd.sym >= 0) { lens[nd.sym] = d; return; } walk(nd.left, d + 1); walk(nd.right, d + 1); };
  walk(pq[0], 0);
  const bl = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lens[i] > 0) { if (lens[i] > maxLen) lens[i] = maxLen; bl[lens[i]]++; }
  // Kraft sum in units of 2^-maxLen; a complete code has exactly 2^maxLen units.
  // Each fix step reduces the unit count by exactly 1, so run exactly the
  // excess number of steps. (The old overflow counter, the sum of excess
  // depths, is wrong when a depth exceeds maxLen by more than 1: it can be
  // odd and over-corrects, leaving an incomplete code that zlib rejects
  // as "invalid code lengths set".)
  let units = 0;
  for (let l = 1; l <= maxLen; l++) units += bl[l] * (1 << (maxLen - l));
  let fix = units - (1 << maxLen);
  while (fix > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && bl[bits] === 0) bits--;
    if (bits === 0 || bl[maxLen] === 0) break;
    bl[bits]--; bl[bits + 1] += 2; bl[maxLen]--; fix--;
  }
  const order = active.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const out = new Uint8Array(n);
  let idx = 0;
  for (let l = maxLen; l >= 1; l--) for (let k = 0; k < bl[l]; k++) out[order[idx++]] = l;
  return out;
}
function canonicalCodes(lens) {
  const maxLen = Math.max(...lens);
  const bl = new Int32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) bl[lens[i]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) codes[i] = next[lens[i]]++;
  return codes;
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// Lazy LZ77 tokeniser. With a cost model, a match is taken only when its bit
// cost beats the literals it covers, and the one-step lookahead compares bit
// costs; without one, length decides.
function tokenize(data, chainLimit, niceLen, cost) {
  const n = data.length;
  const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) * 2654435761 >>> 17) & (HASH_SIZE - 1);
  const kind = [], val = [], dist = [];
  const insert = (p) => { if (p + 3 > n) return; const h = hashAt(p); prev[p] = head[h]; head[h] = p; };
  const matchCost = (len, d) => cost.lenCost[len] + cost.distCost[d];
  const litRangeCost = (a, b) => cost.litPrefix[b] - cost.litPrefix[a];
  const longestMatch = (pos, maxLen) => {
    if (pos + MIN_MATCH > n) return [0, 0];
    const h = hashAt(pos);
    let bestLen = 0, bestDist = 0;
    let cand = head[h];
    let chain = 0;
    const limit = Math.min(n - pos, maxLen);
    while (cand >= 0 && pos - cand <= WINDOW && chain < chainLimit) {
      chain++;
      if (bestLen > 0) {
        if (data[cand + bestLen] !== data[pos + bestLen] || data[cand + bestLen - 1] !== data[pos + bestLen - 1]) { cand = prev[cand]; continue; }
      }
      let l = 0;
      while (l < limit && data[cand + l] === data[pos + l]) l++;
      if (l > bestLen) { bestLen = l; bestDist = pos - cand; if (l >= niceLen) break; if (l >= limit) break; }
      cand = prev[cand];
    }
    return bestLen >= MIN_MATCH ? [bestLen, bestDist] : [0, 0];
  };
  let i = 0;
  while (i < n) {
    if (i + MIN_MATCH > n) { kind.push(0); val.push(data[i]); dist.push(0); i++; continue; }
    const [len, d] = longestMatch(i, MAX_MATCH);
    if (len < MIN_MATCH) { kind.push(0); val.push(data[i]); dist.push(0); insert(i); i++; continue; }
    if (cost && matchCost(len, d) >= litRangeCost(i, i + len)) {
      kind.push(0); val.push(data[i]); dist.push(0); insert(i); i++; continue;
    }
    if (i + 1 + MIN_MATCH <= n) {
      const [len2, d2] = longestMatch(i + 1, MAX_MATCH);
      if (len2 >= MIN_MATCH) {
        if (!cost) {
          if (len2 > len) { kind.push(0); val.push(data[i]); dist.push(0); insert(i); i++; continue; }
        } else if (len2 > len && cost.litCost[data[i]] + matchCost(len2, d2) < matchCost(len, d) + litRangeCost(i + len, i + 1 + len2)) {
          kind.push(0); val.push(data[i]); dist.push(0); insert(i); i++; continue;
        }
      }
    }
    kind.push(1); val.push(len); dist.push(d);
    const end = i + len;
    for (let p = i + 1; p < end; p++) insert(p);
    insert(i);
    i = end;
  }
  return { kind: Uint8Array.from(kind), val: Uint16Array.from(val), dist: Uint16Array.from(dist) };
}
function freqsOf(toks) {
  const lf = new Int32Array(286), df = new Int32Array(30);
  for (let t = 0; t < toks.kind.length; t++) {
    if (toks.kind[t] === 0) lf[toks.val[t]]++;
    else { lf[lenCode(toks.val[t])[0]]++; df[distCode(toks.dist[t])[0]]++; }
  }
  lf[256] = 1;
  return { lf, df };
}
function buildCost(data, litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] || 12;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) { const [s, e] = lenCode(L); lenCost[L] = (litLen[s] || 12) + e; }
  const distCost = new Float64Array(32769);
  for (let D = 1; D <= 32768; D++) { const [s, e] = distCode(D); distCost[D] = (distLen[s] || 12) + e; }
  const litPrefix = new Float64Array(data.length + 1);
  for (let i = 0; i < data.length; i++) litPrefix[i + 1] = litPrefix[i] + litCost[data[i]];
  return { litCost, lenCost, distCost, litPrefix };
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function encodeTokens(toks, blockInput) {
  const w = new BitWriter();
  let start = 0, covered = 0;
  const bounds = [];
  for (let t = 0; t < toks.kind.length; t++) {
    covered += toks.kind[t] === 0 ? 1 : toks.val[t];
    if (covered >= blockInput && t < toks.kind.length - 1) { bounds.push(t + 1); covered = 0; }
  }
  bounds.push(toks.kind.length);
  let prev = 0;
  for (let b = 0; b < bounds.length; b++) { encodeBlock(w, toks, prev, bounds[b], b === bounds.length - 1); prev = bounds[b]; }
  return w.result();
}
function encodeBlock(w, toks, start, end, isLast) {
  const lf = new Int32Array(286), df = new Int32Array(30);
  for (let t = start; t < end; t++) {
    if (toks.kind[t] === 0) lf[toks.val[t]]++;
    else { lf[lenCode(toks.val[t])[0]]++; df[distCode(toks.dist[t])[0]]++; }
  }
  lf[256] = 1;
  let hlit = 286; while (hlit > 257 && lf[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && df[hdist - 1] === 0) hdist--;
  const litLen = huffmanLengths(lf, 15);
  const distLen = huffmanLengths(df, 15);
  const litCode = canonicalCodes(litLen);
  const distCodeArr = canonicalCodes(distLen);
  if (fixedCost(toks, start, end) <= dynamicCost(litLen, distLen, toks, start, end)) {
    w.write(isLast ? 1 : 0, 1); w.write(1, 2);
    writeTokens(w, toks, start, end, FIXED_LIT_LEN, FIXED_LIT_CODE, FIXED_DIST_LEN, FIXED_DIST_CODE);
    return;
  }
  w.write(isLast ? 1 : 0, 1); w.write(2, 2);
  w.write(hlit - 257, 5); w.write(hdist - 1, 5);
  const seq = [];
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const clf = new Int32Array(19);
  let p = 0;
  while (p < all.length) {
    const v = all[p];
    if (v === 0) {
      let run = 0; while (p + run < all.length && all[p + run] === 0 && run < 138) run++;
      while (run >= 11) { const take = Math.min(run, 138); seq.push([18, take - 11]); clf[18]++; run -= take; p += take; }
      if (run >= 3) { seq.push([17, run - 3]); clf[17]++; p += run; }
      else { for (let k = 0; k < run; k++) { seq.push([0, 0]); clf[0]++; } p += run; }
    } else {
      seq.push([v, 0]); clf[v]++; p++;
      let run = 0; while (p + run < all.length && all[p + run] === v && run < 6) run++;
      while (run >= 3) { const take = Math.min(run, 6); seq.push([16, take - 3]); clf[16]++; run -= take; p += take; }
    }
  }
  const clLen = huffmanLengths(clf, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19; while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  for (const [sym, extra] of seq) {
    w.writeRev(clCode[sym], clLen[sym]);
    if (sym === 16) w.write(extra, 2);
    else if (sym === 17) w.write(extra, 3);
    else if (sym === 18) w.write(extra, 7);
  }
  writeTokens(w, toks, start, end, litLen, litCode, distLen, distCodeArr);
}
function writeTokens(w, toks, start, end, litLen, litCode, distLen, distCodeArr) {
  for (let t = start; t < end; t++) {
    if (toks.kind[t] === 0) { const s = toks.val[t]; w.writeRev(litCode[s], litLen[s]); }
    else {
      const [ls, lext, lval] = lenCode(toks.val[t]);
      w.writeRev(litCode[ls], litLen[ls]);
      if (lext) w.write(lval, lext);
      const [ds, dext, dval] = distCode(toks.dist[t]);
      w.writeRev(distCodeArr[ds], distLen[ds]);
      if (dext) w.write(dval, dext);
    }
  }
  w.writeRev(litCode[256], litLen[256]);
}
function dynamicCost(litLen, distLen, toks, start, end) {
  let bits = 3 + 5 + 5 + 4 + 19 * 3 + 200;
  for (let t = start; t < end; t++) {
    if (toks.kind[t] === 0) bits += litLen[toks.val[t]];
    else { const [ls, lext] = lenCode(toks.val[t]); const [ds, dext] = distCode(toks.dist[t]); bits += litLen[ls] + lext + distLen[ds] + dext; }
  }
  bits += litLen[256];
  return bits;
}
function fixedCost(toks, start, end) {
  let bits = 3;
  for (let t = start; t < end; t++) {
    if (toks.kind[t] === 0) bits += FIXED_LIT_LEN[toks.val[t]];
    else { const [ls, lext] = lenCode(toks.val[t]); const [ds, dext] = distCode(toks.dist[t]); bits += FIXED_LIT_LEN[ls] + lext + FIXED_DIST_LEN[ds] + dext; }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}
// Two-pass cost-aware raw DEFLATE: a plain lazy pass gives Huffman costs,
// a second lazy pass spends bits by them. Returns the raw deflate stream.
function deflateRaw(data) {
  const toks1 = tokenize(data, 4096, 258, null);
  const { lf, df } = freqsOf(toks1);
  const cost = buildCost(data, huffmanLengths(lf, 15), huffmanLengths(df, 15));
  const toks2 = tokenize(data, 4096, 258, cost);
  return encodeTokens(toks2, 131072);
}
function zlibWrap(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
  const ad = ((b << 16) | a) >>> 0;
  out[raw.length + 2] = (ad >>> 24) & 255;
  out[raw.length + 3] = (ad >>> 16) & 255;
  out[raw.length + 4] = (ad >>> 8) & 255;
  out[raw.length + 5] = ad & 255;
  return out;
}
function pngOf(width, height, form, idat) {
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Decode an output PNG and confirm every RGBA byte matches the input.
// A mismatch means the compressor is not lossless; fail loudly instead of
// shipping a corrupt entry.
function validateOutput(pngBytes, want, wantW, wantH, id) {
  const got = decodePng(pngBytes);
  if (got.width !== wantW || got.height !== wantH) throw new Error(id + ': bad dimensions ' + got.width + 'x' + got.height);
  if (got.rgba.length !== want.length) throw new Error(id + ': pixel length ' + got.rgba.length + ' != ' + want.length);
  for (let i = 0; i < want.length; i++) if (got.rgba[i] !== want[i]) throw new Error(id + ': pixel byte ' + i + ' differs (' + got.rgba[i] + ' != ' + want[i] + ')');
}
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const raw = deflateRaw(best.data);
  const png = pngOf(image.width, image.height, best.form, zlibWrap(raw, best.data));
  if (png.length > 4 * 1024 * 1024) throw new Error(id + ': output ' + png.length + ' bytes exceeds 4 MiB');
  validateOutput(png, image.rgba, image.width, image.height, id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
