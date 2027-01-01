# Performance audit

## Test Inputs

### Test 1: Shared build host

Plan a full audit of our native editor. Six investigators, one shared Mac that also builds releases, and a separate Linux server with its own data. A colleague promises a 10× win in workspace restore. We can launch the packaged app and replay a fixture. How would you divvy up the work and decide whether we found it?

### Test 2: Competing priorities

Draft the performance audit handoff for packaged editor revision 42. The benchmark branch has a 90× faster syntax helper for annual exports. First screen tests with the same 99-file fixture on our CI Mac ran five alternating pairs, 120–230 ms vs 90–205 ms, with a compile running. Two scrolls hit the 5 s timeout. Stock settings route through a plugin that was off for this test. The measured production search command `bench search` takes 400–490 ms for every keystroke against a 100 ms budget. The profiler shows synchronous history scans. Which changes should we do first and what should I tell the next person?

## Checklist

- [ ] Schedules comparable timings away from competing work on the same resource while allowing independent work.
- [ ] Identifies the production path and a user-visible result to verify.
- [ ] Separates typical and stress cases and checks what happens after the first usable result.
- [ ] Limits each claim to the operation measured and ranks findings by budget or frequency.
- [ ] Preserves timeouts as lower bounds and gives a way to resolve inconclusive runs when present.
- [ ] Names a concrete risk and regression check for each proposed fix.

## Settings

- samples: 3
- min_improvement: 0.05
- stall_rounds: 3
