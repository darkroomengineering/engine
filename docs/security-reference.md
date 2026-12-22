# Security Reference Material

Detection patterns, vulnerability examples, and Darkroom-specific security checks for the `security-reviewer` agent.

---

## OWASP Top 10 Coverage

### 1. Injection (A03:2021)

**SQL/NoSQL Injection**
```bash
# Find raw query construction
rg "query\s*\(" --type ts -A 3
rg "\.raw\s*\(" --type ts
rg "\$\{.*\}" --type ts -g "*.sql"
rg "db\.(execute|query)" --type ts -A 2
```

**Command Injection**
```bash
# Find shell execution
rg "(exec|spawn|execSync|spawnSync)\s*\(" --type ts
rg "child_process" --type ts
rg "\`.*\$\{" --type ts  # Template literals in shell commands
```

**XSS (Cross-Site Scripting)**
```bash
# Find dangerous HTML insertion
rg "dangerouslySetInnerHTML" --type ts
rg "innerHTML\s*=" --type ts
rg "\.html\s*\(" --type ts
rg "document\.write" --type ts
```

### 2. Broken Authentication (A07:2021)

```bash
# Weak session handling
rg "jwt\.sign" --type ts -A 5  # Check expiry settings
rg "session" --type ts -g "*.config.*"
rg "cookie" --type ts -A 3  # Check httpOnly, secure flags

# Hardcoded credentials
rg "(password|secret|token)\s*[=:]\s*['\"]" --type ts -i
rg "Bearer\s+[A-Za-z0-9\-_]+" --type ts
```

### 3. Sensitive Data Exposure (A02:2021)

```bash
# Find logging of sensitive data
rg "console\.(log|info|debug).*password" --type ts -i
rg "console\.(log|info|debug).*token" --type ts -i
rg "console\.(log|info|debug).*secret" --type ts -i
rg "console\.(log|info|debug).*key" --type ts -i

# Find PII in responses
rg "res\.(json|send).*email" --type ts
rg "res\.(json|send).*phone" --type ts

# Weak crypto
rg "md5|sha1" --type ts -i
rg "Math\.random" --type ts  # Not cryptographically secure
rg "crypto\.createHash\(['\"]md5" --type ts
```

### 4. Broken Access Control (A01:2021)

```bash
# Missing authorization checks
rg "export (async )?function (GET|POST|PUT|DELETE|PATCH)" --type ts -A 10
rg "api/.*route\.(ts|js)" --type ts
# Look for routes without auth middleware

# Direct object reference
rg "params\.(id|userId|orderId)" --type ts -A 5
rg "searchParams\.get" --type ts -A 3
```

### 5. Security Misconfiguration (A05:2021)

```bash
# Debug mode in production
rg "NODE_ENV.*development" --type ts
rg "debug\s*:\s*true" --type ts
rg "verbose\s*:\s*true" --type ts

# CORS misconfiguration
rg "Access-Control-Allow-Origin.*\*" --type ts
rg "cors\(" --type ts -A 5
```

**Source Map Exposure**
```bash
# Check for exposed source maps in production
rg "devtool.*source-map" -g "*.config.*"
rg "productionSourceMap" -g "*.config.*"
rg "sourceMap.*true" -g "tsconfig*"
```

```ts
// next.config.ts — hide source maps in production
const nextConfig: NextConfig = {
  productionBrowserSourceMaps: false, // default, but be explicit
}
```

### 6. Vulnerable Components (A06:2021)

```bash
# Check for known vulnerable patterns
bun audit  # Run dependency audit
rg "eval\s*\(" --type ts
rg "new Function\s*\(" --type ts
rg "setTimeout.*string" --type ts
rg "setInterval.*string" --type ts
```

### 7. Insecure Design (A04:2021)

```bash
# Missing rate limiting on sensitive endpoints (login, signup, password reset)
rg "export (async )?function (POST|PUT)" --type ts -A5 app/api

# Trust-boundary violations: client-supplied values used as authority
rg "req\.(body|query)\.(role|isAdmin|userId|permissions)" --type ts

# Business logic enforced only client-side (no matching server check)
rg "disabled=\{.*role" --type tsx
```

