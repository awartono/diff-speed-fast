const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const CHECKPOINT_STEP = 64;

// Minimal WebAssembly binary emitter for the hot Myers diagonal step kernel.
// Signature: myersStep(kStart: i32, kEnd: i32, aLen: i32, bLen: i32,
//                      aPtr: i32, bPtr: i32, vPrevPtr: i32, vCurrPtr: i32, baseIdx: i32) -> i32
// Returns k that reached (aLen, bLen), or 0x7fffffff if not reached yet.
// Layout: vPrev[i] holds 0-based x for diagonal k = 2*i - (d - 1), or -1 if dead.
// For current step d, diagonal k has index idx = (k + d) >> 1:
//   deletion comes from vPrev[idx - 1] (if idx - 1 >= 0 && idx - 1 < d)
//   insertion comes from vPrev[idx]     (if idx < d)
// To avoid branch checks on idx bounds inside Wasm, JS pads vPrev[-1] = -1 and vPrev[d] = -1
// (shifting vPrevPtr by +4 bytes so vPrevPtr[-1] is valid linear memory at offset >= 0).
function buildMyersWasm() {
  const lebU = (v) => {
    const out = [];
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return out;
  };
  const lebS = (v) => {
    const out = [];
    let more = true;
    while (more) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      out.push(b);
    }
    return out;
  };
  const sec = (id, body) => [id, ...lebU(body.length), ...body];
  const str = (s) => [s.length, ...[...s].map((c) => c.charCodeAt(0))];

  // Params (0..8):
  // 0: kStart, 1: kEnd, 2: aLen, 3: bLen, 4: aPtr, 5: bPtr, 6: vPrevPtr, 7: vCurrPtr, 8: idxStart
  // Locals (9..15):
  // 9: k, 10: idx, 11: r, 12: a, 13: byDel, 14: byIns, 15: nx, 16: ny
  const I32 = 0x7f;
  const typeSec = sec(1, [
    1, // 1 type
    0x60, 9, I32, I32, I32, I32, I32, I32, I32, I32, I32, 1, I32,
  ]);
  // Import memory: env.mem (min 1 page)
  const importSec = sec(2, [
    1,
    ...str('env'), ...str('mem'), 0x02, 0x00, 1,
  ]);
  const funcSec = sec(3, [1, 0]);
  const exportSec = sec(7, [1, ...str('step'), 0x00, 0]);

  const body = [
    1, 8, I32, // 8 local i32s: locals 9..16
    // k = kStart; idx = idxStart
    0x20, 0, 0x21, 9,
    0x20, 8, 0x21, 10,

    // block $done (void)
    0x02, 0x40,
      // loop $loop (void)
      0x03, 0x40,
        // if (k > kEnd) break $done
        0x20, 9, 0x20, 1, 0x4a, // i32.gt_s
        0x0d, 1, // br_if $done

        // r = vPrev[idx - 1] -> load(vPrevPtr + (idx - 1) * 4)
        0x20, 6, 0x20, 10, 0x41, 1, 0x6b, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 11,
        // a = vPrev[idx] -> load(vPrevPtr + idx * 4)
        0x20, 6, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 12,

        // byDel = (r >= 0 && r < aLen) ? (r + 1) : -1
        // Note: (r >>> 0) < (aLen >>> 0) checks r >= 0 && r < aLen in ONE unsigned compare!
        0x20, 11, 0x20, 2, 0x49, // i32.lt_u(r, aLen)
        0x04, I32,
          0x20, 11, 0x41, 1, 0x6a, // r + 1
        0x05,
          0x41, ...lebS(-1),
        0x0b,
        0x21, 13,

        // byIns = (a >= 0 && a - k <= bLen) ? a : -1
        // Note: a >= 0 && (a - k) <= bLen
        0x20, 12, 0x41, 0, 0x4e, // a >= 0
        0x20, 12, 0x20, 9, 0x6b, 0x20, 3, 0x4c, // (a - k) <= bLen
        0x71, // i32.and
        0x04, I32,
          0x20, 12,
        0x05,
          0x41, ...lebS(-1),
        0x0b,
        0x21, 14,

        // nx = byDel >= byIns ? byDel : byIns
        0x20, 13, 0x20, 14, 0x20, 13, 0x20, 14, 0x4e, 0x1b, // select(byDel, byIns, byDel >= byIns)
        0x21, 15,

        // if (nx >= 0) { ny = nx - k; while (aIds[nx] == bIds[ny]) { nx++; ny++; } }
        0x20, 15, 0x41, 0, 0x4e, // nx >= 0
        0x04, 0x40,
          // ny = nx - k
          0x20, 15, 0x20, 9, 0x6b, 0x21, 16,
          // block $endSnake
          0x02, 0x40,
            // loop $snake
            0x03, 0x40,
              // if (aIds[nx] != bIds[ny]) break $endSnake
              0x20, 4, 0x20, 15, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0,
              0x20, 5, 0x20, 16, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0,
              0x47, // i32.ne
              0x0d, 1, // br_if $endSnake
              // nx++; ny++;
              0x20, 15, 0x41, 1, 0x6a, 0x21, 15,
              0x20, 16, 0x41, 1, 0x6a, 0x21, 16,
              0x0c, 0, // br $snake
            0x0b,
          0x0b,

          // vCurr[idx] = nx
          0x20, 7, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x20, 15, 0x36, 2, 0,

          // if (nx == aLen && ny == bLen) return k
          0x20, 15, 0x20, 2, 0x46,
          0x20, 16, 0x20, 3, 0x46,
          0x71,
          0x04, 0x40,
            0x20, 9, 0x0f, // return k
          0x0b,
        0x05,
          // vCurr[idx] = -1
          0x20, 7, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x41, ...lebS(-1), 0x36, 2, 0,
        0x0b,

        // k += 2; idx += 1; continue $loop
        0x20, 9, 0x41, 2, 0x6a, 0x21, 9,
        0x20, 10, 0x41, 1, 0x6a, 0x21, 10,
        0x0c, 0,
      0x0b,
    0x0b,

    // return 0x7fffffff (not found)
    0x41, ...lebS(0x7fffffff),
    0x0b,
  ];

  const codeSec = sec(10, [1, ...lebU(body.length), ...body]);
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec, ...importSec, ...funcSec, ...exportSec, ...codeSec,
  ]);
  return new WebAssembly.Module(bytes);
}

