import { describe, expect, it } from 'vitest';
import { MEASURE_TIMEOUT_MS } from '../../src/measure/measure-in-repo.js';
import { TASK_TIME_BUDGET_MS } from '../../src/measure/task-suite.js';

describe('the measurement can afford its own budget', () => {
  it('gives a measurement room for a dozen tasks that each use their whole budget', () => {
    // Seen live (run 4): thirteen authored tasks, several slow, each eating its
    // five-minute budget — the thirty-minute measurement gave up before the suite
    // ended and the loop stopped with measure-failed. The baseline tasks are
    // quick; the authored ones are the ones that grow. Twelve slow tasks is the
    // room the measurement must have.
    expect(MEASURE_TIMEOUT_MS).toBeGreaterThanOrEqual(12 * TASK_TIME_BUDGET_MS);
  });
});
