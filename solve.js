const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const CHECKPOINT_STEP = 64;

// Minimal WebAssembly binary emitter for the hot Myers diagonal step kernel
// with exact admissible lower-bound pruning h*(nx, ny) and dynamic active [nextLo, nextHi] tracking.
//
// Signature:
//   step(kStart, kEnd, aLen, bLen, aPtr, bPtr, vPrevPtr, vCurrPtr, idxStart,
//        remAPtr, remBPtr, targetK, maxRem) -> i32
// Where maxRem = U - d.
// Writes nextLo to mem[0] and nextHi to mem[4].
// Returns k if (nx == aLen && ny == bLen), else 0x7fffffff.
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

  const I32 = 0x7f;
  // 13 params (0..12):
  // 0:kStart, 1:kEnd, 2:aLen, 3:bLen, 4:aPtr, 5:bPtr, 6:vPrevPtr, 7:vCurrPtr, 8:idxStart,
  // 9:remAPtr, 10:remBPtr, 11:targetK, 12:maxRem
  const typeSec = sec(1, [
    1,
    0x60, 13, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, 1, I32,
  ]);
  const importSec = sec(2, [
    1,
    ...str('env'), ...str('mem'), 0x02, 0x00, 1,
  ]);
  const funcSec = sec(3, [1, 0]);
  const exportSec = sec(7, [1, ...str('step'), 0x00, 0]);

  // Locals (13..25):
  // 13:k, 14:idx, 15:r, 16:a, 17:byDel, 18:byIns, 19:nx, 20:ny,
  // 21:nextLo, 22:nextHi, 23:rA, 24:rB, 25:dk
  const body = [
    1, 13, I32,
    // k = kStart; idx = idxStart
    0x20, 0, 0x21, 13,
    0x20, 8, 0x21, 14,
    // nextLo = 0x3fffffff; nextHi = -0x3fffffff
    0x41, ...lebS(0x3fffffff), 0x21, 21,
    0x41, ...lebS(-0x3fffffff), 0x21, 22,

    // block $done
    0x02, 0x40,
      // loop $loop
      0x03, 0x40,
        // if (k > kEnd) break $done
        0x20, 13, 0x20, 1, 0x4a,
        0x0d, 1,

        // r = vPrev[idx - 1]
        0x20, 6, 0x20, 14, 0x41, 1, 0x6b, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 15,
        // a = vPrev[idx]
        0x20, 6, 0x20, 14, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 16,

        // byDel = (r >>> 0) < (aLen >>> 0) ? r + 1 : -1
        0x20, 15, 0x20, 2, 0x49,
        0x04, I32,
          0x20, 15, 0x41, 1, 0x6a,
        0x05,
          0x41, ...lebS(-1),
        0x0b,
        0x21, 17,

        // byIns = (a >= 0 && a - k <= bLen) ? a : -1
        0x20, 16, 0x41, 0, 0x4e,
        0x20, 16, 0x20, 13, 0x6b, 0x20, 3, 0x4c,
        0x71,
        0x04, I32,
          0x20, 16,
        0x05,
          0x41, ...lebS(-1),
        0x0b,
        0x21, 18,

        // nx = byDel >= byIns ? byDel : byIns
        0x20, 17, 0x20, 18, 0x20, 17, 0x20, 18, 0x4e, 0x1b,
        0x21, 19,

        // if (nx >= 0)
        0x20, 19, 0x41, 0, 0x4e,
        0x04, 0x40,
          // ny = nx - k
          0x20, 19, 0x20, 13, 0x6b, 0x21, 20,
          // snake loop
          0x02, 0x40,
            0x03, 0x40,
              0x20, 4, 0x20, 19, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0,
              0x20, 5, 0x20, 20, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0,
              0x47,
              0x0d, 1,
              0x20, 19, 0x41, 1, 0x6a, 0x21, 19,
              0x20, 20, 0x41, 1, 0x6a, 0x21, 20,
              0x0c, 0,
            0x0b,
          0x0b,

          // if (nx == aLen && ny == bLen) return k
          0x20, 19, 0x20, 2, 0x46,
          0x20, 20, 0x20, 3, 0x46,
          0x71,
          0x04, 0x40,
            0x20, 13, 0x0f,
          0x0b,

          // Admissible lower bound h*(nx, ny) = max(rA + rB, 2*rA - dk, 2*rB + dk)
          // rA = remA[nx], rB = remB[ny], dk = k - targetK
          0x20, 9, 0x20, 19, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 23,
          0x20, 10, 0x20, 20, 0x41, 2, 0x74, 0x6a, 0x28, 2, 0, 0x21, 24,
          0x20, 13, 0x20, 11, 0x6b, 0x21, 25,

          // Check (rA + rB <= maxRem) && ((rA << 1) + dk <= maxRem) && ((rB << 1) - dk <= maxRem)
          0x20, 23, 0x20, 24, 0x6a, 0x20, 12, 0x4c,
          0x20, 23, 0x41, 1, 0x74, 0x20, 25, 0x6a, 0x20, 12, 0x4c,
          0x71,
          0x20, 24, 0x41, 1, 0x74, 0x20, 25, 0x6b, 0x20, 12, 0x4c,
          0x71,
          0x04, 0x40,
            // Survives pruning: vCurr[idx] = nx
            0x20, 7, 0x20, 14, 0x41, 2, 0x74, 0x6a, 0x20, 19, 0x36, 2, 0,
            // if (k < nextLo) nextLo = k
            0x20, 13, 0x20, 21, 0x48,
            0x04, 0x40, 0x20, 13, 0x21, 21, 0x0b,
            // nextHi = k (since k increases monotonically!)
            0x20, 13, 0x21, 22,
          0x05,
            // Pruned: vCurr[idx] = -1
            0x20, 7, 0x20, 14, 0x41, 2, 0x74, 0x6a, 0x41, ...lebS(-1), 0x36, 2, 0,
          0x0b,
        0x05,
          // Dead: vCurr[idx] = -1
          0x20, 7, 0x20, 14, 0x41, 2, 0x74, 0x6a, 0x41, ...lebS(-1), 0x36, 2, 0,
        0x0b,

        // k += 2; idx += 1
        0x20, 13, 0x41, 2, 0x6a, 0x21, 13,
        0x20, 14, 0x41, 1, 0x6a, 0x21, 14,
        0x0c, 0,
      0x0b,
    0x0b,

    // Store nextLo at mem[0], nextHi at mem[4]
    0x41, 0, 0x20, 21, 0x36, 2, 0,
    0x41, 4, 0x20, 22, 0x36, 2, 0,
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
let wasmMemory = new WebAssembly.Memory({ initial: 48 }); // 3 MiB initial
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

// Tiny local Myers edit distance for small gaps (aGap + bGap <= 96) to make U virtually exact (U == D)
const localV = new Int32Array(256);
function tinyMyersDist(aIds, aStart, aGap, bIds, bStart, bGap) {
  const maxD = aGap + bGap;
  const off = maxD + 1;
  let x = 0;
  let y = 0;
  while (x < aGap && y < bGap && aIds[aStart + x] === bIds[bStart + y]) {
    x++;
    y++;
  }
  if (x === aGap && y === bGap) return 0;
  localV[off] = x;
  for (let d = 1; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let nx;
      if (k === -d || (k !== d && localV[off + k - 1] < localV[off + k + 1])) {
        nx = localV[off + k + 1];
      } else {
        nx = localV[off + k - 1] + 1;
      }
      let ny = nx - k;
      while (nx < aGap && ny < bGap && aIds[aStart + nx] === bIds[bStart + ny]) {
        nx++;
        ny++;
      }
      localV[off + k] = nx;
      if (nx >= aGap && ny >= bGap) return d;
    }
  }
  return maxD;
}

