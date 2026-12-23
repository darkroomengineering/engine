# Darkroom Engineering Standards

> Darkroom-specific stack defaults, coding standards, stealth mode, and team knowledge routing. Loaded when the `--darkroom` layer is enabled.

## Tech Stack

These defaults apply to Darkroom web clients. A project's config and lockfile win; departures in new work say why in the PR. Tooling and non-web repositories, Engine included, inherit only Bun and TypeScript unless their profiles say otherwise. Framework details live in `profiles/`.

In a repository whose `AGENTS.md` names Nulla, follow Nulla's `README.md` instead of this section, External Libraries, and the Laziness Ladder's preference for less code: code volume is not a cost there. Every other section still applies.

### Core

- **TypeScript:** strict mode.
- **Next.js 16+:** App Router only.
- **React 19+:** Server Components by default; Client Components only when needed.
- **Tailwind CSS v4:** use CSS Modules for complex components.
- **Bun:** `bun lint` and `bun fmt`, not Biome/ESLint/Prettier. A repo with a `biome.json` keeps Biome.
- **React Compiler:** on.

### Animation & Graphics

- **Lenis:** smooth scroll.
- **GSAP:** complex animations.
- **Tempus:** RAF management.
- **Hamo:** performance hooks.

### Package Manager: Bun Only

`bun add`, `bun run`, `bunx`, `bunx tsc --noEmit`; never `npm`, `pnpm`, `yarn`, or `npx`, except `npx expo ...` and the pinned probes `npx react-doctor` and `npx deslop`. Switching package managers mid-session causes lockfile drift.

## Coding Standards

### TypeScript

- No `any`; use `unknown` and narrow it.
- Prefer `interface` over `type` for objects.

### Web: React

- With React Compiler, do not use `useMemo`, `useCallback`, or `React.memo`.
- Use `useRef` for object instantiation to prevent infinite loops.

### Performance

- Eliminate waterfalls with `Promise.all` for independent fetches.
- Avoid barrel imports; import directly.
- Dynamically import heavy components.
- Use `React.cache()` for server-side deduplication.
- Native iOS/macOS animation: springs, built-in animatable modifiers, no timer-driven motion; full bar in `rules/swift-animation.md`.

### Web: Accessibility

- Images require `alt` text.
- Icon-only buttons require `aria-label`.
- Inputs require `<label>` or `aria-label`.
- Use semantic elements, never `<div onClick>`.
- Touch targets: min 44x44px.
- Color contrast: min 4.5:1.

### Web: UI

- Use `h-svh`, not `h-screen`.
- Never block paste in inputs.
- Animate only compositor properties: `transform` and `opacity`.
- Interaction feedback: maximum 200ms.
- Honor `prefers-reduced-motion`.

## Stealth Mode

Git history, PRs, and descriptions contain no AI fingerprints:

- No `Co-Authored-By` naming Claude, Anthropic, or any AI.
- No "Generated with Claude Code" or equivalent.
- No robot emoji, "AI-assisted," or "automated by" language.
- No AI badges in PR descriptions; see `rules/git.md` for the PR template.
- Commit messages contain only the conventional message.

## Darkroom Review Additions

In addition to Core P0/P1 review findings, treat touched code that breaks the Performance, Accessibility, or React standards above (waterfalls, barrel imports, missing `alt`/labels, `<div onClick>`, sub-44x44px targets, manual memoization) as P1, and skip formatting or anything the linter catches.

## Knowledge Routing

| Situation | Destination |
|---|---|
| Personal workflow preference | auto-memory: `user` or `feedback` |
| Active project state, deadline, blocker | auto-memory: `project` |
| External-system pointer or URL | auto-memory: `reference` |
| Team decision, convention, library gotcha, incident postmortem | team-knowledge repo via `/share-learning` |

If another team member's agent benefits, use the team-knowledge repo; otherwise use auto-memory. Matching notes surface before Bash and Edit calls; `docs/knowledge-system.md` has the read and post commands.
