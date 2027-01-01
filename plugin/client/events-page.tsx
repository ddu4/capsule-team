// The Events entry of the Team view and the page it opens. server/event-page.ts writes the lines.
import { openExternalUrl, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, View } from "react-native";
import type { z } from "zod";
import { changeEvents, readEvents, type EventsPage, type eventAction, type Roster } from "../shared/team";
import { useAsked } from "./asked";
import { readAgain } from "./status.ts";
import { stateParts } from "./states.ts";
import { TeamColors, Tile } from "./tile";
import { Button, errorText, Fold, Input, T, useUi } from "./ui";

export function EventsEntry({ events, open, onPress }: { events: NonNullable<Roster["events"]>; open: boolean; onPress(): void }) {
  const { theme: { colors } } = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={events.line} aria-expanded={open} onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, borderWidth: 1, borderColor: open ? colors.foregroundMuted : colors.border, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: open ? colors.surface2 : "transparent", opacity: pressed ? 0.7 : 1 })}>
      <View style={{ flex: 1, minWidth: 0 }}><T bold tone={events.bad ? "warning" : "default"}>{events.line}</T></View>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
    </Pressable>
  );
}

type Action = z.infer<typeof eventAction>;
const PAGE = 30;

export function EventsScreen({ roster, onBack }: { roster: Roster; onBack(): void }) {
  const { workspaceId, members } = roster;
  const toast = useToast();
  const queries = useQueryClient();
  const read = useRpc(readEvents), run = useRpc(changeEvents);
  const [all, setAll] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const data = useAsked({ queryKey: ["capsule-events", workspaceId, all, shown], queryFn: () => read({ workspaceId, all, shown }), every: 10_000, placeholderData: (old) => old });
  const act = useMutation({
    mutationFn: (action: Action) => run({ workspaceId, action }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries, ["capsule-events"]),
  });
  const page = data.data?.events;
  return (
    <View style={{ gap: 18 }}>
      <View style={{ flexDirection: "row", marginLeft: -8 }}><Button kind="plain" icon="ArrowLeft" label="Back" onPress={onBack} /></View>
      <View style={{ gap: 4 }}>
        <T size="lg" bold>Events</T>
        <T size="sm" tone="muted">Capsule runs the triggers without a model, sorts out what it has seen, and wakes the receiver, by default the supervisor, only for what is new or has changed.</T>
      </View>
      {data.error ? <T size="sm" tone="danger">{errorText(data.error)}</T> : null}
      {!page ? data.data ? <T tone="muted">There is no team here any more.</T> : data.error ? null : <View style={{ height: 240 }}><Loading /></View> : (
        <>
          {page.problem ? <T tone="danger">{page.problem}</T> : null}
          <SettingsSwitch label="Check for new events" hint={`Off: no trigger runs and no event is sent; what members bring is still sent.${page.on ? " The list stays." : ""}`} testID="capsule-events-on" value={page.on} onValueChange={(on) => act.mutate({ do: "checking", on })} />
          {page.gap ? <T size="sm" tone="warning">{page.gap}</T> : null}
          <TeamColors.Provider value={roster}><CameIn page={page} all={all} onAll={(next) => { setAll(next); setShown(PAGE); }} onMore={() => setShown(Math.min(600, shown + PAGE))} act={act.mutate} /></TeamColors.Provider>
          <Triggers page={page} supervisor={members.find((m) => m.name === "supervisor")?.agentId ?? null} act={act.mutate} busy={act.isPending} />
          <Numbers key={`${page.gather}-${page.limit}`} page={page} act={act.mutate} />
        </>
      )}
    </View>
  );
}

function CameIn({ page, all, onAll, onMore, act }: { page: EventsPage; all: boolean; onAll(all: boolean): void; onMore(): void; act(a: Action): void }) {
  const { theme: { colors } } = useUi();
  const toast = useToast();
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <T bold>Came in</T>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {([["Open", false], ["All", true]] as const).map(([label, value]) => <Button key={label} label={label} kind={all === value ? "secondary" : "plain"} onPress={() => onAll(value)} />)}
        </View>
      </View>
      {page.rows.length ? page.rows.map((r) => (
        <View key={r.n} style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 4 }}>
          <T bold selectable>{r.title}</T>
          <T size="sm" tone="muted">{[r.meta, ...r.marks].join(" · ")}</T>
          {r.quote ? <T size="sm" tone="muted" selectable>{r.quote.join("\n")}</T> : null}
          <T size="sm" tone="muted"><T size="sm" tone={r.tone}>{stateParts(r.state)[0]}</T>{stateParts(r.state)[1]}{r.member ? " · " : null}{r.member ? <Tile name={r.member} small inText /> : null}{r.member}</T>
          {r.link || r.reply || r.open ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {r.link ? <Button label="Open link" onPress={() => void openExternalUrl(r.link!).catch((e) => toast.error(errorText(e)))} /> : null}
              {r.reply ? <Button label="Open answer" onPress={() => void openExternalUrl(r.reply!).catch((e) => toast.error(errorText(e)))} /> : null}
              {r.open ? <Button label="Drop" onPress={() => act({ do: "drop", n: r.n })} /> : null}
            </View>
          ) : null}
        </View>
      )) : <T tone="muted">{all ? "Nothing has come in." : "Nothing is open."}</T>}
      {page.more ? <View style={{ flexDirection: "row" }}><Button kind="plain" label={`${page.more} more`} onPress={onMore} /></View> : null}
    </View>
  );
}

