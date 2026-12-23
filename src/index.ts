export const VERSION = '0.2.0-rsi';

/** RSI-centered rebuild seed — the loop builds everything else. */
export function identity(value: string): string {
  return value;
}
