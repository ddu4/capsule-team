// The team's files are shared with every copy of the plugin, so what is still under way when another copy comes must not write them.
let held = () => false;

/** `when` says whether another copy is on. The plugin sets it at start; nothing is held before that. */
export const holdWrites = (when: () => boolean = () => false) => { held = when; };

/** Called right before a write, after everything that was awaited. */
export function mayWrite() {
  if (held()) throw new Error("Capsule Team stands by: another copy is on, so this was not written.");
}
