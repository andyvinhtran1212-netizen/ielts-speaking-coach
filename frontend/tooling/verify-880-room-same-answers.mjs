#!/usr/bin/env node
// Mục 880 (D-1118) — One-command manual verifier for Quiz (Đợt 1),
// Listening Practice / ProgrammeFormRunner (Đợt 2), Reading (Đợt 3),
// and Listening Test (Đợt 4), 200 seeded scenarios each, self-tests,
// old-vs-old=0 invariant, and byte-for-byte determinism check.

import {
  runListeningSeededFuzz,
  runListeningSelfTests880,
  runProgrammeSeededFuzz,
  runProgrammeSelfTests880,
  runReadingSeededFuzz,
  runReadingSelfTests880,
  runSeededQuizFuzz,
  runSelfTests880,
} from '../tests/helpers/room-same-answers-880.mjs';

function parseArgs(argv) {
  const out = { count: 200, verifyDeterminism: false, customSeeds: null, room: 'all' };
  for (const arg of argv) {
    if (arg === '--verify-determinism') out.verifyDeterminism = true;
    else if (arg.startsWith('--count=')) out.count = Number(arg.slice(8)) || 200;
    else if (arg.startsWith('--room=')) out.room = arg.slice(7);
    else if (arg.startsWith('--seeds=')) {
      out.customSeeds = arg.slice(8).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    }
  }
  return out;
}

async function runOnce(args) {
  const result = {};
  if (args.room === 'all' || args.room === 'quiz') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 880000 + i);
    const selfTests = await runSelfTests880();
    const fuzz = await runSeededQuizFuzz(seeds);
    result.quiz = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'listening-practice') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 881000 + i);
    const selfTests = await runProgrammeSelfTests880();
    const fuzz = await runProgrammeSeededFuzz(seeds);
    result.listeningPractice = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'reading') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 882000 + i);
    const selfTests = await runReadingSelfTests880();
    const fuzz = await runReadingSeededFuzz(seeds);
    result.reading = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'listening-test') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 883000 + i);
    const selfTests = await runListeningSelfTests880();
    const fuzz = await runListeningSeededFuzz(seeds);
    result.listeningTest = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  return result;
}

const args = parseArgs(process.argv.slice(2));
const r1 = await runOnce(args);
const s1 = JSON.stringify(r1, null, 2);
let ok = true;
if (r1.quiz) {
  const st = r1.quiz.selfTests;
  console.log(`QUIZ_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder, st.caughtDropOneOption].filter(Boolean).length}/3 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
  console.log(`QUIZ_FUZZ_880: total=${r1.quiz.fuzz.total} mismatches=${r1.quiz.fuzz.mismatchCount}`);
  if (!st.passed || r1.quiz.fuzz.mismatchCount > 0) ok = false;
}
if (r1.listeningPractice) {
  const st = r1.listeningPractice.selfTests;
  console.log(`LP_SELF_TEST_880 PASS: ${[st.caughtDropLastPatch, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
  console.log(`LP_FUZZ_880: total=${r1.listeningPractice.fuzz.total} mismatches=${r1.listeningPractice.fuzz.mismatchCount}`);
  if (!st.passed || r1.listeningPractice.fuzz.mismatchCount > 0) ok = false;
}
if (r1.reading) {
  const st = r1.reading.selfTests;
  console.log(`RD_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
  console.log(`RD_FUZZ_880: total=${r1.reading.fuzz.total} mismatches=${r1.reading.fuzz.mismatchCount}`);
  if (!st.passed || r1.reading.fuzz.mismatchCount > 0) ok = false;
}
if (r1.listeningTest) {
  const st = r1.listeningTest.selfTests;
  console.log(`LT_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
  console.log(`LT_FUZZ_880: total=${r1.listeningTest.fuzz.total} mismatches=${r1.listeningTest.fuzz.mismatchCount}`);
  if (!st.passed || r1.listeningTest.fuzz.mismatchCount > 0) ok = false;
}
if (!ok) {
  console.log(s1);
  process.exit(1);
}

if (args.verifyDeterminism) {
  const r2 = await runOnce(args);
  if (s1 === JSON.stringify(r2, null, 2)) {
    console.log('DETERMINISM_CHECK: IDENTICAL (byte-for-byte)');
  } else {
    console.error('DETERMINISM_CHECK: DIFF');
    process.exit(1);
  }
}
