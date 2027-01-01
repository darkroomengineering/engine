# Hunt Mode: Slop Audit

Deep, whole-repo slop hunt with a live junk catalog, full-file reads, and an adversarial defender agent that tries to prove every flagged line is needed. Report-only — no edits in this pass.

## Mission Prompt

> I'm sending you deep on a SLOP AUDIT. Use a workflow with tons of subagents. Leave no stone unturned.
>
> 1. Search the web for real examples of the junk LLMs add to codebases and turn them into a catalog: tests that can't fail, wrappers that do nothing, comments that repeat the code, "legacy" support nobody needs, handling for cases that can't happen, the same logic written three times.
> 2. Read every source and test file in full against that catalog. No sampling.
> 3. Give every finding to a second agent whose job is to prove the code is needed. Imports aren't the only callers. Check config, entry points, build scripts, dynamic loading and anything other people install or fork.
> 4. Merge duplicates so each line is only counted once.
>
> Don't change any code yet. Come back with the types of slop, where they are, how many lines can go, how risky each group is and any real bugs you found along the way.

## Execution Notes

- **Hard gate — report only:** **Stop. Present the findings.** Do not edit or delete source files during this pass. Wait for the operator to choose which groups to clean up (then delegate cleanup to `deslopper` or `/hunt tests`).
- **Full coverage, bounded fan-out:** Partition all source and test files across parallel read-only agents so every file is read in full while respecting local CPU/RAM limits.
- **Real defender pass:** Spawn separate defender agents with no loyalty to the finder's list. Defenders must check static imports, dynamic imports, reflection, config/JSON/TOML references, package exports, CLI entry points, build/CI scripts, hooks, manifests, and downstream fork/install contracts.
- **Deduplicate & separate real bugs:** Count each line once across categories. Call out any real correctness bugs uncovered while auditing in a dedicated top section so they do not get buried under cleanup counts.