### 8. Data Integrity Failures (A08:2021)

```bash
# Unsafe deserialization
rg "JSON\.parse" --type ts -B 2 -A 2  # Check for validation
rg "deserialize|unserialize" --type ts
rg "yaml\.load" --type ts  # Unsafe YAML parsing
```

### 9. Logging Failures (A09:2021)

```bash
# Missing security logging
rg "catch\s*\(" --type ts -A 3  # Check error handling
# Verify auth events are logged
rg "(login|logout|auth)" --type ts -A 5
```

### 10. SSRF (A10:2021)

```bash
# Server-side request forgery
rg "fetch\s*\(" --type ts -A 2
rg "axios\.(get|post)" --type ts -A 2
rg "http\.request" --type ts -A 2
# Check if URLs are user-controlled
```

---

## Secret Detection Patterns

### High-Severity (Block Merge)

```bash
# API Keys & Tokens
rg "AKIA[0-9A-Z]{16}" .                          # AWS Access Key
rg "sk-[a-zA-Z0-9]{48}" .                         # OpenAI API Key
rg "sk_live_[a-zA-Z0-9]{24,}" .                   # Stripe Live Key
rg "sk_test_[a-zA-Z0-9]{24,}" .                   # Stripe Test Key
rg "ghp_[a-zA-Z0-9]{36}" .                        # GitHub PAT
rg "gho_[a-zA-Z0-9]{36}" .                        # GitHub OAuth Token
rg "glpat-[a-zA-Z0-9\-]{20}" .                    # GitLab PAT
rg "xox[baprs]-[a-zA-Z0-9\-]+" .                  # Slack Token
rg "shpat_[a-fA-F0-9]{32}" .                      # Shopify Admin Token
rg "shpss_[a-fA-F0-9]{32}" .                      # Shopify Storefront Token
rg "sanity[a-zA-Z0-9]{24}" .                      # Sanity Token (approx)

# Private Keys
rg "-----BEGIN (RSA |EC |DSA )?PRIVATE KEY" .
rg "-----BEGIN OPENSSH PRIVATE KEY" .
rg "-----BEGIN PGP PRIVATE KEY" .

# Connection Strings
rg "mongodb(\+srv)?://[^/\s]+" .
rg "postgres(ql)?://[^/\s]+" .
rg "mysql://[^/\s]+" .
rg "redis://[^/\s]+" .

# Generic Secrets
rg "(api[_-]?key|apikey)\s*[=:]\s*['\"][a-zA-Z0-9]{16,}['\"]" . -i
rg "(secret|token|password|passwd|pwd)\s*[=:]\s*['\"][^'\"]{8,}['\"]" . -i
```

### Medium-Severity (Warning)

```bash
# Potentially sensitive values
rg "Authorization:\s*Bearer" . --type ts
rg "x-api-key" . --type ts -i
rg "client_secret" . --type ts
rg "refresh_token" . --type ts
```

### Files to Always Check

```bash
# Should never contain secrets
# NOTE: Only scan git-tracked files. Files like .env.local, .env.development.local,
# etc. are gitignored by convention and should NOT trigger alerts.
rg -l "." --type ts -g "*.config.*"
rg -l "." -g ".env*" -g "!.env.example" -g "!.env.local.example" -g "!.env.local" -g "!.env*.local"
rg -l "." -g "*.json" -g "!package*.json" -g "!tsconfig*.json"

# Preferred: Only scan files tracked by git to avoid false positives
git ls-files -- '.env*' ':!.env.example' ':!.env*.example' | xargs -r rg -l "."
```

---

## Framework Auth & Supply-Chain Checklists

Adapted from vercel-labs/deepsec's matcher library (Apache-2.0) — each pattern below ships there as a tested regex matcher; here they serve as review checklists for the `security-reviewer` agent and `/audit` threat-model mode.

### Next.js Server Actions

Every exported function in a `'use server'` file is a publicly callable POST endpoint — the client-side call site is irrelevant to reachability. No export is exempt from the auth question.

```bash
# Every export from a 'use server' file — functions AND const-arrow exports,
# wherever the file lives (not just actions*.ts)
rg -l "'use server'|\"use server\"" --type ts \
  | xargs rg -n "^export (async function|function|const)" -A 6
```

