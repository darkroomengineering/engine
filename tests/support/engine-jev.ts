/** What engine-jev reads about a folder someone confirmed with Touch ID, for a fake
 *  Claude Code: its record in the plugin's store, and what the Mac's own programs say
 *  about the folder and the Mac. It raises no dialog and has no program that could. */
export function confirmedFolder(root: string) {
  const record = {
    version: 1,
    path: root,
    fileId: "11",
    createdAt: "101",
    machine: "6bda766231cc1a705b966314dba71fdc54fe8bdf733b151a364ed87884feff74",
    destination: "https://api.typesafe.ai/v1/systemone",
  };
  const printed: Record<string, string> = {
    "/usr/bin/stat": "11 101\n",
    "/usr/sbin/ioreg": '"IOPlatformUUID" = "00000000-1111-4222-8333-444444444444"\n',
  };
  return {
    store: { get: async (key: string) => (key === `confirmed:${root}` ? record : undefined) },
    process: {
      run: async ([, , program = ""]: readonly string[]) => {
        const stdout = printed[program];
        if (stdout === undefined) throw new Error(`no test runs ${program}`);
        return { exitCode: 0, stdout };
      },
    },
  };
}
