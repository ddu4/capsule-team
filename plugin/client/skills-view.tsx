// The team's skills, for the user: what each is for, who has it, which job it does, and their own changes to them.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { BUILT_INS, chooseSkill, giveSkill, listSkills, openSkill, restoreSkill, saveSkill, type SkillInfo } from "../shared/team";
import { afterAdd, afterRestore, afterSave, canUseBuiltIn, changedMeanwhile, copyNote, edited, instead, jobGroups, jobName, jobOptions, jobWhen, kept, kindName, named, nameFault, newEdit, renamedEdit, skillsSummary, startEdit, warnings, type Edit } from "./skills.ts";
import { notSaved } from "./errors.ts";
import { toneOf } from "./states.ts";
import { Badge, Button, Card, errorText, Input, Link, Picker, Section, T, useColor, useUi } from "./ui";

const NEW = "+";
const useSkillList = (workspaceId: string, every: number) => {
  const list = useRpc(listSkills);
  return useQuery({ queryKey: ["capsule-skills", workspaceId], queryFn: () => list({ workspaceId }), refetchInterval: every });
};

/** The text being written under this key, which stays when the view is left. */
function useKept(key: string) {
  const [, draw] = useState(0);
  const set = (edit: Edit | undefined) => {
    if (edit) kept.set(key, edit);
    else kept.delete(key);
    draw((n) => n + 1);
  };
  return [kept.get(key), set] as const;
}

/** The one line in the Team view that leads to the skills. */
export function SkillsRow({ workspaceId, onPress }: { workspaceId: string; onPress(): void }) {
  const { theme: { colors } } = useUi();
  const skills = useSkillList(workspaceId, 30_000).data?.skills;
  const { title, note } = skills ? skillsSummary(skills) : { title: "Skills", note: "" };
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={note ? `${title}, ${note}` : title} hitSlop={8} onPress={onPress} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, opacity: pressed ? 0.6 : 1 })}>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
      <T bold>{title}</T>
      {note ? <T size="sm" tone={toneOf("waiting")}>{note}</T> : null}
    </Pressable>
  );
}

export function SkillsView({ workspaceId, needsUser, onBack }: { workspaceId: string; needsUser: number; onBack(): void }) {
  const [shown, setShown] = useState<string | null>(null);
  const list = useSkillList(workspaceId, 3_000);
  const data = list.data;
  const skill = data?.skills.find((s) => s.name === shown);
  return (
    <View style={{ gap: 20 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, marginLeft: -8 }}>
        <Button kind="plain" icon="ArrowLeft" label={shown ? "All skills" : "Back to the team"} onPress={shown ? () => setShown(null) : onBack} />
        {needsUser ? <Link icon="Hand" label={`${needsUser} waiting for you in the team view`} onPress={onBack} /> : null}
      </View>
      {list.isError ? <T tone="danger">{`The skills could not be read: ${errorText(list.error)}`}</T> : null}
      {!data ? (list.isError ? null : <View style={{ height: 160 }}><Loading /></View>)
        : shown === NEW ? <NewSkill workspaceId={workspaceId} taken={data.skills.map((s) => s.name)} installed={data.installed} onSaved={setShown} />
          : skill ? <Skill key={skill.name} workspaceId={workspaceId} skill={skill} members={data.members} onShow={setShown} />
            : <List workspaceId={workspaceId} data={data} onShow={setShown} />}
    </View>
  );
}

type Data = NonNullable<ReturnType<typeof useSkillList>["data"]>;

