/** The folders this conversation has been on: one, or more than one. `last` is the
 *  id of the newest row the plugin knows to be from `root`. */
export type Folders = { kind: "one"; root: string; last: string } | { kind: "several" };

declare module "claude-code" {
  interface PluginState {
    "engine-jev": { folders: Folders };
  }
}