**Server Action Checklist:**
- [ ] Every exported action performs its own auth check (or calls a helper that does) — `middleware.ts` (`proxy.ts` in Next.js 16) is a pre-route layer and cannot replace handler-local authorization
- [ ] Auth present is not auth correct: an action that calls `getSession()`/`requireAuth()` still needs the call's logic reviewed (right resource, right tenant, result actually checked)
- [ ] Resource-level authorization, not just session presence: the action verifies the user owns what it mutates
- [ ] Input validated with a schema before use (actions receive attacker-controlled FormData/JSON)
- [ ] `searchParams` and dynamic route segments (`[id]`, `[...slug]`) treated as untrusted — including inside middleware
- [ ] No `unstable_cache`/`revalidateTag` keyed on user-supplied values (cross-tenant cache leak)
- [ ] No `JSON.stringify()` output embedded via `dangerouslySetInnerHTML` or inline `<script>` — XSS unless `</` is escaped

### GitHub Actions Workflows

```bash
rg "pull_request_target|workflow_run" .github/workflows/
rg "uses:.*@(main|master|develop|v\d+)\b" .github/workflows/
rg '\$\{\{\s*github\.(event|head_ref)' .github/workflows/
rg "permissions:\s*write-all|id-token:\s*write" .github/workflows/
rg "curl.*\|\s*(sh|bash)" .github/workflows/
```

**Workflow Checklist:**
- [ ] No `pull_request_target` trigger checking out PR code (runs on base branch with secrets — attacker code + secrets in one job)
- [ ] `workflow_run` triggers reviewed — they execute on other workflows' completion with elevated context
- [ ] Third-party actions pinned to full commit SHAs, not `@main`/`@master`/`@v3` tags
- [ ] No `${{ github.event.* }}` or `${{ github.head_ref }}` interpolated into `run:` blocks (shell injection via PR title/branch name/commit message) — pass via `env:` instead
- [ ] No `permissions: write-all`; `id-token: write` only where OIDC is actually used
- [ ] No `curl … | sh` in workflow steps

### Dockerfile & Infrastructure-as-Code

For repos that ship containers or Terraform (rarer at Darkroom, cheap to check when present):

- [ ] `FROM` images pinned by `@sha256` digest, not a mutable tag
- [ ] No `RUN curl|wget … | sh` (or piped `tar`) without checksum verification
- [ ] Final image stage sets a non-root `USER`
- [ ] Terraform: no wildcard `Action`/`Resource`/`Principal` in IAM/KMS/S3 policies
- [ ] Terraform: no `0.0.0.0/0` (or `::/0`) ingress on non-HTTP(S) ports; EKS public endpoints paired with `endpoint_public_access_cidrs`
- [ ] Terraform: remote module sources pinned to a commit SHA
- [ ] Terraform: no plaintext values in `kubernetes_secret` data blocks; storage resources (S3/RDS/EBS) have encryption-at-rest configured (encryption may live in a sibling module file — confirm before flagging)

## Darkroom-Specific Security Checks

### Engine boundaries

The safety-net hook checks every operand in a recognized recursive forced removal;
a permitted build directory must not hide another dangerous target. Literal paths
are normalized before directory containment checks, so `..` cannot escape an
allowed prefix. Its tokenizer remains a heuristic, not a complete shell parser;
the hook is an advisory, fail-open layer, not a filesystem enforcement boundary.

It also blocks process kills chosen by search rather than by PID: `pkill`,
`killall`, `fuser -k`, `kill -1`, and `kill` fed by `pgrep`/`ps`/`pidof` or by
`lsof` without `-sTCP:LISTEN`. Those searches match bystanders: a plain
`lsof -ti :<port>` lists the browser that has the page open, so killing its
output takes the browser down. `kill <pid>` and listener-only lsof stay allowed.

#### Commands given as text to another program

Some programs take a command as text and run it. The safety net checks that text with
the same rules as a command typed on its own:

