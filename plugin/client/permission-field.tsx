// The Permissions field, the warning before a provider mode is saved, the row of a member's card and "Was that you?".
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { answerPermission, memberLabel, setPermission, type Member, type Roster } from "../shared/team";
import { useSent, useShown } from "./asked";
import { readAgain } from "./status.ts";
import { useModels } from "./models";
import { askedCard, hasModes, modeOptions, neverAsks, noModes, permissionRow, pickOption, RULES, RULES_HINT, warningOf, fieldNote, type Line as PermissionLine, type Picked, type ProviderMode } from "./permissions.ts";
import { HOOKS, providerOf } from "./providers.ts";
import { toneOf } from "./states.ts";
import { Tile } from "./tile";
import { Badge, Button, Card, errorText, Lines, Picker, T, UiContext, useUi } from "./ui";

const NO_MODES: readonly ProviderMode[] = [];

function useProvider(model: string) {
  const query = useModels(), models = query.data, provider = providerOf(model);
  return { provider, name: models?.providerNames.get(provider) ?? provider.charAt(0).toUpperCase() + provider.slice(1), modes: models?.modes.get(provider) ?? NO_MODES, refetch: query.refetch };
}

/** Only its confirm button uses the mode. A failure stays in the dialog, so that the pick is not lost. */
function Warning({ member, model, picked, keep, onUse, onClose }: { member: string; model: string; picked: Picked | null; keep: string; onUse(picked: Picked): Promise<unknown> | void; onClose(): void }) {
  const ui = useUi();
  const { provider, name, modes } = useProvider(model);
  const use = useMutation({ mutationFn: async (p: Picked) => onUse(p), onSuccess: onClose });
  const shown = picked && warningOf({ member, provider, providerName: name, label: picked.label, never: neverAsks(picked.mode, modes) });
  const close = () => { use.reset(); onClose(); };
  return (
    <Modal title={shown?.title ?? ""} open={!!picked} onOpenChange={(open) => { if (!open) close(); }}>
      <Modal.Content>
        {/* A compact sheet renders outside this tree, so the context has to be given again. */}
        <UiContext.Provider value={ui}>
          <T>{shown?.body}</T>
          {use.isError ? <T tone="danger">{errorText(use.error)}</T> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
            <Button kind="primary" label={keep} onPress={close} />
            <Button label={shown?.use ?? ""} busy={use.isPending} onPress={() => { if (picked) use.mutate(picked); }} />
          </View>
        </UiContext.Provider>
      </Modal.Content>
    </Modal>
  );
}

/** Where a member's model is chosen. `value`: the mode picked for it, null for Capsule's rules. `onChange` gets a mode only after its warning. */
export function PermissionField({ member, model, value, note, onChange }: { member: string; model: string; value: Picked | null; /** What the chat of a member that exists shows. */ note?: PermissionLine[]; onChange(picked: Picked | null): Promise<unknown> | void }) {
  const toast = useToast();
  const { provider, name, modes, refetch } = useProvider(model);
  const [asking, setAsking] = useState<Picked | null>(null);
  const shown = useShown();
  // Just after a start of Paseo the modes are not listed yet; ask again while the field waits for them.
  const waiting = hasModes(provider) && !modes.length;
  useEffect(() => {
    if (!waiting || !shown) return;
    const timer = setInterval(() => void refetch(), 5000);
    return () => clearInterval(timer);
  }, [waiting, shown, refetch]);
  if (!model) return null;
  return (
    <View style={{ gap: 4 }}>
      <T size="sm" tone="muted">Permissions</T>
      {!hasModes(provider) ? (
        <>
          <T tone="muted">Nothing to pick</T>
          <Lines lines={[{ text: noModes(provider, name), warn: true }]} />
        </>
      ) : (
        <>
          <Picker title={`Permissions for ${member === "supervisor" ? "the supervisor" : member || "this member"}`} value={value ? `mode:${value.mode}` : "rules"} placeholder={value?.label}
            options={modeOptions(provider, name, modes)}
            onChange={(id) => {
              const { ask, save } = pickOption(id, value, modes);
              if (save === null) void Promise.resolve(onChange(null)).catch((e) => toast.error(errorText(e)));
              if (ask) setAsking(ask);
            }} />
          {!modes.length ? <T size="sm" tone="warning">{`Paseo has not listed ${name}’s modes yet. Try again in a moment.`}</T> : null}
          {note ? note.map((l) => <T key={l.text} size="sm" tone={l.tone}>{l.text}</T>)
            : value ? <T size="sm" tone="warning">With this mode, Capsule’s rules are off.</T> : <T size="sm" tone="muted">{provider === "claude" ? `${RULES_HINT} ${HOOKS}` : RULES_HINT}</T>}
        </>
      )}
      <Warning member={member} model={model} picked={asking} keep={value ? `Keep ${value.label}` : `Keep ${RULES}`} onUse={onChange} onClose={() => setAsking(null)} />
    </View>
  );
}

/** Saves a choice for a member of a team that exists. Only these screens call it. */
export function useSavePermission(workspaceId: string, member: string) {
  const run = useRpc(setPermission);
  const queries = useQueryClient();
  return async (picked: { mode: string } | null) => {
    try { await run({ workspaceId, member, mode: picked?.mode ?? null }); }
    finally { void readAgain(queries); }
  };
}

export function PermissionRow({ member: m, workspaceId }: { member: Member; workspaceId: string }) {
  const toast = useToast();
  const { name, modes } = useProvider(m.model);
  const save = useSavePermission(workspaceId, m.name);
  const [asking, setAsking] = useState<Picked | null>(null);
  const run = useMutation({ mutationFn: () => save(null), onError: (e) => toast.error(errorText(e)) });
  const row = permissionRow(m, name, modes);
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ width: 80 }}><T size="sm" tone="muted">Permissions</T></View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T size="sm">{row.value}</T>
        {row.lines.map((l) => <T key={l.text} size="sm" tone={l.tone}>{l.text}</T>)}
        {row.buttons.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 }}>
            {row.buttons.map((b) => <Button key={b.label} label={b.label} busy={run.isPending} onPress={() => (b.mode === null ? run.mutate() : setAsking({ mode: b.mode, label: b.modeLabel! }))} />)}
          </View>
        ) : null}
      </View>
      <Warning member={m.name} model={m.model} picked={asking} keep={`Keep ${RULES}`} onUse={save} onClose={() => setAsking(null)} />
    </View>
  );
}