function Triggers({ page, supervisor, act, busy }: { page: EventsPage; supervisor: string | null; act(a: Action): void; busy: boolean }) {
  return (
    <View style={{ gap: 12 }}>
      <T bold>Triggers</T>
      {page.triggers.length ? page.triggers.map((t) => <TriggerRow key={t.name} trigger={t} act={act} busy={busy} />)
        : <T tone="muted">No triggers. Ask the supervisor to watch something, such as new GitHub issues.</T>}
      <AddTrigger supervisor={supervisor} />
    </View>
  );
}

function TriggerRow({ trigger: t, act, busy }: { trigger: EventsPage["triggers"][number]; act(a: Action): void; busy: boolean }) {
  const { theme: { colors } } = useUi();
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [command, setCommand] = useState(false);
  const [error, setError] = useState(false);
  const code = (text: string) => <View style={{ backgroundColor: colors.surface2, borderRadius: 8, padding: 10 }}><T size="sm" mono selectable>{text}</T></View>;
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, gap: 8 }}>
      <SettingsSwitch label={t.what} hint={`${t.how}\n${t.status}`} testID={`capsule-trigger-${t.name}`} value={t.on} onValueChange={(on) => act({ do: "switch", name: t.name, on })} />
      {t.rule ? <T size="sm" tone="muted">{t.rule}</T> : null}
      {t.trouble ? <T size="sm" tone={t.bad ? "warning" : "default"}>{t.trouble}</T> : null}
      <Fold title="Details" open={open} onPress={() => setOpen(!open)} />
      {open ? (
        <View style={{ gap: 8 }}>
          <T size="sm" tone="muted">{`Name: ${t.name}${t.do ? `. The supervisor is told: ${t.do}` : ""}`}</T>
          <Fold title="Command" open={command} onPress={() => setCommand(!command)} />
          {command ? code(t.command) : null}
          {t.error ? <Fold title="Error text" open={error} onPress={() => setError(!error)} /> : null}
          {t.error && error ? code(t.error) : null}
          {removing ? (
            <View style={{ gap: 6 }}>
              <T size="sm">{`Remove ${t.name}? Its open events stay on the list.`}</T>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Button label="Remove" onPress={() => act({ do: "remove", name: t.name })} />
                <Button kind="plain" label="Keep" onPress={() => setRemoving(false)} />
              </View>
            </View>
          ) : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Button label="Check now" disabled={!t.check} busy={busy} onPress={() => act({ do: "check", name: t.name })} />
              <Button label="Remove" onPress={() => setRemoving(true)} />
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

/** What the user types goes into the supervisor's chat as their own message: the supervisor writes the command. */
function AddTrigger({ supervisor }: { supervisor: string | null }) {
  const paseo = usePaseo();
  const toast = useToast();
  const queries = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const send = useMutation({
    mutationFn: async () => {
      if (!supervisor) throw new Error("The supervisor has no chat yet.");
      await paseo.agents.ref(supervisor).send(`Add a trigger. Watch this: ${text.trim()}`, { activeTurnBehavior: "queue" });
    },
    onError: (e) => toast.error(errorText(e)),
    onSuccess: () => { setOpen(false); setText(""); setSent(true); },
    onSettled: () => readAgain(queries),
  });
  if (!open) return (
    <View style={{ gap: 6 }}>
      {sent ? <T size="sm">Sent. The supervisor will set it up and answer in its chat.</T> : null}
      <View style={{ flexDirection: "row" }}><Button icon="Plus" label="Add trigger" onPress={() => { setOpen(true); setSent(false); }} /></View>
    </View>
  );
  return (
    <View style={{ gap: 8 }}>
      <Input label="What should the team watch?" hint="For example: “New issues in our GitHub repository” or “Whether the website answers”." value={text} onChangeText={setText} multiline autoFocus />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label="Send" disabled={!text.trim()} busy={send.isPending} onPress={() => send.mutate()} />
        <Button kind="plain" label="Cancel" onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}

function Numbers({ page, act }: { page: EventsPage; act(a: Action): void }) {
  const [gather, setGather] = useState(String(page.gather));
  const [limit, setLimit] = useState(String(page.limit));
  const changed = gather !== String(page.gather) || limit !== String(page.limit);
  return (
    <View style={{ gap: 8 }}>
      <Input label="Gather for (minutes)" value={gather} onChangeText={setGather} keyboardType="number-pad" />
      <Input label="At most messages a day to each receiver" hint="Each receiver has 6 more for urgent ones. These are not gathered; one that comes back or changes is told again after 30 minutes at the earliest, sooner if it got worse or had been closed as live." value={limit} onChangeText={setLimit} keyboardType="number-pad" />
      {changed ? <View style={{ flexDirection: "row" }}><Button label="Save" onPress={() => act({ do: "numbers", numbers: { gather: whole(gather), limit: whole(limit) } })} /></View> : null}
    </View>
  );
}

/** -1 for what is no whole number, which the server refuses with its own words. */
const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : -1);
