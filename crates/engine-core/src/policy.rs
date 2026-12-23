//! Correctness-critical decision kernels mirroring the formal Rattle
//! specifications under `rattle/`. Keep signatures and total decision tables
//! 1:1 with `rattle/src/lib.rt` so compiled replay and Rust unit tests verify
//! identical behavior on every input tuple.

/// Hook dispatcher outcome class (matches `rattle/src/lib.rt::dispatch_outcome`).
///
/// Encoding (for Rattle scalar replay):
/// - `0` = Allow
/// - `1` = ContextOrNotice
/// - `2` = Ask
/// - `3` = Block
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchOutcome {
    Allow = 0,
    ContextOrNotice = 1,
    Ask = 2,
    Block = 3,
}

/// Total decision function for hook dispatch aggregation.
///
/// Invariants (proved in `rattle/src/lib.rt`):
/// 1. Any explicit block or fail-closed error/timeout ALWAYS returns `Block`.
/// 2. An advisory error/timeout never elevates to `Block`.
/// 3. Without a block, any `ask` returns `Ask`.
/// 4. Without a block or `ask`, any `context` or `notice` returns `ContextOrNotice`.
/// 5. Otherwise `Allow`.
#[inline]
pub const fn dispatch_outcome(
    blocked: bool,
    fail_closed_errored: bool,
    has_ask: bool,
    has_context: bool,
    has_notice: bool,
) -> DispatchOutcome {
    if blocked || fail_closed_errored {
        DispatchOutcome::Block
    } else if has_ask {
        DispatchOutcome::Ask
    } else if has_context || has_notice {
        DispatchOutcome::ContextOrNotice
    } else {
        DispatchOutcome::Allow
    }
}

/// Total decision function for safety-net rule verdict & override precedence
/// (matches `rattle/src/lib.rt::safety_net_decision`).
///
/// Encoding:
/// - `0` = Allow
/// - `1` = Ask
/// - `2` = Block
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SafetyDecision {
    Allow = 0,
    Ask = 1,
    Block = 2,
}

/// Decide the final action for a command given rule severity and allow-list state.
///
/// Invariants (proved in `rattle/src/lib.rt`):
/// 1. Unparseable / fail-closed internal error ALWAYS blocks, even when overridden.
/// 2. Hard-block rules (never overridable) ALWAYS block.
/// 3. Overridable block rules allow ONLY when `override_matched` is true.
/// 4. Ask rules downgrade to allow when `override_matched` is true, else `Ask`.
/// 5. Clean commands return `Allow`.
#[inline]
pub const fn safety_net_decision(
    internal_error: bool,
    hard_block: bool,
    soft_block: bool,
    needs_ask: bool,
    override_matched: bool,
) -> SafetyDecision {
    if internal_error || hard_block {
        SafetyDecision::Block
    } else if soft_block {
        if override_matched {
            SafetyDecision::Allow
        } else {
            SafetyDecision::Block
        }
    } else if needs_ask {
        if override_matched {
            SafetyDecision::Allow
        } else {
            SafetyDecision::Ask
        }
    } else {
        SafetyDecision::Allow
    }
}

/// Total decision function for freeze-guard boundary enforcement
/// (matches `rattle/src/lib.rt::freeze_allows`).
///
/// Invariants (proved in `rattle/src/lib.rt`):
/// 1. No active freeze root -> allow.
/// 2. Foreign session (both session IDs known and different) -> allow.
/// 3. Exact match with root OR strict child under root (separator-delimited) -> allow.
/// 4. Sibling prefix match without separator (e.g. `/repo/src-extra` vs `/repo/src`) -> deny.
#[inline]
pub const fn freeze_allows(
    has_root: bool,
    session_mismatch: bool,
    exact_match: bool,
    strict_descendant: bool,
) -> bool {
    if !has_root || session_mismatch {
        true
    } else {
        exact_match || strict_descendant
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exhaustive_dispatch_outcome_invariants() {
        for b in [false, true] {
            for f in [false, true] {
                for a in [false, true] {
                    for c in [false, true] {
                        for n in [false, true] {
                            let res = dispatch_outcome(b, f, a, c, n);
                            if b || f {
                                assert_eq!(res, DispatchOutcome::Block);
                            } else if a {
                                assert_eq!(res, DispatchOutcome::Ask);
                            } else if c || n {
                                assert_eq!(res, DispatchOutcome::ContextOrNotice);
                            } else {
                                assert_eq!(res, DispatchOutcome::Allow);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn exhaustive_safety_net_invariants() {
        for ie in [false, true] {
            for hb in [false, true] {
                for sb in [false, true] {
                    for ask in [false, true] {
                        for ov in [false, true] {
                            let res = safety_net_decision(ie, hb, sb, ask, ov);
                            if ie || hb {
                                assert_eq!(res, SafetyDecision::Block);
                            } else if sb && !ov {
                                assert_eq!(res, SafetyDecision::Block);
                            } else if sb && ov {
                                assert_eq!(res, SafetyDecision::Allow);
                            } else if ask && !ov {
                                assert_eq!(res, SafetyDecision::Ask);
                            } else {
                                assert_eq!(res, SafetyDecision::Allow);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn exhaustive_freeze_invariants() {
        for hr in [false, true] {
            for sm in [false, true] {
                for em in [false, true] {
                    for sd in [false, true] {
                        let allowed = freeze_allows(hr, sm, em, sd);
                        if !hr || sm {
                            assert!(allowed);
                        } else {
                            assert_eq!(allowed, em || sd);
                        }
                    }
                }
            }
        }
    }
}