/** The field of a member that exists, with what its chat shows. */
export function MemberPermissionField({ member: m, model, onChange }: { member: Member; model: string; onChange(picked: Picked | null): Promise<unknown> | void }) {
  const { name, modes } = useProvider(m.model);
  return <PermissionField member={m.role === "supervisor" ? "supervisor" : m.name} model={model} value={m.permissions?.chosen ?? null} note={fieldNote(m, name, modes)} onChange={onChange} />;
}

/** On the member's line in the list, so that it shows without opening the card. */
export function PermissionBadge({ member: m }: { member: Member }) {
  const { name, modes } = useProvider(m.model);
  const { badge } = permissionRow(m, name, modes);
  return badge ? <Badge label={badge} tone="warning" /> : null;
}

/** A mode was seen in Paseo that the user did not pick here. */
export function AskedCard({ member: m, roster, openAgent }: { member: Member; roster: Roster; openAgent?: (id: string) => void }) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(answerPermission);
  const { name, modes } = useProvider(m.model);
  const ask = m.permissions!.ask!;
  const answer = useMutation({
    mutationFn: (use: boolean) => run({ workspaceId: roster.workspaceId, member: m.name, mode: ask.mode, use }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const sent = useSent(answer);
  const shown = askedCard(m, name, modes, memberLabel(m));
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold><Tile name={m.name} inText />{shown.title}</T>
        <T size="sm" tone="muted">{shown.holds}</T>
      </View>
      <T size="sm">{shown.body}</T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label={shown.keep} busy={sent} onPress={() => answer.mutate(false)} />
        <Button label={shown.use} disabled={sent} onPress={() => answer.mutate(true)} />
        {m.agentId && openAgent ? <Button kind="plain" label="Open chat" onPress={() => openAgent(m.agentId!)} /> : null}
      </View>
    </Card>
  );
}
