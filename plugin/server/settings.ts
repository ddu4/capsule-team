// What the user changes on the Team settings screen. Only what differs is written, so everything else in team.toml and rules.md stays as it was.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SettingsPatch, TeamSettings } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { installedSkills } from "./skills.ts";
import { copyLimit } from "./copies.ts";
import { withValue, type Where } from "./skill-toml.ts";
import { limitsOf, staffNotes, tellPurpose, tellWorktrees, type Hand } from "./staff.ts";
import { noTrees, worktreesOn } from "./trees.ts";
import { hasOtherText, oneLine, readRules, setRules } from "./team-rules.ts";
import { chooseAfterClose, waitsAfterClose } from "./team.ts";

export const readSettings = (board: Board): TeamSettings & { skills: string[] } => {
  const { members, models } = limitsOf(board);
  return {
    purpose: board.config().team.goal ?? "", rules: readRules(board).map(oneLine), otherText: hasOtherText(board), members, models, copies: copyLimit(board),
    worktrees: worktreesOn(board), worktreesNo: noTrees(board), afterClose: waitsAfterClose(board) ? "wait" : "continue", skills: installedSkills(board),
  };
};

/** Only the settings the user changed on the screen, so that an older screen does not undo what was saved meanwhile. */
export function saveSettings(board: Board, s: SettingsPatch) {
  const file = join(board.team, "team.toml"), before = readFileSync(file, "utf8");
  const has = readSettings(board);
  let text = before;
  const set = (where: Where, key: string, value: string | number | boolean | readonly string[]) => { text = withValue(text, where, key, value); };
  const trees = s.worktrees !== undefined && s.worktrees !== has.worktrees ? s.worktrees : undefined;
  if (trees && has.worktreesNo) throw new Error(has.worktreesNo);
  const purpose = s.purpose?.trim();
  if (purpose === "") throw new Error("Say what the team is for.");
  if (purpose !== undefined && purpose !== has.purpose.trim()) set("team", "goal", purpose);
  if (s.members !== undefined && s.members !== has.members) set("limits", "members", s.members);
  if (s.models && s.models.join("\n") !== has.models.join("\n")) set("limits", "models", s.models);
  if (s.copies !== undefined && s.copies !== has.copies) set("limits", "copies", s.copies);
  if (trees !== undefined) set("limits", "worktrees", trees);
  // The rules first: if they cannot be saved, nothing is.
  if (s.rules) setRules(board, s.was ?? [], s.rules);
  if (text !== before) writeTextAtomic(file, text);
  if (s.afterClose && s.afterClose !== has.afterClose) chooseAfterClose(board, s.afterClose);
  if (purpose !== undefined && purpose !== has.purpose.trim()) tellPurpose(board, purpose);
  if (trees !== undefined) tellWorktrees(board, trees);
}

/**
 * Sends the supervisor a pending note at once. Nothing can be added to a message the user writes: the hook before a turn neither sees it nor is waited for.
 * Not to a team that was left alone, because any turn of its supervisor continues it.
 */
export async function tellNow(hand: Hand & { watch: { holds: (root: string) => boolean } }, board: Board) {
  const supervisor = board.local().supervisor;
  if (!supervisor || hand.watch.holds(dirname(board.team)) || !staffNotes(board, "supervisor").lines.length) return;
  await hand.compactor.wake(hand.paseo, supervisor, "[notice: staff] [capsule → supervisor] The user saved a team setting. Start nothing for it: take it in and end your turn.");
}