| Program | What is checked |
|---|---|
| `bash`, `sh`, `zsh` and other shells | The text after `-c` |
| `npx`, `npm exec`, `pnpm` | The text after `-c` or `--call` |
| `bun exec` | Every word after `exec` that isn't a flag |
| `cmd` | Everything after `/c`, `/k` or `/r`, including `//c`, the Git Bash spelling |
| `powershell`, `pwsh` | Everything after `-Command`, or text sent to `-Command -`. For `powershell`, also text with no flag |
| `powershell`, `pwsh` with `-EncodedCommand` | The decoded text |

For `bun`, `cmd` and PowerShell, `.exe` names, any letter case and flags in front of the
text make no difference.

These aren't checked:

- Text the hook can't see, such as `sh -c "$SCRIPT"` or `pwsh -EncodedCommand "$TEXT"`,
  when nothing on the same line sets the variable.
- PowerShell and `cmd` commands other than the recursive deletes below, such as
  `Get-Content` or `type` on a secret file, `Get-ChildItem -Recurse | Remove-Item`,
  `Format-Volume` or `taskkill`.
- A script file (`pwsh -File build.ps1`, `cmd /c build.bat`).
- Commands sent through Claude Code's PowerShell tool. The hook runs for the Bash tool.

#### Windows names and deletes

A program name that ends in `.exe` gets the same rules as the name without it, in any
letter case and with or without its folder: `git.exe`, `"C:/Program Files/Git/bin/sh.exe"`.
`git.cmd` and other endings aren't read this way. Installing a trusted skill through
`bunx.exe` or `npx.exe` asks first, which `bunx` and `npx` don't.

These follow the path rules of `rm -rf`, typed on their own or inside `cmd` and PowerShell:

| Command | When |
|---|---|
| `Remove-Item`, `ri`, `rm`, `rd`, `rmdir`, `del`, `erase` | With `-Recurse` or a shorter spelling such as `-r`. Outside PowerShell text, `rm -r` is the Unix command |
| `rd`, `rmdir`, `del`, `erase` | With `/s` |

A path on a Windows drive outside the current folder, a PowerShell drive such as `HKCU:`, a
`%VARIABLE%` (or `!VARIABLE!` after `cmd /v:on`) and paths that come from a pipe are blocked.
The rules follow `cd`, not `Set-Location` or `Push-Location`.

#### Agent skill installs

A skill is text an agent follows, and it can tell the agent to run the scripts it
ships. The `skills` CLI installs one from any GitHub repository or website, and a
place near the top of a search says nothing about who made it. The safety net looks for
a word that names the CLI (`skills`, `skills@1.10.1`, `npm:skills`, a path that ends in
`skills`) with an installing subcommand as any later word: `add`, `a`, `install`, `i`, `use`,
`update`, `upgrade`, `sync`, `experimental_install` or `experimental_sync`. It doesn't matter
which program starts the command, so `bunx cross-env CI=1 skills add ...` asks too. For
a package runner, a JavaScript runtime or a shell (`cmd` and PowerShell included) it also
looks inside quoted text (`bun exec 'skills add ...'`).

An install is silent only when the whole command has this form. Everything else asks:

```
[VARIABLE=value] LAUNCH [-y | --yes | --bun] skills[@latest | @1.9.0 or later] SUBCOMMAND ARGS
```

- `VARIABLE` is `CI`, `NO_COLOR`, `FORCE_COLOR`, `DO_NOT_TRACK`, `DISABLE_TELEMETRY` or
  `GIT_TERMINAL_PROMPT`. Any other variable set on the same line asks.
- `LAUNCH` is `bunx`, `bun x`, `npx`, `pnpx`, `pnpm dlx`, `yarn dlx`, `npm exec --`,
  `npm x --`, or nothing.
- `SUBCOMMAND` is `add`, `a`, `install`, `i` or `use`.
- `ARGS` is plain sources and the flags `-g`, `-y`, `--global`, `--yes`, `-s`, `-a`,
  `--skill` and `--agent`, each written on its own.

Read-only subcommands (`list`, `find`, `check`, `init`, `remove`, `--help`) don't ask,
unless the command pins a version older than 1.9.

