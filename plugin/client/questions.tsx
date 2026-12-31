import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";

import { shownName, type Assignment, type Member } from "../shared/team";
import { questionLine, questionState } from "./status.ts";
import { Tile } from "./tile";
import { T, useUi } from "./ui";

/** What members asked each other for one assignment: one line that opens to the exchange. Nothing when nothing was asked. */
export function Questions({ assignment, members, prefix = "" }: { assignment: Assignment; members: readonly Pick<Member, "name" | "copy">[]; prefix?: string }) {
  const { theme: { colors } } = useUi();
  const [open, setOpen] = useState(false);
  const list = assignment.questions;
  if (!list?.length) return null;
  const line = questionLine(list, members);
  const named = (name: string) => <><Tile name={name} small inText />{shownName(name, members)}</>;
  // The names of `line.who`, each with its tile.
  const names = (of: (q: NonNullable<Assignment["questions"]>[number]) => string) => [...new Set(list.map(of))].map((name, i, all) => <Fragment key={name}>{i ? (i === all.length - 1 ? " and " : ", ") : null}{named(name)}</Fragment>);
  return (
    <View style={{ gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${prefix}${line.who}, ${line.state}`} aria-expanded={open} hitSlop={8} onPress={() => setOpen(!open)} style={({ pressed }) => ({ flexDirection: "row", gap: 5, opacity: pressed ? 0.6 : 1 })}>
        {/* Not stretched to a wrapped line's height, so the arrow turns about its own centre beside the first row. */}
        <View style={{ alignSelf: "flex-start", paddingTop: 2 }}><View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}><Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /></View></View>
        <View style={{ flex: 1, minWidth: 0 }}><T size="sm" tone="muted">{prefix}{names((q) => q.from)}{" asked "}{names((q) => q.to)}{list.length > 1 ? `, ${list.length} questions` : ""}{" · "}<T size="sm" tone={line.tone}>{line.state}</T></T></View>
      </Pressable>
      {open ? (
        <View style={{ gap: 10, paddingLeft: 19 }}>
          {list.map((q, i) => {
            const now = questionState(q.state);
            return (
              <View key={i} style={{ gap: 2 }}>
                <T size="sm" tone="muted">{`${q.id} · `}{named(q.from)}{" asked "}{named(q.to)}{" · "}<T size="sm" tone={now.tone}>{now.text}</T></T>
                <T size="sm" selectable>{q.question}</T>
                {q.answer ? <T size="sm" selectable><T size="sm" tone="muted">{named(q.to)}{": "}</T>{q.answer}</T> : null}
                {q.why ? <T size="sm" tone="muted">{`${q.state === "supervisor" ? "It went there" : "It had gone to the supervisor"} because ${q.why}.`}</T> : null}
              </View>
            );
          })}
          <T size="sm" tone="muted">{`Kept in .team/out/${assignment.id}.questions.md`}</T>
        </View>
      ) : null}
    </View>
  );
}
