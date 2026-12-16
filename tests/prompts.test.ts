import { expect, test } from "bun:test";

// Keep readline's process-wide stdin and signal listeners out of the test runner.
function ask(action: string, interactive = true) {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `
        import { PassThrough } from "node:stream";
        import { PromptInterrupted, promptYn } from "./src/lib/prompts.ts";
        const input = new PassThrough();
        Object.defineProperty(input, "isTTY", { value: ${interactive} });
        Object.defineProperty(process, "stdin", { value: input });
        Object.defineProperty(process.stdout, "isTTY", { value: true });
        async function confirm() {
          try {
            return await promptYn("Enable updates?", true);
          } catch (err) {
            if (err instanceof PromptInterrupted) return "interrupted";
            throw err;
          }
        }
        const first = confirm();
        ${action}
        const result = await first;
        input.destroy();
        console.error(JSON.stringify([result, await confirm()]));
      `,
    ],
    cwd: `${import.meta.dir}/..`,
    timeout: 3000,
  });
  expect(child.exitCode).toBe(0);
  return JSON.parse(child.stderr.toString());
}

test("an interrupted confirmation supplies neither consent nor a saved refusal", () => {
  for (const action of [
    'input.write("\\x03")',
    'input.write("\\x04")',
    "input.end()",
    "input.destroy()",
  ]) {
    expect(ask(action)).toEqual(["interrupted", "interrupted"]);
  }
});

test("explicit answers, Enter and noninteractive defaults still work", () => {
  expect(ask('input.write("n\\r")')).toEqual([false, "interrupted"]);
  expect(ask('input.write("y\\r")')).toEqual([true, "interrupted"]);
  expect(ask('input.write("\\r")')).toEqual([true, "interrupted"]);
  expect(ask("input.end()", false)).toEqual([true, true]);
});
