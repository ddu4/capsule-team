// What unfolds under a member: what it is for, and the changes the user can make.
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, Modal, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { changeMember, CLAUDE_USUAL, COMPACT, OWN_SHORTEN, readSettings, setShorten, SHORTEN, type Member, type Roster } from "../shared/team";
import { MemberFields } from "./fields";
import { answersFor, fieldsOf, patchOf, takesAllAway, type Fields } from "./members.ts";
import { useClaude, useModels } from "./models";
import { MemberPermissionField, PermissionRow, useSavePermission } from "./permission-field";
import { bringsHint, hasModes } from "./permissions.ts";
import { claudeNote, cloneShorten, codexShortens, errorLines, providerOf, sightLines } from "./providers.ts";
import { Button, errorText, Lines, Picker, T, UiContext, useUi } from "./ui";

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ width: 80 }}><T size="sm" tone="muted">{label}</T></View>
      <View style={{ flex: 1, minWidth: 0 }}><T size="sm">{children}</T></View>
    </View>
  );
}

const since = (at: string) => (new Date(at).toDateString() === new Date().toDateString() ? "today" : new Date(at).toLocaleDateString());

export function MemberCard({ member: m, roster, extra, onOpen }: { member: Member; roster: Roster; /** More about it, under the rows. */ extra: ReactNode; onOpen?: () => void }) {
  const ui = useUi();
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const model = useModels().data?.byId.get(m.model);
  const { version, signedOut } = useClaude(providerOf(m.model) === "claude");
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(changeMember);
  const change = useMutation({
    mutationFn: (patch: { action: "deactivate" | "activate" } | { action: "change"; brings_work: boolean }) => run({ workspaceId: roster.workspaceId, member: m.name, ...patch }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => queries.invalidateQueries({ queryKey: ["capsule-roster"] }),
  });
  const seat = m.role === "seat", inactive = m.status === "inactive", copy = m.copy;
  const open = onOpen ? <Button kind="plain" icon="ExternalLink" label="Open chat" onPress={onOpen} /> : null;
  return (
    <View style={{ gap: 4, paddingLeft: 36, paddingRight: 10, paddingBottom: 10 }}>
      {editing ? (seat ? <Edit member={m} workspaceId={roster.workspaceId} onDone={() => setEditing(false)} /> : <EditSupervisor member={m} workspaceId={roster.workspaceId} onDone={() => setEditing(false)} />) : (
        <>
          {copy ? <Row label="Clone of">{`${copy.of}, for ${copy.assignment || "one assignment"}. It goes when that ends.`}</Row> : null}
          {seat && !copy ? <Row label="For">{m.about || "not said"}</Row> : null}
          {seat && !copy ? <Row label="Answers for">{inactive ? "nothing now" : answersFor(m) || "nothing"}</Row> : null}
          <Row label="Model">{[model?.label ?? m.model.split("/").pop(), model?.group?.split(" · ")[0], model?.mark, hasModes(providerOf(m.model)) ? null : m.mode].filter(Boolean).join(" · ")}</Row>
          {seat ? <Row label="Skills">{m.skills?.join(", ") || "none"}</Row> : null}
          {inactive || copy ? null : <PermissionRow member={m} workspaceId={roster.workspaceId} />}
          <Lines lines={[...errorLines(m, signedOut), ...sightLines(m, version)]} />
          {m.shorten && !copy && m.model.startsWith("copilot/") ? <Shorten member={m} shorten={m.shorten} workspaceId={roster.workspaceId} /> : null}
          {m.shorten?.claude && !copy && providerOf(m.model) === "claude" ? <ClaudeShorten member={m} shorten={m.shorten} claude={m.shorten.claude} workspaceId={roster.workspaceId} /> : null}
          {m.shorten?.claude && copy && providerOf(m.model) === "claude" ? <CloneShorten name={m.name} of={{ name: copy.of, model: roster.members.find((x) => x.name === copy.of)?.model ?? "" }} at={m.shorten.at} claude={m.shorten.claude} /> : null}
          {!copy && providerOf(m.model) === "codex" && !inactive ? <T size="sm" tone="muted">{codexShortens(m.contextMax)}</T> : null}
          {m.brings_work !== undefined && !inactive ? <SettingsSwitch label="May bring in work" hint={`${bringsHint(m)}${m.brings_work_due ? " Not in effect yet: ready after its current work." : ""}`} testID={`capsule-brings-work-${m.name}`} value={m.brings_work} disabled={change.isPending || !!m.deactivating} onValueChange={(on) => change.mutate({ action: "change", brings_work: on })} /> : null}
          {inactive ? <Row label="Inactive">{`${m.inactiveSince ? `since ${since(m.inactiveSince)}. ` : ""}Its knowledge is kept.`}</Row> : null}
          {extra}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 6, marginLeft: seat && (inactive || m.deactivating) ? 0 : -8 }}>
            {!seat ? <Button kind="plain" label="Edit" onPress={() => setEditing(true)} /> : copy ? null : inactive || m.deactivating ? <Button kind="primary" label="Activate" busy={change.isPending} onPress={() => change.mutate({ action: "activate" })} /> : (
              <>
                <Button kind="plain" label="Edit" onPress={() => setEditing(true)} />
                <Button kind="plain" label="Deactivate" disabled={change.isPending} onPress={() => setAsking(true)} />
              </>
            )}
            <View style={{ flex: 1 }} />
            {open}
          </View>
        </>
      )}
      <Modal title={`Deactivate ${m.name}?`} open={asking} onOpenChange={setAsking}>
        <Modal.Content>
          {/* A compact sheet renders outside this tree, so the context has to be given again. */}
          <UiContext.Provider value={ui}>
            <T>Its knowledge stays. You can activate it again.</T>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Button kind="plain" label="Cancel" onPress={() => setAsking(false)} />
              <Button kind="primary" label="Deactivate" onPress={() => { setAsking(false); change.mutate({ action: "deactivate" }); }} />
            </View>
          </UiContext.Provider>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const size = (n: number) => `${n / 1000}k`;
/** From here on, a GPT model's tokens cost double. */
const GPT_DOUBLE = 272_000;

/** The picker's choice, and what saves it. */
function useSaveShorten(workspaceId: string, member: string) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(setShorten);
  return useMutation({
    mutationFn: (next: number | typeof OWN_SHORTEN) => run({ workspaceId, member, at: next }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => queries.invalidateQueries({ queryKey: ["capsule-roster"] }),
  });
}

function CloneShorten({ name, of, at, claude }: { name: string; of: { name: string; model: string }; at: number; claude: NonNullable<NonNullable<Member["shorten"]>["claude"]> }) {
  const { row, note } = cloneShorten(name, of, at, claude);
  return (
    <View style={{ gap: 4 }}>
      <Row label="Shorten chat at">{row}</Row>
      {note ? <T size="sm" tone="muted">{note}</T> : null}
    </View>
  );
}

/** The size at which Claude Code shortens this member's chat. */
function ClaudeShorten({ member: m, shorten: { at, saved, sizes, window, usual = CLAUDE_USUAL }, claude, workspaceId }: { member: Member; shorten: NonNullable<Member["shorten"]>; claude: NonNullable<NonNullable<Member["shorten"]>["claude"]>; workspaceId: string }) {
  const save = useSaveShorten(workspaceId, m.name);
  const value = save.isPending ? String(save.variables) : claude.own ? OWN_SHORTEN : claude.yours !== undefined ? "yours" : String(at);
  const extra = claudeNote(m.name, claude);
  return (
    <View style={{ gap: 4 }}>
      <Picker label="Shorten chat at" title={`Shorten ${m.name}'s chat at`} value={value}
        options={[
          ...(claude.yours !== undefined ? [{ id: "yours", label: `Your setting · about ${Math.round(claude.yours / 1000)}k` }] : []),
          ...[...new Set([...sizes, usual])].sort((a, b) => a - b).map((s) => ({ id: String(s), label: window ? `${size(s)} · ${Math.round((s / window) * 100)}%` : `${size(s)} tokens`, mark: s === usual ? "usual" : undefined })),
          { id: OWN_SHORTEN, label: "Leave it to Claude Code" },
        ]} onChange={(id) => { if (id !== "yours") save.mutate(id === OWN_SHORTEN ? OWN_SHORTEN : Number(id)); }} />
      {claude.off || (claude.env && !claude.own) ? null : <T size="sm" tone="muted">{claude.own ? "Claude Code decides when to shorten this chat." : "Claude Code shortens this chat at about this size, also in the middle of work. Some detail is lost."}</T>}
      {extra ? <T size="sm" tone="muted">{extra}</T> : null}
      {window === null ? <T size="sm" tone="muted">Larger sizes are offered once this model's window is known, after its first call.</T> : null}
      {!claude.own && !claude.off && !claude.env && claude.yours === undefined && saved !== null && saved !== at ? <T size="sm" tone="muted">{`You chose ${size(saved)}. That does not fit here, so ${size(at)} applies.`}</T> : null}
    </View>
  );
}

/** When Capsule shortens this member's chat before a wake while its cache is still warm. */
function Shorten({ member: m, shorten: { at, saved, sizes, window, luna, usual = COMPACT.warm }, workspaceId }: { member: Member; shorten: NonNullable<Member["shorten"]>; workspaceId: string }) {
  const save = useSaveShorten(workspaceId, m.name);
  // Sizes that fit the model and are left out for Luna.
  const without = luna !== undefined && window ? SHORTEN.filter((s) => s <= window * 0.8 && !sizes.includes(s)) : [];
  return (
    <View style={{ gap: 4 }}>
      <Picker label="Shorten chat at" title={`Shorten ${m.name}'s chat at`} value={String(save.isPending ? save.variables : at)}
        // The usual size stays in the list where it does not fit: it is how a choice is taken back.
        options={[...new Set([...sizes, COMPACT.warm, usual])].sort((a, b) => a - b).map((s) => ({ id: String(s), label: window ? `${size(s)} · ${Math.round((s / window) * 100)}%` : `${size(s)} tokens`, mark: s === usual ? "usual" : undefined }))} onChange={(id) => save.mutate(Number(id))} />
      {window === null && usual > at && saved === null ? <T size="sm" tone="muted">{`${size(usual)} applies once this model's window is known, if it fits.`}</T> : null}
      {window === null ? <T size="sm" tone="muted">Larger sizes are offered once this model's window is known, after its first call.</T> : null}
      {without.length ? <T size="sm" tone="muted">{luna ? `No ${without.map(size).join(" or ")}: this chat can be shortened only up to ${size(luna)}.`
        : `${without.map(size).join(" and ")} are offered once the chat shows that it can be shortened from that size.`}</T> : null}
      {/\/gpt-/.test(m.model) && sizes.some((s) => s > GPT_DOUBLE) ? <T size="sm" tone="muted">{`GPT models cost double for what is above ${size(GPT_DOUBLE)}.`}</T> : null}
      {saved !== null && saved !== at ? <T size="sm" tone="muted">{`You chose ${size(saved)}. That does not fit here, so ${size(at)} applies.`}</T> : null}
    </View>
  );
}

function Edit({ member: m, workspaceId, onDone }: { member: Member; workspaceId: string; onDone(): void }) {
  // What it was when the form opened: only what the user changes from that is saved.
  const [before] = useState(() => fieldsOf(m));
  const [draft, setDraft] = useState<Fields>(before);
  const toast = useToast();
  const queries = useQueryClient();
  const read = useRpc(readSettings), run = useRpc(changeMember);
  const models = useModels();
  const settings = useQuery({ queryKey: ["capsule-settings", workspaceId], queryFn: () => read({ workspaceId }), gcTime: 0 });
  const patch = patchOf(before, draft);
  const savePermission = useSavePermission(workspaceId, m.name);
  const save = useMutation({
    mutationFn: () => run({ workspaceId, member: m.name, action: "change", ...patch! }),
    onSuccess: onDone,
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => queries.invalidateQueries({ queryKey: ["capsule-roster"] }),
  });
  const failed = settings.error ?? models.error;
  const idle = takesAllAway(draft, patch);
  const busy = m.status === "working" || m.status === "starting" || m.status === "compacting";
  return (
    <View style={{ gap: 10, paddingTop: 4 }}>
      {failed ? <T tone="danger">{errorText(failed)}</T> : !settings.data || !models.data ? <View style={{ height: 120 }}><Loading /></View>
        : <MemberFields name={m.name} value={draft} subjectOnly={m.kind === "product"} models={models.data.options} allowed={settings.data.models} skills={settings.data.skills} onChange={(p) => setDraft((d) => ({ ...d, ...p }))}
          permissions={providerOf(draft.model) === providerOf(m.model) ? (
            <View style={{ gap: 4 }}>
              <MemberPermissionField member={m} model={m.model} onChange={savePermission} />
              {hasModes(providerOf(m.model)) ? <T size="sm" tone="muted">A Permissions choice is saved at once, not with Save.</T> : null}
            </View>
          ) : <View style={{ gap: 4 }}><T size="sm" tone="muted">Permissions</T><T size="sm" tone="muted">With the new provider it starts with Capsule’s rules. Save first to pick something else.</T></View>} />}
      {idle ? <T size="sm" tone="muted">A member answers for folders, a subject, or both. To give it neither, deactivate it.</T> : null}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button kind="primary" label="Save" disabled={!patch || idle} busy={save.isPending} onPress={() => save.mutate()} />
        <Button kind="plain" label="Cancel" onPress={onDone} />
      </View>
      {busy ? <T size="sm" tone="muted">{`${m.name} is working. Save applies from its next message.`}</T> : null}
    </View>
  );
}

/** The supervisor's card changes only its permissions: a mode is saved with its warning's confirm button. */
function EditSupervisor({ member: m, workspaceId, onDone }: { member: Member; workspaceId: string; onDone(): void }) {
  const save = useSavePermission(workspaceId, m.name);
  return (
    <View style={{ gap: 10, paddingTop: 4 }}>
      <MemberPermissionField member={m} model={m.model} onChange={save} />
      <View style={{ flexDirection: "row" }}><Button label="Done" onPress={onDone} /></View>
    </View>
  );
}