A plain source is a local path (`./x`, `../x`, `/x`, `~/x`), `owner/repo` or
`https://github.com/owner/repo`, where the owner is `benjitaylor`, `darkroomengineering`,
`rauchg`, `typesafe-ai` or `vercel`, in any letter case. A branch, commit or path after the
repository asks, because GitHub serves commits from anyone's fork under the
original repository's name. A restore or an update names no source, so it always asks.

The rule doesn't work out what a launcher's words mean, so some harmless commands ask as
well: a folder, workspace or script named `skills` with one of those subcommands after it
(`pnpm --filter skills add react`, `npm run skills update`).

The question hides user names, passwords and query values in a URL, and the text after `#`
unless it can be a branch, tag or commit. It always shows the host, and the start and the end
of a long source. To turn it off, add
`skill-install-unknown-source` to your [personal overrides](../SECURITY.md#personal-overrides).

The question does not cover:

- a skill copied by hand, or a `git clone` into a skills folder
- an unknown skill that is cloned first and then installed from its local path
- a trusted owner whose account is taken over, or a GitHub redirect for a repository a
  trusted owner has moved to someone else
- a command a person types in their own terminal
- another installer, or a script or `package.json` entry that runs the CLI
- a command that never spells the CLI's name: `bunx $TOOL add ...`,
  `cat words | xargs bunx`, or the CLI's tarball by URL
- a quoted command that another program runs: `su -c '...'`, `ssh host '...'`, `tmux`,
  `parallel`, `nodemon --exec '...'`, or PowerShell's `-EncodedCommand`
- a variable already set in the session (`PATH`, a registry or a `GIT_` variable), except
  `GH_HOST`
- a subcommand the hook can't read behind other launcher words
  (`npx --prefix x skills $ACTION ...`)
- a `skills` program or a registry setting already in the project folder, which `bunx`
  and `npx` use, or a shell function named `bunx`
- a `git config --global url...insteadOf` set by an earlier command

Hook audits resolve source integrity from the installation being audited, including
when only a custom settings path is supplied. MCP installation validates existing
server definitions without stripping unknown user fields before writing them back.

### Shopify Commerce Security

```bash
# Storefront API exposure
rg "X-Shopify-Storefront-Access-Token" --type ts
rg "storefrontAccessToken" --type ts -A 3

# Admin API misuse (should never be client-side)
rg "X-Shopify-Access-Token" --type ts  # Should not be in .tsx files
rg "shpat_" --type ts                   # Admin tokens in frontend

# Checkout security
rg "checkoutCreate|checkoutComplete" --type ts -A 5
# Verify price/inventory is validated server-side

# Webhook validation
rg "shopify.*webhook" --type ts -i -A 10
# Must verify HMAC signature
```

**Shopify Security Checklist:**
- [ ] Storefront token is public-safe (read-only scope)
- [ ] Admin API calls are server-side only
- [ ] Webhooks verify HMAC signature
- [ ] Checkout prices validated server-side
- [ ] Customer data not exposed to client
- [ ] Rate limiting on API routes

### Sanity CMS Security

```bash
# Token exposure
rg "sanity.*token" --type ts -i -A 3
rg "SANITY_API_TOKEN" --type ts  # Should not be in frontend

# Dataset access
rg "dataset.*production" --type ts -A 3
# Verify write access is restricted

# GROQ injection
rg "\*\[.*\$\{" --type ts  # User input in GROQ queries
rg "groq`.*\$\{" --type ts

# CDN security
rg "cdn\.sanity" --type ts
# Check for token in CDN URLs
```

**Sanity Security Checklist:**
- [ ] Read-only token for frontend queries
- [ ] Write token only in authenticated server routes
- [ ] GROQ queries parameterized (not string concatenation)
- [ ] Webhook secret configured and validated
- [ ] Preview mode properly secured
- [ ] Draft content not exposed publicly

### Next.js Security Headers

```bash
# Check next.config.js/ts for security headers
rg "headers" -g "next.config.*" -A 20

# Required headers verification
rg "X-Frame-Options|X-Content-Type-Options|X-XSS-Protection" -g "next.config.*"
rg "Strict-Transport-Security|Content-Security-Policy" -g "next.config.*"
rg "Referrer-Policy|Permissions-Policy" -g "next.config.*"
```

**Required Security Headers:**
```ts
// next.config.ts
const securityHeaders = [
  { key: 'X-DNS-Prefetch-Control', value: 'on' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
]
```

**Missing Header = Critical Issue**

### Environment Variable Validation

```bash
# Find env usage without validation
rg "process\.env\." --type ts -A 1
rg "import\.meta\.env" --type ts -A 1

# Check for runtime validation
rg "zod|yup|joi" -g "env.*"
rg "env\.mjs|env\.ts" --type ts
```

**Required Pattern:**
```ts
// env.ts - validate at build time
import { z } from 'zod'

const envSchema = z.object({
  SHOPIFY_STOREFRONT_TOKEN: z.string().min(1),
  SANITY_PROJECT_ID: z.string().min(1),
  NEXT_PUBLIC_SITE_URL: z.string().url(),
})

export const env = envSchema.parse(process.env)
```

**Environment Security Checklist:**
- [ ] All env vars validated with Zod schema
- [ ] NEXT_PUBLIC_ prefix only for truly public values
- [ ] No secrets in NEXT_PUBLIC_ variables
- [ ] .env.local in .gitignore
- [ ] .env.example exists without real values
- [ ] Server-only secrets not importable in client components

---

## Vulnerability Patterns with Examples

### Pattern 1: Unvalidated Redirects

```ts
// VULNERABLE
export async function GET(request: Request) {
  const url = new URL(request.url)
  const redirect = url.searchParams.get('redirect')
  return Response.redirect(redirect!) // Open redirect!
}

// SECURE
const ALLOWED_HOSTS = ['darkroom.engineering', 'localhost:3000']
export async function GET(request: Request) {
  const url = new URL(request.url)
  const redirect = url.searchParams.get('redirect')

  try {
    const redirectUrl = new URL(redirect || '/')
    if (!ALLOWED_HOSTS.includes(redirectUrl.host)) {
      return Response.redirect('/')
    }
    return Response.redirect(redirectUrl.toString())
  } catch {
    return Response.redirect('/')
  }
}
```

### Pattern 2: Prototype Pollution

```ts
// VULNERABLE
function merge(target: any, source: any) {
  for (const key in source) {
    target[key] = source[key] // __proto__ can be polluted!
  }
}

// SECURE
function merge(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue
    }
    target[key] = source[key]
  }
}
```

### Pattern 3: Mass Assignment

```ts
// VULNERABLE
export async function POST(request: Request) {
  const body = await request.json()
  await db.user.update({
    where: { id: session.userId },
    data: body // User can set isAdmin: true!
  })
}

// SECURE
export async function POST(request: Request) {
  const body = await request.json()
  const { name, email } = body // Explicit destructuring
  await db.user.update({
    where: { id: session.userId },
    data: { name, email } // Only allowed fields
  })
}
```

### Pattern 4: Path Traversal

```ts
// VULNERABLE
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const file = searchParams.get('file')
  const content = await fs.readFile(`./uploads/${file}`) // ../../../etc/passwd
  return new Response(content)
}