/**
 * Compute:
 * 1. Suffix counts remOnlyA[x] (lines in A[x..] absent from B) and remOnlyB[y] (lines in B[y..] absent from A)
 * 2. Tight valid upper bound U >= D via unique-line LIS + local exact Myers on small gaps.
 */
function prepareBounds(aOff, bOff, aLen, bLen, maxId, remAOff, remBOff) {
  const aCnt = new Int32Array(maxId);
  const bCnt = new Int32Array(maxId);
  const bPos = new Int32Array(maxId);

  for (let i = 0; i < aLen; i++) {
    aCnt[memI32[aOff + i]]++;
  }
  for (let j = 0; j < bLen; j++) {
    const id = memI32[bOff + j];
    if (id > 0) {
      bCnt[id]++;
      bPos[id] = j;
    }
  }

  // Exact admissible suffix lower-bound tables
  memI32[remAOff + aLen] = 0;
  for (let i = aLen - 1; i >= 0; i--) {
    memI32[remAOff + i] = memI32[remAOff + i + 1] + (bCnt[memI32[aOff + i]] === 0 ? 1 : 0);
  }
  memI32[remBOff + bLen] = 0;
  for (let j = bLen - 1; j >= 0; j--) {
    memI32[remBOff + j] = memI32[remBOff + j + 1] + (memI32[bOff + j] === 0 ? 1 : 0);
  }

  let uniqueCount = 0;
  for (let i = 0; i < aLen; i++) {
    const id = memI32[aOff + i];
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
    const id = memI32[aOff + i];
    if (aCnt[id] === 1 && bCnt[id] === 1) {
      const j = bPos[id];
      const idx = mLen++;
      matchA[idx] = i;
      matchB[idx] = j;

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

  let totalEdits = 0;
  for (let p = 0; p <= lisLen; p++) {
    let aL = ancA[p] + 1;
    let aR = ancA[p + 1];
    let bL = ancB[p] + 1;
    let bR = ancB[p + 1];
    while (aL < aR && bL < bR && memI32[aOff + aL] === memI32[bOff + bL]) {
      aL++;
      bL++;
    }
    while (aL < aR && bL < bR && memI32[aOff + aR - 1] === memI32[bOff + bR - 1]) {
      aR--;
      bR--;
    }
    const aGap = aR - aL;
    const bGap = bR - bL;
    if (aGap === 0) {
      totalEdits += bGap;
    } else if (bGap === 0) {
      totalEdits += aGap;
    } else if (aGap + bGap <= 96) {
      totalEdits += tinyMyersDist(memI32, aOff + aL, aGap, memI32, bOff + bL, bGap);
    } else {
      totalEdits += aGap + bGap;
    }
  }

  return totalEdits;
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

  const remAOff = bOff + bLen + 4;
  const remBOff = remAOff + aLen + 4;
  ensureWasmBytes((remBOff + bLen + 16) * 4);

  const targetK = aLen - bLen;
  let U = prepareBounds(aOff, bOff, aLen, bLen, maxId, remAOff, remBOff);
  if (U > maxEdit) U = maxEdit;

  const vStride = U + 6;
  const vPrevBase = remBOff + bLen + 4;
  const vCurrBase = vPrevBase + vStride;
  ensureWasmBytes((vCurrBase + vStride + 16) * 4);

  const aPtr = aOff * 4;
  const bPtr = bOff * 4;
  const remAPtr = remAOff * 4;
  const remBPtr = remBOff * 4;
  let prevBase = vPrevBase;
  let currBase = vCurrBase;

  memI32[prevBase] = -1;
  memI32[prevBase + 1] = x0;
  memI32[prevBase + 2] = -1;

  const checkpoints = [{ d: 0, kStart: 0, data: Int32Array.of(x0) }];

  let prevKLo = 0;
  let prevKHi = 0;
  let finalD = 0;
  let finalK = 0;

  for (let d = 1; d <= U; d++) {
    const kStart = prevKLo - 1;
    const kEnd = prevKHi + 1;

    // Pad prevBase just outside [prevKLo, prevKHi] with -1
    const prevIdxStart = (prevKLo + d - 1) >> 1;
    const prevIdxEnd = (prevKHi + d - 1) >> 1;
    memI32[prevBase + prevIdxStart] = -1;
    memI32[prevBase + prevIdxEnd + 2] = -1;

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
      remAPtr,
      remBPtr,
      targetK,
      U - d,
    );

    if (hitK !== 0x7fffffff) {
      finalD = d;
      finalK = hitK;
      break;
    }

    const nextLo = memI32[0];
    const nextHi = memI32[1];

    if (d % CHECKPOINT_STEP === 0) {
      const nIdxStart = (nextLo + d) >> 1;
      const nIdxEnd = (nextHi + d) >> 1;
      const len = nIdxEnd - nIdxStart + 1;
      const snap = new Int32Array(len);
      snap.set(memI32.subarray(currBase + 1 + nIdxStart, currBase + 1 + nIdxStart + len));
      checkpoints.push({ d, kStart: nextLo, data: snap });
    }

    const tmp = prevBase;
    prevBase = currBase;
    currBase = tmp;
    prevKLo = nextLo;
    prevKHi = nextHi;
  }

  // Exact backtracking using sparse checkpoints (replaying only tiny local <=64x64 strips)
  const maxOps = 2 * finalD + 2;
  const opKind = new Int32Array(maxOps);
  const opCount = new Int32Array(maxOps);
  let opLen = 0;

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
      row0[i] = k >= cpStart && k <= cpEnd ? cpData[(k - cpStart) >> 1] : -1;
    }
    localTrace[0] = row0;
    localKStart[0] = r0Start;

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

const textEncoder = new TextEncoder();
let encBuf = new Uint8Array(4 * 1024 * 1024);
let aStartsBuf = new Int32Array(65536);
let bStartsBuf = new Int32Array(65536);
let htSlotLine = new Int32Array(131072);
let htSlotHash = new Int32Array(131072);

function ensureEncBuf(needed) {
  if (encBuf.length < needed) {
    let cap = encBuf.length;
    while (cap < needed) cap <<= 1;
    encBuf = new Uint8Array(cap);
  }
  return encBuf;
}

function scanLineStarts(buf, baseOff, len, isA) {
  let starts = isA ? aStartsBuf : bStartsBuf;
  let count = 0;
  if (len === 0) return { starts, count: 0 };
  starts[0] = baseOff;
  const end = baseOff + len;
  let pos = baseOff;
  while (pos < end) {
    const nl = buf.indexOf(10, pos);
    if (nl === -1 || nl >= end) {
      count++;
      if (count + 2 > starts.length) {
        const next = new Int32Array(starts.length << 1);
        next.set(starts);
        starts = next;
        if (isA) aStartsBuf = starts;
        else bStartsBuf = starts;
      }
      starts[count] = end;
      break;
    }
    count++;
    if (count + 2 > starts.length) {
      const next = new Int32Array(starts.length << 1);
      next.set(starts);
      starts = next;
      if (isA) aStartsBuf = starts;
      else bStartsBuf = starts;
    }
    pos = nl + 1;
    starts[count] = pos;
  }
  return { starts, count };
}

function bytesEqual(buf, s1, s2, len) {
  for (let i = 0; i < len; i++) {
    if (buf[s1 + i] !== buf[s2 + i]) return false;
  }
  return true;
}

function runAsciiFast(oldText, newText) {
  const oldLen = oldText.length;
  const newLen = newText.length;
  // Worst-case UTF-8 is 3 bytes/char; reserve room for both strings
  const buf = ensureEncBuf((oldLen + newLen) * 3 + 16);
  const r1 = textEncoder.encodeInto(oldText, buf);
  if (r1.written !== oldLen || r1.read !== oldLen) return null; // Non-ASCII: fallback
  const r2 = textEncoder.encodeInto(newText, buf.subarray(oldLen));
  if (r2.written !== newLen || r2.read !== newLen) return null; // Non-ASCII: fallback

  const aScan = scanLineStarts(buf, 0, oldLen, true);
  const bScan = scanLineStarts(buf, oldLen, newLen, false);
  const aStarts = aScan.starts;
  const bStarts = bScan.starts;
  const n = aScan.count;
  const m = bScan.count;

  // Common prefix & suffix directly on byte slices (including '\n'!)
  let prefix = 0;
  while (prefix < n && prefix < m) {
    const s1 = aStarts[prefix];
    const l1 = aStarts[prefix + 1] - s1;
    const s2 = bStarts[prefix];
    const l2 = bStarts[prefix + 1] - s2;
    if (l1 !== l2 || !bytesEqual(buf, s1, s2, l1)) break;
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(n - prefix, m - prefix);
  while (suffix < maxSuffix) {
    const ai = n - 1 - suffix;
    const bi = m - 1 - suffix;
    const s1 = aStarts[ai];
    const l1 = aStarts[ai + 1] - s1;
    const s2 = bStarts[bi];
    const l2 = bStarts[bi + 1] - s2;
    if (l1 !== l2 || !bytesEqual(buf, s1, s2, l1)) break;
    suffix++;
  }

  const aMidLen = n - prefix - suffix;
  const bMidLen = m - prefix - suffix;
  if (aMidLen === 0 && bMidLen === 0) {
    return `${FORMAT} old=${n} new=${m} hunks=0 deleted=0 inserted=0\n`;
  }

  const aOff = 8;
  const bOff = aOff + aMidLen + 4;
  ensureWasmBytes((bOff + bMidLen + 16) * 4);

  // Flat open-addressed hash table over byte slices (zero JS string allocations!)
  let htCap = 1024;
  while (htCap < aMidLen * 2 + 16) htCap <<= 1;
  if (htSlotLine.length < htCap) {
    htSlotLine = new Int32Array(htCap);
    htSlotHash = new Int32Array(htCap);
  }
  const htMask = htCap - 1;
  htSlotLine.fill(0, 0, htCap); // 0 = empty; stores (lineIdx + 1)

  // Map unique line index -> compact ID 1..nextId-1
  const lineIdByLine = new Int32Array(aMidLen);
  let nextId = 1;

  for (let i = 0; i < aMidLen; i++) {
    const ai = prefix + i;
    const s = aStarts[ai];
    const len = aStarts[ai + 1] - s;
    let h = 2166136261 | 0;
    for (let k = 0; k < len; k++) {
      h = Math.imul(h ^ buf[s + k], 16777619);
    }
    let slot = h & htMask;
    while (true) {
      const entry = htSlotLine[slot];
      if (entry === 0) {
        htSlotLine[slot] = i + 1;
        htSlotHash[slot] = h;
        const id = nextId++;
        lineIdByLine[i] = id;
        memI32[aOff + i] = id;
        break;
      }
      if (htSlotHash[slot] === h) {
        const ei = prefix + entry - 1;
        const es = aStarts[ei];
        if (aStarts[ei + 1] - es === len && bytesEqual(buf, s, es, len)) {
          memI32[aOff + i] = lineIdByLine[entry - 1];
          break;
        }
      }
      slot = (slot + 1) & htMask;
    }
  }
  memI32[aOff + aMidLen] = -1;

  for (let j = 0; j < bMidLen; j++) {
    const bi = prefix + j;
    const s = bStarts[bi];
    const len = bStarts[bi + 1] - s;
    let h = 2166136261 | 0;
    for (let k = 0; k < len; k++) {
      h = Math.imul(h ^ buf[s + k], 16777619);
    }
    let slot = h & htMask;
    let foundId = 0;
    while (true) {
      const entry = htSlotLine[slot];
      if (entry === 0) break;
      if (htSlotHash[slot] === h) {
        const ei = prefix + entry - 1;
        const es = aStarts[ei];
        if (aStarts[ei + 1] - es === len && bytesEqual(buf, s, es, len)) {
          foundId = lineIdByLine[entry - 1];
          break;
        }
      }
      slot = (slot + 1) & htMask;
    }
    memI32[bOff + j] = foundId;
  }
  memI32[bOff + bMidLen] = -2;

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

  const writeA = (op, idx) => {
    const s = aStarts[idx];
    const e = aStarts[idx + 1];
    const line = oldText.slice(s, e);
    out.push(buf[e - 1] === 10 ? `${op}${line}` : `${op}${line}\n%\n`);
  };
  const writeB = (op, idx) => {
    const s = bStarts[idx] - oldLen;
    const e = bStarts[idx + 1] - oldLen;
    const line = newText.slice(s, e);
    out.push(buf[bStarts[idx + 1] - 1] === 10 ? `${op}${line}` : `${op}${line}\n%\n`);
  };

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
      for (; at < co; at++) writeA('=', at);
      for (let i = 0; i < cd; i++) writeA('-', co + i);
      for (let i = 0; i < ci; i++) writeB('+', cp + i);
      at = co + cd;
    }
    for (; at < oldEnd; at++) writeA('=', at);
  }

  return out.join('');
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }

  const fast = runAsciiFast(input.old, input.new);
  if (fast !== null) return fast;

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

  const aOff = 8; // Reserve mem[0..7] for nextLo/nextHi return values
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
  memI32[aOff + aMidLen] = -1;

  for (let j = 0; j < bMidLen; j++) {
    const idx = prefix + j;
    const s = bParts[idx];
    if (bNoNl && idx === bLastIdx) {
      memI32[bOff + j] = aNoNl && aNoNlId !== -1 && aParts[aLastIdx] === s ? aNoNlId : 0;
    } else {
      const id = lineToId.get(s);
      memI32[bOff + j] = id === undefined ? 0 : id;
    }
  }
  memI32[bOff + bMidLen] = -2;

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
