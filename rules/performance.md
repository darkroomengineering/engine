---
paths:
  - "**/*.tsx"
  - "**/*.jsx"
  - "**/components/**/*.ts"
  - "**/hooks/**/*.ts"
  - "**/webgl/**/*.ts"
  - "**/api/**/*.ts"
  - "**/routes/**/*.ts"
  - "**/server/**/*.ts"
  - "**/server.ts"
---

# Performance

> Waterfalls, barrels, dynamic imports, and `React.cache` are in `AGENTS.md`. This file holds the forms, thresholds, frame-loop, and Bun backend hot-path rules. Implementation reference (resource hints, images, fonts, cache headers, DOM, third-party, CLS debugging): `~/.claude/docs/performance-reference.md` — read it when doing that work.

In non-React or zero-framework projects, skip React-specific guidance below and keep the platform-universal frame-loop, DOM, media, and budget rules (plus the Bun backend section when running on Bun).

## Forms

- **Dynamic import:** plain `import()` inside an event handler for true on-demand. Never static-import heavy libs (animation engines, analytics, rich editors) into the initial bundle.
- **Direct imports:** a path import (`lucide-react/dist/esm/icons/check`).
- **Inline JSX literals (when React Compiler is enabled):** `<Button style={{ color: 'red' }} onClick={() => doThing()} />` does not cause referential-identity re-renders. Under React Compiler, do not extract them into `useMemo` / `useCallback`.

## Streaming

Avoid streaming when layout depends on data dimensions, for above-fold SEO content, for fast queries (< 50 ms), or where layout shifts are unacceptable.

## Client-side data and re-renders

- **Deduplicate window listeners.** One `scroll`/`resize` listener with a callback registry (Map keyed by subscriber id), not one listener per hook instance.
- **Extract expensive work into the child that needs it.** Computation above an early `return` runs on every render of the parent; in a child it is skipped entirely.
- **Narrow effect dependencies.** Depend on `user.id`, not `user`; derive booleans for thresholds (`const isMobile = width < 768`, then depend on `isMobile`).
- **Wrap non-urgent updates in `startTransition`**, e.g. `onScroll={() => startTransition(() => setScrollY(window.scrollY))}`, so scroll state cannot block urgent renders.
- **Stable subscriptions.** Store the latest handler in a ref (`handlerRef.current = handler` in an effect) and subscribe once with a wrapper that calls `handlerRef.current(e)`; the subscription effect then depends only on the event type.

## Frame loops (rAF, scroll/animation callbacks, pointer handlers)

- **No layout reads inside a per-frame callback.** `getBoundingClientRect`, `clientWidth`, `offsetHeight`, `scrollTop` after a style write force a synchronous layout, once per read, before the frame can paint. It hides on an M-series laptop and stutters on Intel Macs, 4K externals, and low-end devices. Measure once outside the loop and cache with `ResizeObserver` or equivalent. Rects that truly change every frame (sticky or transformed elements) derive from scroll progress plus the cached initial rect. A comment saying a read "can't be avoided" is a claim to test against the stylesheet, not a waiver; if it survives that test, batch every read before any write so there is at most one forced layout.
- **Per-frame CSS custom property writes are not free.** `el.style.setProperty("--x", v)` invalidates style on the element and every descendant that consumes the variable, every frame; geometry-affecting consumers reflow too. Prefer `transform` and `opacity` via direct style writes or Web Animations. When a variable is the right tool: quantize to the precision the CSS needs (whole pixels, or the step count a `clamp` resolves to), skip the write when the rounded value is unchanged, scope the variable to the smallest element that needs it, and never layer a CSS `transition` on a per-frame write.
- **Write `style.transform` / `style.opacity` on the moving node**, not a custom property that only feeds one of them. A variable read by `top`, `left`, `width`, `height`, `padding`, `font-size`, or `line-height` is a layout write every frame.
- **Budget 8ms per frame**, the 120Hz figure, not 16.7ms.
- **No `setState` per frame.** A rAF, `pointermove`, or scroll handler that sets component state re-renders every frame; write the node's style through a ref, or hand the animation to Web Animations or your animation library.
- **Motion that plays while the page is busy** (navigation, hydration, fetching) runs as CSS transitions or Web Animations of `transform`/`opacity`, which the compositor keeps running; a rAF or JS-driven tween stalls with the main thread.
- **Animate a shadow with `filter: drop-shadow()`**, not `box-shadow`, and keep any animated `blur()` under 20px (Safari degrades first).
- **Gate infinite CSS animations and per-frame writes on visibility** (IntersectionObserver). Opacity 0 does not stop the work, and `::after` animations run on the main thread.
- **No `toDataURL()` images on `style` or custom properties.** The string is inherited and carried through every style recalculation under that element. Ship a static asset, or use a blob URL if it must be dynamic.
- **Review rule:** before approving a perf or motion PR, grep the frame loops for layout reads and custom-property writes.

## Bun backend hot paths

- **Compile static and direct routes onto `Bun.serve({ routes })` without bypassing guards.** Let Bun's native router match static paths and direct handlers while keeping every required auth, rate-limit, and input-validation guard attached to protected routes.
- **Reuse prebaked `Headers` and stateless compiled validators.** Construct static header templates, stateless `RegExp` instances (avoid sharing stateful `/g` or `/y` regexes across requests), and runtime schemas at module load, never per request inside a handler.
- **Prefer Bun-native primitives over userland packages.** Use `Bun.file()`, `Bun.CryptoHasher`, `Bun.sql`, `Bun.password`, and native compression instead of slower userland equivalents.
- **Keep request handlers non-blocking and parallel.** Avoid blocking `*Sync` I/O on the request path, run independent async calls concurrently instead of sequential `await`s, and keep `await` out of hot loops (batch or bound concurrency).
- **Export app instances without `.listen()`.** Keep server startup in the entry file so `bun test` exercises routes in-process via `app.fetch(new Request(...))` without port collisions.

## Also enforce (details in the reference doc)

- Explicit `width`/`height` (or `aspect-ratio`) on every `img`/`video`/`iframe`;
  reserve space for dynamic content. CLS target < 0.1.
- LCP image: `fetchPriority="high"` + `loading="eager"`; below-fold media lazy. Format priority AVIF > WebP > JPEG/PNG.
- Fonts: woff2, `font-display: swap` with fallback metrics (`size-adjust`,
  `ascent-override`), variable fonts, subset, self-host.
- `preconnect` critical third-party origins; `preload` the critical font and LCP
  image.
- Static assets `Cache-Control: public, max-age=31536000, immutable`.
- Passive `touchstart`/`wheel` listeners; batch DOM reads before writes;
  `content-visibility: auto` for long offscreen sections.
- Third-party JS < 200 KB total; heavy embeds behind a facade. Page budgets:
  JS < 300 KB, CSS < 100 KB, fonts < 100 KB, above-fold images < 500 KB.
