import { useRpc } from "@getpaseo/plugin/client";
import { Loading, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { readSettings, saveSettings, type Roster, type TeamSettings as Settings } from "../shared/team";
import { BudgetSettings } from "./budget";
import { DecidesChoice } from "./decides";
import { Limits } from "./fields";
import { settingsMissing, settingsPatch, type BudgetFields, type SettingsFields } from "./members.ts";
import { useModels, type Models } from "./models";
import { Button, errorText, Input, Lines, T } from "./ui";

export function TeamSettings({ workspaceId, deciding, budgetFirst }: { workspaceId: string; /** Missing from an older server part, which has no choice to make. */ deciding?: Roster["deciding"]; /** Opened to change the budget. */ budgetFirst?: boolean }) {
  const read = useRpc(readSettings);
  const models = useModels();
  const settings = useQuery({ queryKey: ["capsule-settings", workspaceId], queryFn: () => read({ workspaceId }), gcTime: 0 });
  const failed = settings.error ?? models.error;
  return (
    <View style={{ gap: 20 }}>
      <T size="xl" bold>Team settings</T>
      {deciding ? <DecidesChoice workspaceId={workspaceId} deciding={deciding} /> : null}
      {failed ? <T tone="danger">{errorText(failed)}</T> : !settings.data || !models.data ? <View style={{ height: 160 }}><Loading /></View>
        : <Form workspaceId={workspaceId} saved={settings.data} models={models.data} budgetFirst={budgetFirst} />}
    </View>
  );
}

/** The budget as typed. */
const typed = (b: Settings["budget"]): BudgetFields | undefined => b && { hours: b.hours?.toString() ?? "", aiu: b.aiu?.toString() ?? "", usd: b.usd?.toString() ?? "", weekly: b.weekly };

function Form({ workspaceId, saved, models, budgetFirst }: { workspaceId: string; saved: Settings; models: Models; budgetFirst?: boolean }) {
  // What the form showed, so that only what the user changes is saved.
  const [before, setBefore] = useState<SettingsFields>({ ...saved, budget: typed(saved.budget) });
  const [budget, setBudget] = useState(typed(saved.budget));
  const [purpose, setPurpose] = useState(saved.purpose);
  const [rules, setRules] = useState(saved.rules.join("\n"));
  const [members, setMembers] = useState(saved.members);
  const [allowed, setAllowed] = useState(saved.models);
  const [copies, setCopies] = useState(saved.copies);
  const [worktrees, setWorktrees] = useState(saved.worktrees);
  const [afterClose, setAfterClose] = useState(saved.afterClose);
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(saveSettings);
  const lines = rules.split("\n").map((r) => r.trim()).filter(Boolean);
  const now = { purpose: purpose.trim(), rules: lines, members, models: allowed, copies, worktrees, afterClose, budget };
  const patch = settingsPatch(before, now);
  const save = useMutation({
    mutationFn: async () => {
      await run({ workspaceId, ...patch });
      return now;
    },
    onSuccess: (now) => { setBefore(now); toast.show("Saved."); },
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => Promise.all([queries.invalidateQueries({ queryKey: ["capsule-roster"] }), queries.invalidateQueries({ queryKey: ["capsule-settings"] })]),
  });
  const missing = settingsMissing(patch);
  const budgetBlock = budget && saved.budget ? <BudgetSettings workspaceId={workspaceId} saved={saved.budget} fields={budget} onFields={setBudget} /> : null;
  return (
    <View style={{ gap: 20 }}>
      {budgetFirst ? budgetBlock : null}
      <Input label="What is this team for?" multiline autoCapitalize="sentences" value={purpose} onChangeText={setPurpose} />
      <Input label="Your rules (every member follows them)" multiline autoCapitalize="sentences" value={rules} onChangeText={setRules} placeholder="One rule on each line" hint={saved.otherText ? "Other text in .team/rules.md is kept, and members see it too." : undefined} />
      <View style={{ gap: 8 }}>
        <Limits members={members} models={allowed} options={models.options} onMembers={setMembers} onModels={setAllowed} copies={copies} onCopies={setCopies} />
        <Lines lines={[...(models.prices ? [models.prices] : []), ...models.notes].map((text) => ({ text }))} />
      </View>
      {budgetFirst ? null : budgetBlock}
      {/* Paseo's row is padded by 16 for a settings card; there is none here, so take it back to line up. */}
      <View style={{ marginHorizontal: -16 }}>
        {worktrees === undefined ? null : (
          // One that is on can be switched off, whatever the folder is now.
          <SettingsSwitch label="Clones with their own worktree" hint={saved.worktreesNo || "Such a clone may change files on its own branch, and its reviewed work is merged into the main folder's branch when the supervisor closes the job."} testID="capsule-worktrees" value={worktrees} disabled={!!saved.worktreesNo && !worktrees} onValueChange={setWorktrees} />
        )}
        <SettingsSwitch label="Continue after Paseo was closed" hint="When off, interrupted work waits for you." testID="capsule-after-close" value={afterClose === "continue"} onValueChange={(on) => setAfterClose(on ? "continue" : "wait")} />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Button kind="primary" label="Save" disabled={!!missing} busy={save.isPending} onPress={() => save.mutate()} />
        {missing ? <T size="sm" tone="muted">{missing}</T> : null}
      </View>
      {/* A toast is gone before a longer refusal is read. */}
      {save.error ? <T tone="danger">{errorText(save.error)}</T> : null}
    </View>
  );
}
