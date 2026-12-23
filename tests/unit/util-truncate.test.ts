import { describe, expect, it } from 'vitest';
import { truncateForLLM } from '../../src/util/truncate.js';

describe('truncateForLLM', () => {
  it('returns short input untouched', () => {
    expect(truncateForLLM('short', { maxChars: 10 })).toEqual({
      content: 'short',
      truncated: false,
      originalChars: 5,
    });
  });

  it('keeps the head and appends a notice when over the cap', () => {
    const result = truncateForLLM('abcdef', { maxChars: 3, label: 'file x' });

    expect(result.content).toBe('abc\n\n[truncated: file x was 6 chars, showed head 3 — use offset/limit or narrow the query to see more]');
    expect(result.truncated).toBe(true);
    expect(result.originalChars).toBe(6);
  });

  it('can keep the tail instead', () => {
    const result = truncateForLLM('abcdef', { maxChars: 2, from: 'tail' });

    expect(result.content.startsWith('ef')).toBe(true);
  });

  it('rejects a non-positive cap', () => {
    expect(() => truncateForLLM('x', { maxChars: 0 })).toThrow(/positive finite/);
  });
});
