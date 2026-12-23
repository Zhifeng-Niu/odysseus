import { describe, expect, it } from 'vitest';
import { identity, VERSION } from '../../src/index.js';

describe('from-zero seed', () => {
  it('compiles and runs', () => {
    expect(VERSION).toMatch(/^0\.2\.0-rsi/);
    expect(identity('ithaca')).toBe('ithaca');
  });
});
