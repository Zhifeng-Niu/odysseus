/**
 * Masks secrets in text on its way to the model. Seen live: while hunting
 * for its own configuration, the agent dumped the environment — its own
 * API key went into its context and into the trace. A tool never hands the
 * model the value of a secret-looking variable, known or merely shaped
 * like one.
 */
const SECRET_NAME = /[A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*/i;
// `NAME=value` on one line; the lookahead keeps an already-masked value as is.
const SECRET_ASSIGNMENT = /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*[ \t]*[=:][ \t]*)(?!<)(\S{8,})/gi;
const MARKER = '<redacted>';
const MIN_SECRET_LENGTH = 8;

export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let redacted = text;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_SECRET_LENGTH) continue;
    if (!SECRET_NAME.test(name)) continue;
    redacted = redacted.split(value).join(MARKER);
  }
  return redacted.replace(SECRET_ASSIGNMENT, `$1${MARKER}`);
}
