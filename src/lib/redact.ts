// Canonical secret redaction — the single place that decides what a
// possibly-untrusted command string or subprocess-output string must never
// leak in plaintext, before it's logged, cached to disk, or echoed to a
// terminal/statusline.
//
// Before this module, the same job was duplicated (and diverged) in two
// places: src/hooks/safety-net.ts's local `redactSecrets` (7 patterns:
// sk-, ghp_, AKIA, Bearer, password=/token=/secret=) and src/lib/codex.ts's
// `sanitizeOutput` (4 patterns: sk-, Bearer, Authorization:, *_API_KEY/
// TOKEN/SECRET=). log-bash.ts — the HIGHER-exposure surface, since it logs
// every Bash command, not just blocked ones — inherited the weaker of the
// two.
//
// This is the union of both pattern sets, plus: fine-grained GitHub PATs
// (`github_pat_...`, GitHub's newer token format alongside the classic
// `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` prefixes already covered).
//
// Ordering is load-bearing:
//
// - `sk-` runs FIRST so a value like `OPENAI_API_KEY=sk-...` gets its `sk-`
//   suffix collapsed before the generic `=`-pattern (below) swallows the
//   whole thing into one clean `OPENAI_API_KEY=[redacted]`, rather than
//   leaving a nested `OPENAI_API_KEY=sk-[redacted]` fragment.
// - Assignment values include adjacent bare/quoted spans (and escaped quotes).
//   Bare values stop at query delimiters so `?token=abc&foo=bar` preserves
//   `foo=bar`. Preserve the assignment name's casing across repeated passes.
//
// Do not reorder without re-checking tests/redact.test.ts and
// tests/codex.test.ts's sanitizeOutput cases.
export const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}/;
export const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const SLACK_TOKENS = new RegExp(SLACK_TOKEN, "g");
const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g;

export function redactSecrets(text: string): string {
  return text
    .replace(PRIVATE_KEY_BLOCK, "[redacted private key]")
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, "sk-[redacted]")
    .replace(/gh[posur]_[A-Za-z0-9]{10,}/g, "[redacted]") // classic GitHub PAT prefixes
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]") // fine-grained GitHub PAT
    .replace(SLACK_TOKENS, "[redacted]")
    .replace(/AKIA[A-Z0-9]{12,}/g, "[redacted]") // AWS access key ID
    .replace(/Bearer[\s:]+\S+/gi, "Bearer [redacted]")
    .replace(/(Authorization:\s*)\S+/gi, "$1[redacted]")
    .replace(
      /\b([A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET)|password)=(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]|[^\s&"';|\\])+/gi,
      "$1=[redacted]",
    );
}

/** Review evidence screen: `redactSecrets` plus the assignment and JSON-field
 *  forms a patch commonly carries, applied line by line. The independent review
 *  sends only screened input, and stores only output this leaves unchanged. */
export function redactReviewText(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      redactSecrets(
        line
          .replace(
            /\b((?:AWS_SECRET_ACCESS_KEY|DATABASE_URL)\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/gi,
            "$1[redacted]",
          )
          .replace(
            /("(?:password|api[_-]?key|access[_-]?token|secret|AWS_SECRET_ACCESS_KEY|DATABASE_URL)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
            '$1"[redacted]"',
          ),
      ),
    )
    .join("\n");
}
