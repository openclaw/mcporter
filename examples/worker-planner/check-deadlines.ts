import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRuntime, createServerProxy } from '../../src/index.js';

const jobs = [0, 5_000, 10_000].map((arrivalMs) => ({ arrivalMs, runMs: 15_000 }));
const cases = [
  { deadlineMs: 20_000, maxWorkers: 2, firstOnTimeSlots: 2, lateEvenWithoutWaiting: 0 },
  { deadlineMs: 19_999, maxWorkers: 2, firstOnTimeSlots: null, lateEvenWithoutWaiting: 0 },
  { deadlineMs: 19_999, maxWorkers: 3, firstOnTimeSlots: 3, lateEvenWithoutWaiting: 0 },
  { deadlineMs: 14_999, maxWorkers: 3, firstOnTimeSlots: null, lateEvenWithoutWaiting: 3 },
];

const configPath = fileURLToPath(new URL('./mcporter.json', import.meta.url));
const runtime = await createRuntime({ configPath });
try {
  const planner = createServerProxy(runtime, 'worker_planner');
  for (const expected of cases) {
    const { deadlineMs, maxWorkers } = expected;
    const result = await planner.call('compare_worker_counts', {
      args: { source: 'timings', jobs, deadlineMs, maxWorkers },
    });
    const { raw } = result;
    if (raw && typeof raw === 'object' && 'isError' in raw && raw.isError) {
      throw new Error(result.text() ?? 'compare_worker_counts failed');
    }
    assert.partialDeepStrictEqual(result.structuredContent(), expected);
    console.log(result.text());
  }
} finally {
  await runtime.close();
}
