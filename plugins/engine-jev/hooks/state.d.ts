/** The folders this conversation has been on: one, or more than one. */
export type Folders = { kind: "one"; root: string } | { kind: "several" };

declare module "claude-code" {
  interface PluginState {
    "engine-jev": { folders: Folders };
  }
}