function List({ workspaceId, data, onShow }: { workspaceId: string; data: Data; onShow(name: string): void }) {
  const { theme: { colors } } = useUi();
  return (
    <View style={{ gap: 26 }}>
      {data.settings.length ? <View style={{ gap: 4 }}>{data.settings.map((p) => <T key={p} size="sm" tone={toneOf("waiting")} selectable>{p}</T>)}</View> : null}
      <Section title="Skills" note="Steps your members follow when the moment comes. A change reaches a member with its next message."
        trailing={<Button label={kept.has(`${workspaceId}/${NEW}`) ? "Continue new skill" : "New skill"} icon="Plus" onPress={() => onShow(NEW)} />}>
        <View style={{ marginHorizontal: -10 }}>
          {data.skills.map((s) => (
            <Pressable key={s.name} accessibilityRole="button" accessibilityLabel={`${s.name}, ${kindName(s.kind)}`} onPress={() => onShow(s.name)} style={({ pressed }) => ({ flexDirection: "row", gap: 10, padding: 10, borderRadius: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8 }}>
                  <T bold>{s.name}</T>
                  <Badge label={kindName(s.kind)} />
                  {kept.has(`${workspaceId}/${s.name}`) && edited(kept.get(`${workspaceId}/${s.name}`)) ? <Badge label="Not saved" tone="warning" /> : null}
                </View>
                {s.description ? <T size="sm" lines={2}>{s.description}</T> : null}
                <T size="sm" tone="muted">{[s.members.length ? `Given to ${s.members.join(", ")}` : "Given to nobody", s.jobs.length ? `Job: ${s.jobs.map(jobName).join(", ")}` : ""].filter(Boolean).join(" · ")}</T>
                {warnings(s).map((w) => <T key={w} size="sm" tone={toneOf("waiting")}>{w}</T>)}
              </View>
              <View style={{ paddingTop: 2 }}><Icon name="ChevronRight" size={16} color={colors.foregroundMuted} /></View>
            </Pressable>
          ))}
        </View>
      </Section>
      <Jobs workspaceId={workspaceId} data={data} />
      {data.changes.length ? (
        <Section title="Changes by the supervisor">
          <View style={{ gap: 4 }}>{[...data.changes].reverse().map((c, i) => <T key={i} size="sm" selectable><T size="sm" tone="muted">{`${c.at.slice(0, 10)} `}</T>{c.line}</T>)}</View>
        </Section>
      ) : null}
    </View>
  );
}

function Jobs({ workspaceId, data }: { workspaceId: string; data: Data }) {
  const { compact } = useUi();
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(chooseSkill);
  const choose = useMutation({
    mutationFn: (v: { job: string; skill: string }) => run({ workspaceId, ...v }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => queries.invalidateQueries({ queryKey: ["capsule-skills", workspaceId] }),
  });
  return (
    <Section title="Which skill to use when" note="When the moment comes, the team's message names the skill. A job with no skill is left to the member.">
      {choose.isError ? <T tone="danger">{notSaved(choose.error)}</T> : null}
      <View style={{ gap: 12 }}>
        {jobGroups(data.jobs).map((group) => (
          <View key={group.user} style={{ gap: 12 }}>
            <T size="sm" bold>{group.user}</T>
            {group.jobs.map(({ job, skill }) => {
              const value = choose.isPending && choose.variables.job === job ? choose.variables.skill : skill;
              const info = data.skills.find((s) => s.name === value);
              return (
                <View key={job} style={{ flexDirection: compact ? "column" : "row", gap: compact ? 4 : 12, alignItems: compact ? "stretch" : "flex-start" }}>
                  <View style={compact ? {} : { flex: 1 }}><T size="sm">{jobName(job)}</T><T size="sm" tone="muted">{jobWhen(job)}</T></View>
                  <View style={compact ? {} : { flex: 2 }}>
                    <Picker title={`Skill for: ${jobName(job)}`} value={value} options={jobOptions(data, value, job)} onChange={(next) => choose.mutate({ job, skill: next })} />
                    {info?.problem ? <T size="sm" tone={toneOf("waiting")}>{`${value} does not work: ${info.problem}. ${instead(job, value, info.kind)}`}</T> : null}
                    {canUseBuiltIn(job, value) ? <Button kind="plain" label="Use the built-in" disabled={choose.isPending} onPress={() => choose.mutate({ job, skill: BUILT_INS[job]! })} /> : null}
                  </View>
                </View>
              );
            })}
          </View>
        ))}
      </View>
    </Section>
  );
}

/** A save that failed: why, and that nothing is lost. `retry`: whether saving a changed text could work. */
function NotSaved({ error, retry = true }: { error: unknown; retry?: boolean }) {
  return <T tone="danger" selectable>{`${notSaved(error)} Your text is still here.${retry ? " Change it and save again." : ""}`}</T>;
}

function NewSkill({ workspaceId, taken, installed, onSaved }: { workspaceId: string; taken: string[]; installed: string[]; onSaved(name: string): void }) {
  const key = `${workspaceId}/${NEW}`;
  const [held, set] = useKept(key);
  const edit = held ?? newEdit();
  const queries = useQueryClient();
  const run = useRpc(saveSkill);
  const save = useMutation({
    mutationFn: (sent: { name: string; text: string }) => run({ workspaceId, ...sent, version: "" }),
    onSuccess: async (r, sent) => {
      await queries.invalidateQueries({ queryKey: ["capsule-skills", workspaceId] });
      const { draft, rest } = afterAdd(kept.get(key), sent, r.version);
      if (draft) return;
      if (rest) kept.set(`${workspaceId}/${r.name}`, renamedEdit(rest, r.name));
      kept.delete(key);
      onSaved(r.name);
    },
  });
  const name = edit.name ?? "", fault = nameFault(name, save.isPending || save.isSuccess ? [] : taken);
  return (
    <View style={{ gap: 14 }}>
      <T size="xl" bold>New skill</T>
      <Input label="Name" value={name} onChangeText={(v) => set(named(edit, v))} placeholder="for example: release-notes" />
      <Input label="SKILL.md" code multiline value={edit.text} onChangeText={(text) => set({ ...edit, text })} hint="The line after description: tells a member when to use it. Keep it in quotes." />
      {save.isError ? <NotSaved error={save.error} /> : null}
      {save.isSuccess && held ? <T tone="muted">{`${save.variables.name} was added. What you typed since is kept here.`}</T> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Button kind="primary" label="Add skill" disabled={!!fault} busy={save.isPending} onPress={() => save.mutate({ name, text: edit.text })} />
        {held ? <Button kind="plain" label="Discard" disabled={save.isPending} onPress={() => { set(undefined); save.reset(); }} /> : null}
        <T size="sm" tone="muted">{fault ?? (installed.includes(name) ? "You have installed a skill with this name, so the team's is saved under another name, ending in -team. Yours stays." : "You give it to members after this.")}</T>
      </View>
    </View>
  );
}

function Skill({ workspaceId, skill, members, onShow }: { workspaceId: string; skill: SkillInfo; members: string[]; onShow(name: string): void }) {
  const read = useRpc(openSkill);
  const opened = useQuery({ queryKey: ["capsule-skill", workspaceId, skill.name], queryFn: () => read({ workspaceId, name: skill.name }), refetchInterval: 3_000 });
  return (
    <View style={{ gap: 20 }}>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <T size="xl" bold>{skill.name}</T>
          <Badge label={kindName(skill.kind)} />
        </View>
        {skill.description ? <T selectable>{skill.description}</T> : null}
        <T size="sm" tone="muted" selectable>{[skill.jobs.length ? `Job: ${skill.jobs.map(jobName).join(", ")}` : "Does no job", skill.file].filter(Boolean).join(" · ")}</T>
        {warnings(skill).map((w) => <T key={w} tone={toneOf("waiting")}>{w}</T>)}
      </View>
      <Given workspaceId={workspaceId} skill={skill} members={members} />
      {opened.isError ? <T tone="danger">{`The text could not be read: ${errorText(opened.error)}`}</T> : null}
      {opened.data ? <Text workspaceId={workspaceId} skill={skill} opened={opened.data} reread={async () => (await opened.refetch()).data} onShow={onShow} /> : opened.isError ? null : <View style={{ height: 120 }}><Loading /></View>}
    </View>
  );
}

function Given({ workspaceId, skill, members }: { workspaceId: string; skill: SkillInfo; members: string[] }) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(giveSkill);
  const give = useMutation({
    mutationFn: (v: { member: string; has: boolean }) => run({ workspaceId, name: skill.name, ...v }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => queries.invalidateQueries({ queryKey: ["capsule-skills", workspaceId] }),
  });
  return (
    <Section title="Who has it" note="A member gets its change with its next message. Skills you installed yourself are there for every member anyway.">
      {give.isError ? <T tone="danger">{notSaved(give.error)}</T> : null}
      <View style={{ marginHorizontal: -16 }}>
        {members.map((member) => (
          <SettingsSwitch key={member} label={member} disabled={give.isPending} testID={`capsule-skill-${member}`}
            value={give.isPending && give.variables.member === member ? give.variables.has : skill.members.includes(member)} onValueChange={(has) => give.mutate({ member, has })} />
        ))}
      </View>
    </Section>
  );
}

type Opened = { text: string; version: string; own: boolean; history: { at: string; by: "supervisor" | "user"; text: string }[]; builtin?: string; copy?: { name: string; there: boolean } };

/** The skill's file: read, changed, and brought back to what it was. */
function Text({ workspaceId, skill, opened, reread, onShow }: { workspaceId: string; skill: SkillInfo; opened: Opened; reread(): Promise<Opened | undefined>; onShow(name: string): void }) {
  const key = `${workspaceId}/${skill.name}`;
  const [edit, set] = useKept(key);
  const [older, setOlder] = useState<"previous" | "built-in" | "current" | null>(null);
  const color = useColor();
  const queries = useQueryClient();
  const write = useRpc(saveSkill), back = useRpc(restoreSkill);
  const refresh = () => Promise.all([reread(), queries.invalidateQueries({ queryKey: ["capsule-skills", workspaceId] })]);
  const save = useMutation({
    mutationFn: (sent: { text: string; version: string }) => write({ workspaceId, name: skill.name, ...sent }),
    onSuccess: async (r, sent) => {
      await refresh();
      const rest = afterSave(kept.get(key), sent.text, r.version);
      if (r.name === skill.name) return set(rest);
      set(undefined);
      if (rest) kept.set(`${workspaceId}/${r.name}`, renamedEdit(rest, r.name));
      onShow(r.name);
    },
    onError: refresh,
  });
  const restore = useMutation({
    mutationFn: (to: "previous" | "built-in") => back({ workspaceId, name: skill.name, to, version: opened.version }),
    onSuccess: async () => { await refresh(); set(afterRestore(kept.get(key))); setOlder(null); },
    onError: refresh,
  });
  const dirty = edited(edit), conflict = changedMeanwhile(edit, opened), busy = save.isPending || restore.isPending;
  const text = dirty ? edit!.text : opened.text;
  const previous = opened.history[0];
  const builtin = opened.builtin !== undefined && opened.builtin !== opened.text ? opened.builtin : undefined;
  const shown = older === "previous" ? previous?.text : older === "built-in" ? builtin : older === "current" ? opened.text : undefined;
  return (
    <View style={{ gap: 10 }}>
      {opened.copy ? <T size="sm" tone={toneOf("waiting")}>{copyNote(skill.name, opened.copy)}</T> : null}
      {opened.copy?.there ? <View style={{ flexDirection: "row" }}><Button label={`Open ${opened.copy.name}`} onPress={() => onShow(opened.copy!.name)} /></View> : null}
      <Input label={opened.own || skill.kind === "missing" ? "SKILL.md" : "SKILL.md (yours, installed)"} code multiline value={text}
        onChangeText={(v) => { set({ ...(dirty ? edit! : startEdit(opened)), text: v }); if (save.isError) save.reset(); }} />
      {conflict ? (
        <Card tone={toneOf("waiting")}>
          <T>This skill was changed since you started writing. Your text is kept and nothing is saved yet.</T>
          <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label="The text as it is now" open={older === "current"} onPress={() => setOlder(older === "current" ? null : "current")} /></View>
          {older === "current" ? <T size="sm" mono selectable>{opened.text}</T> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button label="Save mine over it" busy={save.isPending} onPress={() => { set({ ...edit!, base: opened.version }); save.mutate({ text: edit!.text, version: opened.version }); }} />
            <Button kind="plain" label="Discard mine" disabled={busy} onPress={() => { set(undefined); save.reset(); }} />
          </View>
          <T size="sm" tone="muted">Saving over it keeps the other text as the earlier version.</T>
        </Card>
      ) : null}
      {save.isError && !conflict ? <NotSaved error={save.error} retry={!opened.copy?.there} /> : null}
      {dirty && !conflict ? (
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Button kind="primary" label="Save" busy={save.isPending} onPress={() => save.mutate({ text: edit!.text, version: edit!.base })} />
          <Button kind="plain" label="Discard" disabled={busy} onPress={() => { set(undefined); save.reset(); }} />
        </View>
      ) : null}
      {restore.isError ? <T tone="danger">{`${errorText(restore.error)} Nothing was changed.`}</T> : null}
      {previous || builtin !== undefined ? (
        <View style={{ gap: 10 }}>
          {previous ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              <Button label="Go back to the earlier version" disabled={dirty || busy} onPress={() => restore.mutate("previous")} />
              <Link icon="ChevronRight" label={`Show it (before the change by ${previous.by === "user" ? "you" : "the supervisor"}, ${previous.at.slice(0, 10)})`} open={older === "previous"} onPress={() => setOlder(older === "previous" ? null : "previous")} />
            </View>
          ) : null}
          {builtin !== undefined ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              <Button label={skill.newer ? "Use the new built-in version" : "Go back to the built-in version"} disabled={dirty || busy} onPress={() => restore.mutate("built-in")} />
              <Link icon="ChevronRight" label="Show it" open={older === "built-in"} onPress={() => setOlder(older === "built-in" ? null : "built-in")} />
            </View>
          ) : null}
          <T size="sm" tone="muted">{dirty ? "Save or discard your text first." : "What you replace is kept, so you can go back again."}</T>
          {older !== "current" && shown !== undefined ? <View style={{ borderLeftWidth: 2, borderColor: color("muted"), paddingLeft: 10 }}><T size="sm" mono selectable>{shown}</T></View> : null}
        </View>
      ) : null}
    </View>
  );
}