const myersModule = buildMyersWasm();
let wasmMemory = new WebAssembly.Memory({ initial: 32 }); // 2 MiB initial
let wasmStep = new WebAssembly.Instance(myersModule, { env: { mem: wasmMemory } }).exports.step;
let memI32 = new Int32Array(wasmMemory.buffer);

function ensureWasmBytes(bytesNeeded) {
  const curBytes = wasmMemory.buffer.byteLength;
  if (curBytes < bytesNeeded) {
    const pagesNeeded = Math.ceil((bytesNeeded - curBytes) / 65536);
    wasmMemory.grow(pagesNeeded);
    memI32 = new Int32Array(wasmMemory.buffer);
  }
}

/**
 * Tight O(N log N) valid upper bound U >= D via unique-line Longest Increasing Subsequence
 * plus greedy prefix/suffix expansion between consecutive LIS anchors.
 * Any valid non-crossing matching gives a mathematically guaranteed upper bound U >= D.
 */
function tightUpperBound(aIds, aOff, bIds, bOff, aLen, bLen, maxId) {
  const aCnt = new Int32Array(maxId);
  const bCnt = new Int32Array(maxId);
  const bPos = new Int32Array(maxId);

  for (let i = 0; i < aLen; i++) {
    aCnt[aIds[aOff + i]]++;
  }
  for (let j = 0; j < bLen; j++) {
    const id = bIds[bOff + j];
    if (id > 0) {
      bCnt[id]++;
      bPos[id] = j;
    }
  }

  // Count unique matches first to size LIS arrays tightly
  let uniqueCount = 0;
  for (let i = 0; i < aLen; i++) {
    const id = aIds[aOff + i];
    if (aCnt[id] === 1 && bCnt[id] === 1) uniqueCount++;
  }
  if (uniqueCount === 0) return aLen + bLen;

  const tailsVal = new Int32Array(uniqueCount);
  const tailIdx = new Int32Array(uniqueCount);
  const prevIdx = new Int32Array(uniqueCount);
  const matchA = new Int32Array(uniqueCount);
  const matchB = new Int32Array(uniqueCount);

  let mLen = 0;
  let lisLen = 0;
  for (let i = 0; i < aLen; i++) {
    const id = aIds[aOff + i];
    if (aCnt[id] === 1 && bCnt[id] === 1) {
      const j = bPos[id];
      const idx = mLen++;
      matchA[idx] = i;
      matchB[idx] = j;

      // Fast path: most unique matches are already in increasing order
      if (lisLen === 0 || j > tailsVal[lisLen - 1]) {
        tailsVal[lisLen] = j;
        tailIdx[lisLen] = idx;
        prevIdx[idx] = lisLen > 0 ? tailIdx[lisLen - 1] : -1;
        lisLen++;
      } else {
        let lo = 0;
        let hi = lisLen;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (tailsVal[mid] < j) lo = mid + 1;
          else hi = mid;
        }
        tailsVal[lo] = j;
        tailIdx[lo] = idx;
        prevIdx[idx] = lo > 0 ? tailIdx[lo - 1] : -1;
      }
    }
  }

  const ancA = new Int32Array(lisLen + 2);
  const ancB = new Int32Array(lisLen + 2);
  let cur = tailIdx[lisLen - 1];
  for (let p = lisLen; p >= 1; p--) {
    ancA[p] = matchA[cur];
    ancB[p] = matchB[cur];
    cur = prevIdx[cur];
  }
  ancA[0] = -1;
  ancB[0] = -1;
  ancA[lisLen + 1] = aLen;
  ancB[lisLen + 1] = bLen;

  let matched = lisLen;
  for (let p = 0; p <= lisLen; p++) {
    let aL = ancA[p] + 1;
    let aR = ancA[p + 1];
    let bL = ancB[p] + 1;
    let bR = ancB[p + 1];
    while (aL < aR && bL < bR && aIds[aOff + aL] === bIds[bOff + bL]) {
      aL++;
      bL++;
      matched++;
    }
    while (aL < aR && bL < bR && aIds[aOff + aR - 1] === bIds[bOff + bR - 1]) {
      aR--;
      bR--;
      matched++;
    }
  }

  return (aLen - matched) + (bLen - matched);
}