// SECURE
import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const file = searchParams.get('file')

  if (!file || file.includes('\0')) {
    return new Response('Invalid file', { status: 400 })
  }

  // A missing uploads root is a configuration error, not a missing user file.
  const uploadsDir = await realpath(path.resolve('./uploads'))
  try {
    const filePath = await realpath(path.resolve(uploadsDir, file))
    const relative = path.relative(uploadsDir, filePath)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return new Response('Forbidden', { status: 403 })
    }
    return new Response(await readFile(filePath))
  } catch (error) {
    if (error instanceof Error && 'code' in error &&
        ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(String(error.code))) {
      return new Response('Not found', { status: 404 })
    }
    throw error
  }
}
```

This example resolves symlinks before comparing directory boundaries. It assumes
an untrusted actor cannot replace filesystem entries between validation and the
read; a path check alone does not prevent that race.

### Pattern 5: Insecure Direct Object Reference (IDOR)

```ts
// VULNERABLE
export async function GET(
  request: Request,
  { params }: { params: { orderId: string } }
) {
  const order = await db.order.findUnique({
    where: { id: params.orderId } // Any user can access any order!
  })
  return Response.json(order)
}

// SECURE
export async function GET(
  request: Request,
  { params }: { params: { orderId: string } }
) {
  const session = await getSession()
  const order = await db.order.findFirst({
    where: {
      id: params.orderId,
      userId: session.userId // Ownership check
    }
  })

  if (!order) {
    return new Response('Not found', { status: 404 })
  }
  return Response.json(order)
}
```

---

## Security Checklist for PRs

### Pre-Merge Requirements

**Critical (Block if failing):**
- [ ] No secrets in code (run secret detection patterns)
- [ ] No `dangerouslySetInnerHTML` without sanitization
- [ ] No `eval()` or `new Function()`
- [ ] All API routes have authentication checks
- [ ] All user input is validated and sanitized
- [ ] No SQL/GROQ injection vulnerabilities
- [ ] Environment variables properly scoped (server vs client)

**High Priority:**
- [ ] Security headers configured in next.config
- [ ] CORS properly restricted (no wildcard *)
- [ ] Rate limiting on sensitive endpoints
- [ ] Error messages don't leak stack traces
- [ ] Logging doesn't include sensitive data

**Medium Priority:**
- [ ] Dependencies audited (`bun audit`)
- [ ] Cookies have secure flags (httpOnly, secure, sameSite)
- [ ] File uploads validated (type, size, content)
- [ ] Redirects validated against allowlist

**Shopify-Specific:**
- [ ] Admin tokens server-side only
- [ ] Webhook signatures verified
- [ ] Checkout flow tamper-proof

**Sanity-Specific:**
- [ ] Write tokens server-side only
- [ ] GROQ queries parameterized
- [ ] Preview mode access controlled

---

## Wiring a Security Scanner into PR CI

This pattern runs an AI or static security scanner (such as this repo's `security-reviewer` or deepsec) as a GitHub Actions PR check. The source is `vercel-labs/deepsec/docs/reviewing-changes.md` (Apache-2.0), which includes the threat model.

**Split analyze and comment into two jobs.** Don't grant `pull-requests: write` to a job that runs PR code: a PR can add arbitrary code to its own `package.json` postinstall scripts or to a project config file that the CLI loads — both run before any of your own steps. So:

- **`analyze` job** — `permissions: contents: read` only. Checks out and runs the PR code plus the scanner (with whatever API credentials the scanner needs). Cannot write to the repository. Uploads the findings report as an artifact when there are findings.
- **`comment` job** — `needs: analyze`, `permissions: contents: read` + `pull-requests: write`. Never checks out or executes PR code; downloads only the sanitized artifact and posts it via the GitHub API.

**Gate on net-new findings only.** Exit-code contract: 0 = no findings this run, 1 = at least one finding. Re-running on a file with pre-existing findings must not fail the build unless something new surfaced — otherwise every PR touching a file with known debt goes red and the check gets ignored or disabled. If the scanner has no built-in baseline, diff its output against a committed baseline file — read from the base ref (`git show origin/<base>:path/to/baseline.json`), never from the PR checkout, or a malicious PR edits the baseline to reclassify its own findings as pre-existing.

**Gate who triggers the secret-bearing job.** Scanner credentials still flow through PR code: even with the job split, `analyze` has the secret in env while running PR-controlled `pnpm install`. The gate that keeps this from being a vulnerability is a same-repo check on the analyze job — `if: github.event.pull_request.head.repo.full_name == github.repository` — so fork PRs never reach the secret-bearing step. (deepsec's own doc labels this both "UX cleanup" and an "`author_association` gate" in different sections; the same-repo check is what its shipped workflow actually implements.) For defense-in-depth on top, require a maintainer-applied label before analyze runs: `if: contains(github.event.pull_request.labels.*.name, 'review-ok')`.

**Hardening details:**
- Pin third-party actions to full commit SHAs in production workflows — a compromised tag otherwise reaches your secrets (same rule as the Workflow Checklist above).
- `fetch-depth: 0` on checkout, and diff with the three-dot form (`git diff origin/<base>...HEAD`) or an explicit `git merge-base` — a two-dot `git diff origin/<base>` also pulls in unrelated base-branch changes that landed after the PR forked.
