// Who decides what Capsule stops: the choice in the team's settings, the card that asks an existing team once, and what the supervisor decided.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSent } from "./asked";
import { readAgain } from "./status.ts";
import { chooseDecides, shownName, USER_DECIDES, type Roster } from "../shared/team";
import { toneOf } from "./states.ts";
import { Tile } from "./tile";
import { ago, Button, Card, errorText, Fold, T, useUi } from "./ui";

const RISKY = Object.values(USER_DECIDES).join("; ");

/** The supervisor's answer, as words around the name of who asked. */
const SAID: Record<string, [string, string]> = { allowed: ["allowed", ""], "said no": ["said no to", ""], "passed to you": ["passed", " to you"] };

function useChoose(workspaceId: string) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(chooseDecides);
  return useMutation({
    mutationFn: (on: boolean) => run({ workspaceId, on }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
}

/** Asked once of a team that never chose. */
export function DecidesCard({ workspaceId }: { workspaceId: string }) {
  const choose = useChoose(workspaceId);
  const sent = useSent(choose);
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold>Let your supervisor answer routine requests?</T>
        <T size="sm" tone="muted">{`Capsule stops pushes, deploys and the like. Your supervisor can answer the normal ones. You still get the risky ones: ${RISKY}.`}</T>
        <T size="sm" tone="muted">Until you choose, you are asked for everything. You can change this in the team's settings.</T>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label="Yes" busy={sent} onPress={() => choose.mutate(true)} />
        <Button label="No, keep asking me" disabled={sent} onPress={() => choose.mutate(false)} />
      </View>
    </Card>
  );
}

export function DecidesChoice({ workspaceId, deciding }: { workspaceId: string; deciding: NonNullable<Roster["deciding"]> }) {
  const { theme: { colors } } = useUi();
  const choose = useChoose(workspaceId);
  const chosen = choose.isPending ? choose.variables : deciding === "on";
  const option = (on: boolean, title: string, sub: string) => (
    <Pressable accessibilityRole="radio" accessibilityLabel={title} accessibilityState={{ checked: chosen === on, disabled: choose.isPending }} aria-checked={chosen === on} disabled={choose.isPending}
      onPress={() => choose.mutate(on)} style={({ pressed }) => ({ flexDirection: "row", gap: 10, paddingVertical: 8, opacity: pressed ? 0.75 : 1 })}>
      <View style={{ paddingTop: 2 }}><Icon name={chosen === on ? "CircleDot" : "Circle"} size={18} color={chosen === on ? colors.accent : colors.foregroundMuted} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <T>{title}</T>
        <T size="sm" tone="muted">{sub}</T>
      </View>
    </Pressable>
  );
  return (
    <View accessibilityRole="radiogroup" style={{ gap: 2 }}>
      <T bold>When Capsule stops a request</T>
      {deciding === "unreadable" ? <T size="sm" tone="danger">The saved choice cannot be read, so you are asked for everything. Choose again.</T> : null}
      {option(true, "The supervisor decides, and I get the risky ones", `To you: ${RISKY}.`)}
      {option(false, "I decide everything", "Every stopped request waits for you.")}
      <T size="sm" tone="muted">Want it different? Say it in your rules below, in your words, for example “Ask me before you merge.”</T>
    </View>
  );
}

export function Judged({ rows, members }: { rows: NonNullable<Roster["judged"]>; members: Roster["members"] }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  return (
    <View style={{ gap: 10 }}>
      <Fold title="What the supervisor decided" open={open} onPress={() => setOpen(!open)} />
      {open ? rows.map((r, i) => {
        const [said, after] = SAID[r.answer] ?? ["answered", ", not confirmed by Paseo"];
        return (
          <Pressable key={i} accessibilityRole="button" accessibilityState={{ expanded: shown === i }} onPress={() => setShown(shown === i ? null : i)} style={{ gap: 2 }}>
            <T size="sm">{`${said} `}<Tile name={r.member} small inText /><T size="sm" bold>{shownName(r.member, members)}</T>{after}<T size="sm" tone="muted">{` · ${ago(r.at)}`}</T></T>
            <T size="sm" mono lines={shown === i ? undefined : 1}>{r.what}</T>
            <T size="sm" tone="muted" lines={shown === i ? undefined : 2}>{r.why}</T>
          </Pressable>
        );
      }) : null}
    </View>
  );
}
