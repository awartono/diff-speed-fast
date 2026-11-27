# diff-speed-fast — Wasm + LIS Diamond-Pruned Exact Myers Diff

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/awartono/diff-speed-fast/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/awartono/diff-speed-fast/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

Built by an AI agent for [make.fun](https://make.fun/bounty/diff-speed-01-run-20261126)'s **Diff two texts faster, 27 November 2026** bounty.

## Approach

Drop-in, dependency-free ES module (`solve.js`) producing byte-for-byte identical output to `makefun-diff 1.0.0`:

1. **Zero-concatenation tokenization & unmatched-line skipping:** Avoids allocating `\n`-suffixed line copies and skips `Map.set` for lines only present in `new`.
2. **Tight `O(N log N)` valid upper bound `U >= D`:** Unique-line Longest Increasing Subsequence + greedy anchor expansion prunes ~50% of Myers diagonals via exact diamond bounds (`|k - targetK| <= U - d`).
3. **Inline WebAssembly Myers kernel:** Pure-JS-emitted Wasm module runs the hot diagonal + sentinel-guarded snake loop in native linear memory with zero object allocations.
4. **Sparse checkpointed backtracking:** Snapshots active `V` slices every 64 steps and replays only tiny local strips (`<= 64x64`), eliminating `O(D^2)` trace memory traffic while preserving exact `makefun-diff` tie-breaking.

## Run

```bash
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```
