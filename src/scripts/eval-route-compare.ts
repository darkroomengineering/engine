#!/usr/bin/env bun
import { compareScenario } from "../lib/eval-route-compare.ts";
import { routeExample } from "../lib/eval-route-example.ts";
import { scenarios } from "../lib/eval-route-scenarios.ts";

// Offline replay of the synthetic routing scenarios. No provider, network or settings file.
// Exit 0: every scenario completed. Exit 1: a trial broke a rule or paused for reconciliation.

if (import.meta.main) {
  const [cmd, ...extra] = process.argv.slice(2);
  if (extra.length || (cmd !== "--compare" && cmd !== "--example")) {
    console.error("Usage: eval-route-compare.ts --compare | --example");
    process.exit(2);
  }
  try {
    if (cmd === "--example") {
      const [design] = scenarios;
      console.log(JSON.stringify(routeExample(design), null, 2));
    } else {
      const results = scenarios.map(compareScenario);
      console.log(JSON.stringify(results, null, 2));
      for (const result of results) {
        if (result.state === "complete") continue;
        console.error(`${result.scenario}: ${result.state}. Stop and review before any rerun.`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(String(error));
    process.exitCode = 2;
  }
}
