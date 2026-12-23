export interface TruncateOptions {
  /** Maximum characters to keep. Must be positive. */
  readonly maxChars: number;
  /** Which end to keep. Defaults to 'head'. */
  readonly from?: 'head' | 'tail';
  /** What was truncated, for the notice. Defaults to 'content'. */
  readonly label?: string;
}

export interface TruncateResult {
  readonly content: string;
  readonly truncated: boolean;
  readonly originalChars: number;
}

/**
 * Caps tool output that feeds back into the LLM context. The notice is
 * appended on top of the cap, so the model sees that data was elided and
 * how to get more.
 */
export function truncateForLLM(input: string, options: TruncateOptions): TruncateResult {
  if (!Number.isFinite(options.maxChars) || options.maxChars <= 0) {
    throw new Error(
      `truncateForLLM: maxChars must be a positive finite number, got ${options.maxChars}`
    );
  }
  const from = options.from ?? 'head';
  const label = options.label ?? 'content';
  const originalChars = input.length;

  if (originalChars <= options.maxChars) {
    return { content: input, truncated: false, originalChars };
  }

  const kept =
    from === 'head' ? input.slice(0, options.maxChars) : input.slice(-options.maxChars);
  const notice =
    `\n\n[truncated: ${label} was ${originalChars} chars, showed ${from} ${options.maxChars} — ` +
    `use offset/limit or narrow the query to see more]`;
  return { content: kept + notice, truncated: true, originalChars };
}
