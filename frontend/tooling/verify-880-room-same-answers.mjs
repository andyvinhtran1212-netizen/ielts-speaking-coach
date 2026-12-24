#!/usr/bin/env node
// Mục 880 (D-1118) — One-command manual verifier for 200 seeded Quiz scenarios,
// 3 self-tests, old-vs-old=0 invariant, and determinism check.
// Note: Chrome 390/1280 visual layout & Input.imeSetComposition Vietnamese IME
// require real Chromium (sandbox blocks loopback); run this tool on Mac mini.

import { runSeededQuizFuzz, runSelfTests880 } from '../tests/helpers/room-same-answers-880.mjs';

function parseArgs(argv) {
  const out = { count: 200, verifyDeterminism: false, customSeeds: null };
  for (const arg of argv) {
    if (arg === '--verify-determinism') out.verifyDeterminism = true;
    else if (arg.startsWith('--count=')) out.count = Number(arg.slice(8)) || 200;
    else if (arg.startsWith('--seeds=')) {
      out.customSeeds = arg.slice(8).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    }
  }
  return out;
}

async function runOnce(args) {
  const selfTests = await runSelfTests880();
  const seeds = args.customSeeds && args.customSeeds.length > 0
    ? args.customSeeds
    : Array.from({ length: args.count }, (_, i) => 880000 + i);
  const fuzz = await runSeededQuizFuzz(seeds);
  return {
    selfTests,
    fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
  };
}

const args = parseArgs(process.argv.slice(2));
const r1 = await runOnce(args);
const s1 = JSON.stringify(r1, null, 2);
console.log(`SELF_TEST_880 PASS: ${[r1.selfTests.caughtDropLastWrite, r1.selfTests.caughtStaleWinsOnReorder, r1.selfTests.caughtDropOneOption].filter(Boolean).length}/3 | old_vs_old_zero=${r1.selfTests.oldVsOldZeroDiff}`);
console.log(`FUZZ_880: total=${r1.fuzz.total} mismatches=${r1.fuzz.mismatchCount}`);
if (!r1.selfTests.passed || r1.fuzz.mismatchCount > 0) {
  console.log(s1);
  process.exit(1);
}

if (args.verifyDeterminism) {
  const r2 = await runOnce(args);
  const s2 = JSON.stringify(r2, null, 2);
  if (s1 === s2) {
    console.log('DETERMINISM_CHECK: IDENTICAL (byte-for-byte)');
  } else {
    console.error('DETERMINISM_CHECK: DIFF');
    process.exit(1);
  }
}
