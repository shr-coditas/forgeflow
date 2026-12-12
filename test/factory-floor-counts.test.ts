import test from 'node:test';
import assert from 'node:assert/strict';
import type { GateResult, Job } from '../src/types.js';
import { testCounts, toolchainCounts } from '../src/factoryFloor.js';

function job(gates: GateResult[]): Job {
  return {
    id: 'j1', input: { repository: '/tmp/r', requirement: 'x', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'quality-gates', createdAt: '', updatedAt: '', tasks: [], revision: 1, changes: [], clarifications: [],
    humanInterventions: 0, usage: [], modelCalls: 0, gates, commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
  };
}
// Evidence exactly as the quality gates store it: exit line, then stdout and stderr.
const gate = (output: string, passed = true, name = 'test'): GateResult => ({ name, passed, durationMs: 10, evidence: `exit=${passed ? 0 : 1}; timeout=false; outputLimited=false\n${output}` });
const counts = (...gates: GateResult[]) => testCounts(job(gates));

test('pytest -q summaries: passed, failed and errors (errors count as failures)', () => {
  assert.deepEqual(counts(gate('.....                                                     [100%]\n5 passed in 0.03s\n')), { passed: 5, failed: 0 });
  assert.deepEqual(counts(gate('..F.E [100%]\nFAILED tests/test_a.py::test_x - assert 1 == 2\nERROR tests/test_b.py::test_y\n1 failed, 3 passed, 1 error in 0.12s\n', false)), { passed: 3, failed: 2 });
  assert.deepEqual(counts(gate('3 passed, 1 skipped, 2 warnings in 1.50s\n')), { passed: 3, failed: 0 });
  assert.deepEqual(counts(gate('============================= 2 failed, 10 passed, 3 errors in 4.20s ==============================\n', false)), { passed: 10, failed: 5 });
});

test('go test ./... summaries: ok packages (also cached) and --- FAIL lines', () => {
  const out = 'ok  \tgithub.com/acme/calc\t0.012s\nok  \tgithub.com/acme/store\t(cached)\n?   \tgithub.com/acme/cmd\t[no test files]\n--- FAIL: TestDivide (0.00s)\n    calc_test.go:12: want 2, got 3\nFAIL\nFAIL\tgithub.com/acme/math\t0.004s\n';
  assert.deepEqual(counts(gate(out, false)), { passed: 2, failed: 1 });
  assert.deepEqual(counts(gate('ok  \tgithub.com/acme/calc\t1.2s\n')), { passed: 1, failed: 0 });
});

test('cargo test summaries are summed over unit, integration and doc tests', () => {
  const out = 'running 4 tests\ntest result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nrunning 2 tests\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n\n   Doc-tests calc\ntest result: ok. 3 passed; 0 failed; 0 ignored\n';
  assert.deepEqual(counts(gate(out, false)), { passed: 8, failed: 1 });
});

test('dotnet test summaries: current per-assembly lines (summed) and the older totals line', () => {
  const out = 'Passed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12, Duration: 45 ms - Calc.Tests.dll (net8.0)\nFailed!  - Failed:     2, Passed:     5, Skipped:     1, Total:     8, Duration: 60 ms - Api.Tests.dll (net8.0)\n';
  assert.deepEqual(counts(gate(out, false)), { passed: 17, failed: 2 });
  assert.deepEqual(counts(gate('Total tests: 9\n     Passed: 7. Failed: 2.\n', false)), { passed: 7, failed: 2 });
});

test('Maven Surefire: the final Results summary wins over per-class lines; errors are failures, skipped are excluded', () => {
  const out = '[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.05 s - in com.acme.CalcTest\n[ERROR] Tests run: 4, Failures: 1, Errors: 1, Skipped: 1, Time elapsed: 0.1 s <<< FAILURE! - in com.acme.ApiTest\n[INFO] \n[INFO] Results:\n[INFO] \n[ERROR] Tests run: 7, Failures: 1, Errors: 1, Skipped: 1\n';
  assert.deepEqual(counts(gate(out, false)), { passed: 4, failed: 2 });
  assert.deepEqual(toolchainCounts('Tests run: 5, Failures: 0, Errors: 0'), { passed: 5, failed: 0 });
});

test('node:test summaries in TAP and spec reporters', () => {
  assert.deepEqual(counts(gate('TAP version 13\nok 1 - adds\nnot ok 2 - divides\n1..44\n# tests 44\n# suites 2\n# pass 41\n# fail 3\n# cancelled 0\n', false)), { passed: 41, failed: 3 });
  assert.deepEqual(counts(gate('✔ adds (0.5ms)\nℹ tests 6\nℹ suites 0\nℹ pass 6\nℹ fail 0\nℹ cancelled 0\n')), { passed: 6, failed: 0 });
});

test('vitest summary with failures reads the Tests line', () => {
  assert.deepEqual(counts(gate('      Tests  2 failed | 10 passed (12)\n', false)), { passed: 10, failed: 2 });
});

test('real vitest output counts tests, not test files', () => {
  const out = ' ✓ src/a.test.ts (7 tests) 3ms\n ✓ src/b.test.ts (5 tests) 2ms\n\n Test Files  2 passed (2)\n      Tests  12 passed (12)\n   Start at  10:00:00\n   Duration  310ms\n';
  assert.deepEqual(counts(gate(out)), { passed: 12, failed: 0 });
  const failing = ' ❯ src/a.test.ts (7 tests | 2 failed) 3ms\n\n Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 10 passed (12)\n';
  assert.deepEqual(counts(gate(failing, false)), { passed: 10, failed: 2 });
});

test('counts are summed over every test* gate and ignore non-test gates', () => {
  assert.deepEqual(counts(gate('4 passed in 0.1s\n', true, 'test'), gate('# pass 2\n# fail 1\n', false, 'test:integration'), gate('# pass 99\n', true, 'lint'), gate('5 passed in 1s', true, 'acceptance:AC-1')), { passed: 6, failed: 1 });
});

test('unparseable output falls back to counting test gates by result', () => {
  assert.deepEqual(counts(gate('no tests ran in 0.01s\n'), gate('Segmentation fault', false, 'test:unit')), { passed: 1, failed: 1 });
  assert.deepEqual(counts(), { passed: 0, failed: 0 });
  assert.equal(toolchainCounts('nothing useful here'), undefined);
});