function splitLines(text) {
  if (text.length === 0) return { parts: [], noNewlineLast: false };
  const parts = text.split('\n');
  const last = parts.length - 1;
  if (parts[last] === '') {
    parts.pop();
    return { parts, noNewlineLast: false };
  }
  return { parts, noNewlineLast: true };
}

function linesEqual(aParts, aNoNl, i, bParts, bNoNl, j) {
  const aMissing = aNoNl && i === aParts.length - 1;
  const bMissing = bNoNl && j === bParts.length - 1;
  return aMissing === bMissing && aParts[i] === bParts[j];
}

/**
 * Exact makefun-diff 1.0.0 Myers search using:
 * 1. Exact diamond pruning via fast valid upper bound U >= D
 * 2. Wasm-accelerated inner diagonal loop (zero trace writes in forward pass)
 * 3. Sparse checkpoints every 64 steps + tiny local diamond replay for exact backtracking
 */
function myersChangesWasm(aOff, bOff, aLen, bLen, prefix, maxId) {
  const maxEdit = aLen + bLen;
  if (maxEdit === 0) {
    return { changeO: [], changeP: [], changeDels: [], changeIns: [], deleted: 0, inserted: 0 };
  }

  let x0 = 0;
  let y0 = 0;
  while (memI32[aOff + x0] === memI32[bOff + y0]) {
    x0++;
    y0++;
  }
  if (x0 === aLen && y0 === bLen) {
    return { changeO: [], changeP: [], changeDels: [], changeIns: [], deleted: 0, inserted: 0 };
  }

  // Tight valid upper bound U >= D (exact diamond pruning: |k - targetK| <= U - d)
  const targetK = aLen - bLen;
  let U = tightUpperBound(memI32, aOff, memI32, bOff, aLen, bLen, maxId);
  if (U > maxEdit) U = maxEdit;

  const vStride = U + 4; // +2 padding on left/right so vPrev[idx-1] and vPrev[idx] are always in-bounds
  const vPrevBase = bOff + bLen + 4;
  const vCurrBase = vPrevBase + vStride;
  ensureWasmBytes((vCurrBase + vStride + 16) * 4);

  const aPtr = aOff * 4;
  const bPtr = bOff * 4;
  let prevBase = vPrevBase;
  let currBase = vCurrBase;

  // Store checkpoints: each checkpoint stores { d, kStart, slice: Int32Array }
  // At d = 0: k = 0, x = x0
  memI32[prevBase] = -1; // left pad
  memI32[prevBase + 1] = x0; // idx 0 => k = 0
  memI32[prevBase + 2] = -1; // right pad

  const checkpoints = [{ d: 0, kStart: 0, data: Int32Array.of(x0) }];

  let prevKStart = 0;
  let prevKEnd = 0;
  let finalD = 0;
  let finalK = 0;

  for (let d = 1; d <= U; d++) {
    const rem = U - d;
    let kStart = targetK - rem;
    if (kStart < -d) kStart = -d;
    // Match parity of d: (kStart + d) must be even
    if (((kStart + d) & 1) !== 0) kStart++;

    let kEnd = targetK + rem;
    if (kEnd > d) kEnd = d;
    if (((kEnd + d) & 1) !== 0) kEnd--;

    // Pad prevBase just outside [prevKStart, prevKEnd] so Wasm reads -1 for out-of-band neighbors
    const prevIdxStart = (prevKStart + d - 1) >> 1;
    const prevIdxEnd = (prevKEnd + d - 1) >> 1;
    memI32[prevBase + prevIdxStart] = -1; // element before prevIdxStart (since data starts at prevBase + 1)
    memI32[prevBase + prevIdxEnd + 2] = -1; // element after prevIdxEnd

    const idxStart = (kStart + d) >> 1;
    const hitK = wasmStep(
      kStart,
      kEnd,
      aLen,
      bLen,
      aPtr,
      bPtr,
      (prevBase + 1) * 4,
      (currBase + 1) * 4,
      idxStart,
    );

    if (hitK !== 0x7fffffff) {
      finalD = d;
      finalK = hitK;
      break;
    }

    if (d % CHECKPOINT_STEP === 0) {
      const idxEnd = (kEnd + d) >> 1;
      const len = idxEnd - idxStart + 1;
      const snap = new Int32Array(len);
      snap.set(memI32.subarray(currBase + 1 + idxStart, currBase + 1 + idxStart + len));
      checkpoints.push({ d, kStart, data: snap });
    }

    const tmp = prevBase;
    prevBase = currBase;
    currBase = tmp;
    prevKStart = kStart;
    prevKEnd = kEnd;
  }

  // Exact backtracking using sparse checkpoints (replaying only tiny local <=64x64 strips)
  const maxOps = 2 * finalD + 2;
  const opKind = new Int32Array(maxOps);
  const opCount = new Int32Array(maxOps);
  let opLen = 0;

  // Local replay buffer for a block of height <= CHECKPOINT_STEP
  // At step s (0..H) within block, diagonals needed are within [kEndBlock - (H - s), kEndBlock + (H - s)]
  const localTrace = new Array(CHECKPOINT_STEP + 1);
  const localKStart = new Int32Array(CHECKPOINT_STEP + 1);

  let curD = finalD;
  let curK = finalK;
  let curX = aLen;

  for (let cpIdx = checkpoints.length - 1; cpIdx >= 0; cpIdx--) {
    const cp = checkpoints[cpIdx];
    if (cp.d >= curD) continue;
    const d0 = cp.d;
    const height = curD - d0;

    // Seed row 0 of local replay from checkpoint snapshot (only the diagonals that can reach curK!)
    const lo0 = curK - height;
    const hi0 = curK + height;
    const cpStart = cp.kStart;
    const cpData = cp.data;
    const cpEnd = cpStart + (cpData.length - 1) * 2;

    let r0Start = lo0;
    if (((r0Start + d0) & 1) !== 0) r0Start++;
    let r0End = hi0;
    if (((r0End + d0) & 1) !== 0) r0End--;
    const r0Len = ((r0End - r0Start) >> 1) + 1;
    const row0 = new Int32Array(r0Len);
    for (let i = 0; i < r0Len; i++) {
      const k = r0Start + (i << 1);
      if (k >= cpStart && k <= cpEnd) {
        row0[i] = cpData[(k - cpStart) >> 1];
      } else {
        row0[i] = -1;
      }
    }
    localTrace[0] = row0;
    localKStart[0] = r0Start;

    // Replay forward from d0 + 1 to curD - 1 (we don't even need row curD because we know curK and curX)
    for (let s = 1; s < height; s++) {
      const ds = d0 + s;
      const prevRow = localTrace[s - 1];
      const pStart = localKStart[s - 1];
      const pEnd = pStart + (prevRow.length - 1) * 2;

      const remS = height - s;
      let sStart = curK - remS;
      if (((sStart + ds) & 1) !== 0) sStart++;
      let sEnd = curK + remS;
      if (((sEnd + ds) & 1) !== 0) sEnd--;
      const sLen = ((sEnd - sStart) >> 1) + 1;
      const row = new Int32Array(sLen);

      for (let i = 0; i < sLen; i++) {
        const k = sStart + (i << 1);
        const delDiag = k - 1;
        const insDiag = k + 1;
        const r = delDiag >= pStart && delDiag <= pEnd ? prevRow[(delDiag - pStart) >> 1] : -1;
        const a = insDiag >= pStart && insDiag <= pEnd ? prevRow[(insDiag - pStart) >> 1] : -1;

        const byDel = r >= 0 && r < aLen ? r + 1 : -1;
        const byIns = a >= 0 && a - k <= bLen ? a : -1;
        let nx = byDel >= byIns ? byDel : byIns;
        if (nx >= 0) {
          let ny = nx - k;
          while (memI32[aOff + nx] === memI32[bOff + ny]) {
            nx++;
            ny++;
          }
        }
        row[i] = nx;
      }
      localTrace[s] = row;
      localKStart[s] = sStart;
    }

    // Backtrack from s = height down to 1
    for (let s = height; s >= 1; s--) {
      const prevRow = localTrace[s - 1];
      const pStart = localKStart[s - 1];
      const pEnd = pStart + (prevRow.length - 1) * 2;

      const delDiag = curK - 1;
      const insDiag = curK + 1;
      const prevDel = delDiag >= pStart && delDiag <= pEnd ? prevRow[(delDiag - pStart) >> 1] : -1;
      const prevIns = insDiag >= pStart && insDiag <= pEnd ? prevRow[(insDiag - pStart) >> 1] : -1;

      const byDel = prevDel >= 0 && prevDel < aLen ? prevDel + 1 : -1;
      const byIns = prevIns >= 0 && prevIns - curK <= bLen ? prevIns : -1;
      const isDel = byDel >= byIns;
      const startX = isDel ? byDel : byIns;
      const snake = curX - startX;

      if (snake > 0) {
        opKind[opLen] = 0;
        opCount[opLen] = snake;
        opLen++;
      }
      opKind[opLen] = isDel ? 1 : 2;
      opCount[opLen] = 1;
      opLen++;

      if (isDel) {
        curX = prevDel;
        curK = delDiag;
      } else {
        curX = prevIns;
        curK = insDiag;
      }
    }
    curD = d0;
  }

  if (curX > 0) {
    opKind[opLen] = 0;
    opCount[opLen] = curX;
    opLen++;
  }

  const changeO = [];
  const changeP = [];
  const changeDels = [];
  const changeIns = [];
  let o = prefix;
  let p = prefix;
  let deleted = 0;
  let inserted = 0;
  let lastIdx = -1;

  for (let i = opLen - 1; i >= 0; i--) {
    const kind = opKind[i];
    const count = opCount[i];
    if (kind === 0) {
      o += count;
      p += count;
      continue;
    }
    if (lastIdx === -1 || changeO[lastIdx] + changeDels[lastIdx] !== o || changeP[lastIdx] + changeIns[lastIdx] !== p) {
      changeO.push(o);
      changeP.push(p);
      changeDels.push(0);
      changeIns.push(0);
      lastIdx++;
    }
    if (kind === 1) {
      changeDels[lastIdx] += count;
      o += count;
      deleted += count;
    } else {
      changeIns[lastIdx] += count;
      p += count;
      inserted += count;
    }
  }

  return { changeO, changeP, changeDels, changeIns, deleted, inserted };
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }

  const aSplit = splitLines(input.old);
  const bSplit = splitLines(input.new);
  const aParts = aSplit.parts;
  const bParts = bSplit.parts;
  const aNoNl = aSplit.noNewlineLast;
  const bNoNl = bSplit.noNewlineLast;
  const n = aParts.length;
  const m = bParts.length;

  let prefix = 0;
  while (prefix < n && prefix < m && linesEqual(aParts, aNoNl, prefix, bParts, bNoNl, prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(n - prefix, m - prefix);
  while (suffix < maxSuffix && linesEqual(aParts, aNoNl, n - 1 - suffix, bParts, bNoNl, m - 1 - suffix)) {
    suffix++;
  }

  const aMidLen = n - prefix - suffix;
  const bMidLen = m - prefix - suffix;

  if (aMidLen === 0 && bMidLen === 0) {
    return `${FORMAT} old=${n} new=${m} hunks=0 deleted=0 inserted=0\n`;
  }

  // Reserve space in Wasm linear memory for aIds (+ sentinel) and bIds (+ sentinel)
  const aOff = 4;
  const bOff = aOff + aMidLen + 4;
  ensureWasmBytes((bOff + bMidLen + 16) * 4);

  const lineToId = new Map();
  let nextId = 1;
  let aNoNlId = -1;
  const aLastIdx = n - 1;
  const bLastIdx = m - 1;

  for (let i = 0; i < aMidLen; i++) {
    const idx = prefix + i;
    const s = aParts[idx];
    if (aNoNl && idx === aLastIdx) {
      aNoNlId = nextId++;
      memI32[aOff + i] = aNoNlId;
    } else {
      let id = lineToId.get(s);
      if (id === undefined) {
        id = nextId++;
        lineToId.set(s, id);
      }
      memI32[aOff + i] = id;
    }
  }
  memI32[aOff + aMidLen] = -1; // Sentinel != b sentinel

  for (let j = 0; j < bMidLen; j++) {
    const idx = prefix + j;
    const s = bParts[idx];
    if (bNoNl && idx === bLastIdx) {
      memI32[bOff + j] = aNoNl && aNoNlId !== -1 && aParts[aLastIdx] === s ? aNoNlId : 0;
    } else {
      const id = lineToId.get(s);
      // Unseen line in b can never match any line in a (all aIds >= 1); assign 0 without map.set!
      memI32[bOff + j] = id === undefined ? 0 : id;
    }
  }
  memI32[bOff + bMidLen] = -2; // Sentinel != a sentinel

  const { changeO, changeP, changeDels, changeIns, deleted, inserted } = myersChangesWasm(
    aOff,
    bOff,
    aMidLen,
    bMidLen,
    prefix,
    nextId,
  );

  const numChanges = changeO.length;
  const hunkFirst = [];
  const hunkLast = [];
  for (let i = 0; i < numChanges; i++) {
    if (
      hunkLast.length > 0 &&
      changeO[i] - (changeO[hunkLast[hunkLast.length - 1]] + changeDels[hunkLast[hunkLast.length - 1]]) <= 2 * CONTEXT
    ) {
      hunkLast[hunkLast.length - 1] = i;
    } else {
      hunkFirst.push(i);
      hunkLast.push(i);
    }
  }

  const numHunks = hunkFirst.length;
  const out = [`${FORMAT} old=${n} new=${m} hunks=${numHunks} deleted=${deleted} inserted=${inserted}\n`];

  for (let h = 0; h < numHunks; h++) {
    const first = hunkFirst[h];
    const last = hunkLast[h];
    const oldStart = Math.max(0, changeO[first] - CONTEXT);
    const newStart = changeP[first] - (changeO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (changeO[last] + changeDels[last]));
    const oldEnd = changeO[last] + changeDels[last] + after;
    const newEnd = changeP[last] + changeIns[last] + after;

    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);

    let at = oldStart;
    for (let c = first; c <= last; c++) {
      const co = changeO[c];
      const cp = changeP[c];
      const cd = changeDels[c];
      const ci = changeIns[c];
      for (; at < co; at++) {
        out.push(aNoNl && at === aLastIdx ? `=${aParts[at]}\n%\n` : `=${aParts[at]}\n`);
      }
      for (let i = 0; i < cd; i++) {
        const idx = co + i;
        out.push(aNoNl && idx === aLastIdx ? `-${aParts[idx]}\n%\n` : `-${aParts[idx]}\n`);
      }
      for (let i = 0; i < ci; i++) {
        const idx = cp + i;
        out.push(bNoNl && idx === bLastIdx ? `+${bParts[idx]}\n%\n` : `+${bParts[idx]}\n`);
      }
      at = co + cd;
    }
    for (; at < oldEnd; at++) {
      out.push(aNoNl && at === aLastIdx ? `=${aParts[at]}\n%\n` : `=${aParts[at]}\n`);
    }
  }

  return out.join('');
}
