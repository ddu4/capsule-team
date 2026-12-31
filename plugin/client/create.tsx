import { useRpc } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { aboutText, createTeam, KINDS, kindNames, suggestAbout, suggestTeam, type Kind, type Suggestion } from "../shared/team";
import { Limits, MemberFields, ModelPicker } from "./fields";
import { newOpening, seatsMissing, splitFolders, suggestionQuery, type Fields } from "./members.ts";
import { useCheckAgain, useClaude, useModels, type Models } from "./models";
import { PermissionField } from "./permission-field";
import { providerOf, SIGN_IN } from "./providers.ts";
import { useWorkspaceChoice } from "./workspaces";
import { Button, Card, errorText, Fold, IconButton, Input, Lines, Picker, T, useUi } from "./ui";

type Pick = { provider: string; mode: string; label: string };
type Seat = Fields & { key: number; name: string; kind: Kind | null; permission?: Pick };
const KIND_OPTIONS = [{ id: "", label: "Empty", detail: "Say yourself what it is for" }, ...kindNames.map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), detail: KINDS[id] }))];
const MEMBERS = 4;
/** A pick holds only for the provider it was made for. */
const held = (model: string, p?: Pick) => (p && p.provider === providerOf(model) ? p : undefined);

export function CreateTeam({ workspaceId, onWorkspace, onCreated }: { workspaceId: string | null; onWorkspace(id: string): void; onCreated(id: string): void }) {
  const { workspaces, options, loading, failed, retry, opening, error, pick } = useWorkspaceChoice(onWorkspace);
  const suggest = useRpc(suggestTeam);
  const models = useModels();
  const again = useCheckAgain();
  const chosen = workspaceId ?? (workspaces.length === 1 ? workspaces[0].id : null);
  const [mounted] = useState(newOpening);
  const plan = useQuery(suggestionQuery(chosen, mounted, suggest));
  return (
    <View style={{ gap: 20 }}>
      <T size="xl" bold>New team</T>
      {options.length ? <Picker label="Workspace" title="Choose a workspace" value={chosen} options={options} onChange={pick} />
        : loading ? null : failed ? null : <T tone="muted">A team works in a project on this computer. Add one with "Add project" in Paseo's sidebar, then come back here.</T>}
      {failed ? (
        <View style={{ gap: 8, alignItems: "flex-start" }}>
          <T tone="danger">{`Your ${failed.what} could not be listed: ${errorText(failed.error)}`}</T>
          <Button label="Try again" onPress={retry} />
        </View>
      ) : null}
      {opening ? <T size="sm" tone="muted">Opening a workspace…</T> : error ? <T tone="danger">{errorText(error)}</T> : null}
      {plan.isError ? <T tone="danger">{errorText(plan.error)}</T> : models.isError ? (
          <View style={{ gap: 8, alignItems: "flex-start" }}>
            <T tone="danger">{errorText(again.error ?? models.error)}</T>
            <Button label="Check again" busy={again.isPending} onPress={() => again.mutate()} />
          </View>
        ) : !chosen ? null : !plan.data || !models.data ? <View style={{ height: 160 }}><Loading /></View>
          : plan.data.blocked ? (
            <View style={{ gap: 8, alignItems: "flex-start" }}>
              <T tone="warning">{plan.data.blocked}</T>
              {plan.data.existing ? <Button label={`Open ${plan.data.existing.name}`} onPress={() => onWorkspace(plan.data!.existing!.workspaceId)} /> : null}
            </View>
          )
            : <Plan key={chosen} workspaceId={chosen} plan={plan.data} models={models.data} onCreated={onCreated} />}
    </View>
  );
}

function Plan({ workspaceId, plan, models, onCreated }: { workspaceId: string; plan: Suggestion; models: Models; onCreated(id: string): void }) {
  const { compact } = useUi();
  const preferred = models.preferred;
  const [goal, setGoal] = useState("");
  const [first, setFirst] = useState("");
  const [name, setName] = useState(plan.name);
  const [supervisor, setSupervisor] = useState(preferred);
  const [supervisorPick, setSupervisorPick] = useState<Pick>();
  const supervisorMode = held(supervisor, supervisorPick);
  const pickOf = (model: string, p: { mode: string; label: string } | null) => (p ? { provider: providerOf(model), ...p } : undefined);
  const [members, setMembers] = useState(MEMBERS);
  const [allowed, setAllowed] = useState(() => [...new Set([models.cheap, preferred].filter((id): id is string => !!id))]);
  const [seats, setSeats] = useState<Seat[]>([]);
  const [picking, setPicking] = useState(false);
  const [limits, setLimits] = useState(false);
  const claude = [supervisor, ...allowed, ...seats.map((s) => s.model)].some((m) => providerOf(m) === "claude");
  const { signedOut } = useClaude(claude);
  const limit = Math.max(members, seats.length);
  const change = (key: number, patch: Partial<Seat>) => setSeats((all) => all.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const empty = (key: number): Seat => ({ key, name: "", kind: null, about: "", folders: "", subject: "", model: allowed.includes(preferred) ? preferred : allowed[0] ?? preferred, skills: [] });
  const freeName = (kind: Kind, key: number) => {
    let free: string = kind;
    for (let n = 2; seats.some((s) => s.key !== key && s.name === free); n++) free = `${kind}-${n}`;
    return free;
  };
  // What the last kind filled in is replaced; what the user wrote stays.
  const start = (s: Seat, id: string) => {
    const kind = (id || null) as Kind | null;
    change(s.key, {
      kind,
      ...(!s.name || (s.kind && s.name.replace(/-\d+$/, "") === s.kind) ? { name: kind ? freeName(kind, s.key) : "" } : {}),
      ...(!s.about || (s.kind && s.about === aboutText(KINDS[s.kind])) ? { about: kind ? aboutText(KINDS[kind]) : "" } : {}),
      // It owns no folders, and a member must answer for something.
      ...(kind === "product" && !s.subject ? { subject: "Customers" } : s.kind === "product" && s.subject === "Customers" ? { subject: "" } : {}),
    });
  };
  const suggested = plan.seats.filter((p) => !seats.some((s) => s.name === p.name));
  const fill = () => setSeats((all) => [...all, ...suggested.map((p, i) => ({ ...empty(Date.now() + i), name: p.name, folders: p.owns.join(", "), about: suggestAbout(p.owns) }))]);
  // What was typed before "product" was picked is kept for another kind, and not sent.
  const sent = seats.map((s) => (s.kind === "product" ? { ...s, folders: "" } : s));
  const create = useRpc(createTeam);
  const run = useMutation({
    mutationFn: () => {
      // Only what was confirmed in the warning, for the model that is picked now.
      const permissions = Object.fromEntries([["supervisor", supervisorMode] as const, ...sent.map((s) => [s.name, held(s.model, s.permission)] as const)].flatMap(([name, p]) => (p ? [[name, p.mode]] : [])));
      return create({
        workspaceId, name: name.trim(), goal: goal.trim(), first: first.trim(), supervisorModel: supervisor, limits: { members: limit, models: allowed },
        seats: sent.map((s) => ({ name: s.name, owns: splitFolders(s.folders), model: s.model, about: aboutText(s.about), ...(aboutText(s.subject) ? { subject: aboutText(s.subject) } : {}), ...(s.kind ? { kind: s.kind } : {}), ...(s.skills.length ? { skills: s.skills } : {}) })),
        ...(Object.keys(permissions).length ? { permissions } : {}),
      });
    },
    onSuccess: () => onCreated(workspaceId),
  });
  const missing = !goal.trim() ? "Say what the team is for." : !name.trim() ? "Give the team a name." : !allowed.length ? "Allow at least one model." : seatsMissing(sent);
  return (
    <View style={{ gap: 20 }}>
      <Input label="What is this team for?" multiline autoCapitalize="sentences" value={goal} onChangeText={setGoal} placeholder="For example: add a dark mode and keep the tests green" />
      <Input label="What should it do first?" multiline autoCapitalize="sentences" value={first} onChangeText={setFirst} placeholder="May stay empty: the supervisor then says it is ready, and waits" />
      <View style={{ gap: 10 }}>
        <Fold title={`Limits · up to ${limit} ${limit === 1 ? "member" : "members"}, ${allowed.length} ${allowed.length === 1 ? "model" : "models"}`} open={limits} onPress={() => setLimits(!limits)} />
        {limits ? <Limits untitled members={limit} models={allowed} options={models.options} onMembers={(n) => setMembers(Math.max(n, seats.length))} onModels={setAllowed} /> : null}
        <Lines lines={[...(limits && models.prices ? [models.prices] : []), ...models.notes].map((text) => ({ text }))} />
      </View>
      <View style={{ gap: 10 }}>
        <T size="lg" bold>Supervisor</T>
        <ModelPicker label="Model" title="Supervisor model" value={supervisor} options={models.options} allowed={allowed} onChange={(id) => { setSupervisor(id); setSupervisorPick((p) => held(id, p)); }} />
        <PermissionField member="supervisor" model={supervisor} value={supervisorMode ?? null} onChange={(p) => setSupervisorPick(pickOf(supervisor, p))} />
        <Input label="Team name" value={name} onChangeText={setName} />
      </View>
      <View style={{ gap: 10 }}>
        <Fold title={seats.length ? `Choose members yourself · ${seats.length}` : "Choose members yourself (optional)"} open={picking} onPress={() => setPicking(!picking)} />
        {picking ? (
          <>
            {seats.map((s) => (
              <Card key={s.key}>
                <View style={{ flexDirection: compact ? "column" : "row", gap: 12 }}>
                  <View style={compact ? {} : { flex: 1 }}><Input label="Name" value={s.name} onChangeText={(v) => change(s.key, { name: v })} placeholder="name" /></View>
                  <View style={compact ? {} : { flex: 1 }}><Picker label="Start from" title="Start from a kind" value={s.kind ?? ""} options={KIND_OPTIONS} onChange={(id) => start(s, id)} /></View>
                  <View style={{ alignSelf: "flex-end" }}><IconButton icon="Trash2" label={`Remove ${s.name || "member"}`} onPress={() => setSeats((all) => all.filter((x) => x.key !== s.key))} /></View>
                </View>
                {s.kind === "product" ? <T size="sm" tone="muted">May bring in work: on. What you or your customers ask it for goes to the supervisor. You can switch this off on its card.</T> : null}
                <MemberFields key={s.kind ?? ""} name={s.name} value={s} subjectOnly={s.kind === "product"} models={models.options} allowed={allowed} skills={plan.skills ?? []}
                  onChange={(patch) => change(s.key, { ...patch, ...(patch.model ? { permission: held(patch.model, s.permission) } : {}) })}
                  permissions={<PermissionField member={s.name} model={s.model} value={held(s.model, s.permission) ?? null} onChange={(p) => change(s.key, { permission: pickOf(s.model, p) })} />} />
              </Card>
            ))}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Button label="Add member" icon="Plus" disabled={seats.length >= 12} onPress={() => setSeats((all) => [...all, empty(Date.now())])} />
              {suggested.length ? <Button label="Suggest from this folder" kind="plain" onPress={fill} /> : null}
            </View>
          </>
        ) : null}
      </View>
      <View style={{ gap: 10 }}>
        {run.isError ? <T tone="danger">{errorText(run.error)}</T> : null}
        {claude && signedOut ? <T tone="warning">{`${SIGN_IN}, before you create the team.`}</T> : null}
        <T size="sm" tone="muted">Members commit their work in your repository. A new team lets the supervisor answer their permission requests and passes the risky ones to you, such as production changes and secrets, so the supervisor may approve a normal push.</T>
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 12 }}>
          <Button kind="primary" label="Create team" disabled={!!missing} busy={run.isPending} onPress={() => run.mutate()} />
          <View style={{ flexShrink: 1 }}><T size="sm" tone="muted">{missing ?? (seats.length ? "Only the supervisor starts. Each member starts with its first assignment." : "Only the supervisor starts. It adds members when the work needs them.")}</T></View>
        </View>
      </View>
    </View>
  );
}
