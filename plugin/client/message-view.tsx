// Draws the messages of messages.ts in a chat: a card for what needs attention, a line for the rest. Agents still get and see the text.
import { openExternalUrl, useAgent, useRpc, type PluginClientContext, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { findCommits, messageFacts, shownName } from "../shared/team";
import { needsAttention, part, readMessage, type Assignment, type Note, type Part, type Report } from "./messages.ts";
import { NOTE_STATE, STATUS, toneOf } from "./states.ts";
import { Card, errorText, Link, Rich, T, UiContext, useColor } from "./ui";

const KIND = "message", VERSION = 1;
type Tone = Parameters<ReturnType<typeof useColor>>[0];
type Open = (target: Parameters<ReturnType<PluginClientContext["workspaceLayout"]>["open"]>[0]) => void;
const k = (n: number) => `${Math.round(n / 1000)}k`;
const plain = (type: string) => type.charAt(0).toUpperCase() + type.slice(1);

export function addMessages(client: PluginClientContext) {
  client.addTimelineTransformer({
    id: "messages", query: { itemType: "user_message" },
    transform({ item }) {
      const parts = item.images?.length ? null : readMessage(item.text);
      return parts ? { items: parts.map((data) => ({ type: "plugin", kind: KIND, version: VERSION, data })) } : undefined;
    },
  });
  client.addTimelineRenderer({ kind: KIND, version: VERSION, schema: part, Component: (props) => <Message {...props} client={client} /> });
}

function Message({ item: { data }, agentId, host, theme, layout, timestamp, client }: PluginTimelineItemProps<Part> & { client: PluginClientContext }) {
  const toast = useToast();
  const workspaceId = useAgent(agentId, (a) => a.workspaceId);
  const read = useRpc(messageFacts);
  const facts = useQuery({ queryKey: ["capsule-facts", host.id, agentId], queryFn: () => read({ agentId }), staleTime: 10_000 }).data;
  const open: Open = (target) => {
    try {
      if (!workspaceId) throw new Error("This chat has no workspace.");
      client.workspaceLayout(workspaceId).open(target);
      // On the Team screen the workspace is behind it.
      void openExternalUrl(`paseo://h/${encodeURIComponent(host.id)}/workspace/${encodeURIComponent(workspaceId)}`);
    } catch (e) { toast.error(errorText(e)); }
  };
  const title = data.kind === "note" ? undefined : facts?.titles[data.id];
  const size = data.kind === "note" && data.compacted ? facts?.compactions.findLast((c) => Date.parse(c.at) <= timestamp.getTime()) : undefined;
  return (
    <UiContext.Provider value={{ theme, compact: layout.compact }}>
      {data.kind === "report" ? <ReportView report={data} title={title} seat={shownName(data.seat, facts?.members)} agentId={agentId} hostId={host.id} open={open} />
        : data.kind === "assignment" ? <AssignmentView work={data} title={title} />
          : <NoteView note={data} title={data.compacted ? `Compacted${size ? `, ${k(size.before)} to ${k(size.after)} tokens` : ""}. Role and open work were sent again.` : data.title} />}
    </UiContext.Provider>
  );
}

const name = (id: string, revision: number | null) => (revision && revision > 1 ? `${id}\u00a0r${revision}` : id);

/** Icon, heading, body and what can be unfolded or opened. */
function Row({ icon, tone, heading, message, fold, links, children }: { icon: string; tone: Tone; heading: ReactNode; message: Part; fold: string; links?: ReactNode; children?: ReactNode }) {
  const color = useColor();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ paddingTop: 2 }}><Icon name={icon} size={16} color={color(tone)} /></View>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        {heading}
        {children}
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16 }}>
          <Link icon="ChevronRight" label={fold} open={open} onPress={() => setOpen(!open)} />
          {links}
        </View>
        {open ? message.sections.map((s, i) => (
          <View key={i} style={{ gap: 2, paddingVertical: 4 }}>
            {s.label ? <T size="sm" tone="muted">{s.label}</T> : null}
            <T selectable><Rich text={s.text} /></T>
          </View>
        )) : null}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="Copy message" hitSlop={10} onPress={() => void copyText(message.raw).then(() => toast.show("Copied"), (e) => toast.error(errorText(e)))} style={({ pressed }) => ({ paddingTop: 2, height: 22, opacity: pressed ? 0.5 : 1 })}>
        <Icon name="Copy" size={14} color={color("muted")} />
      </Pressable>
    </View>
  );
}

function ReportView({ report: r, title, seat, agentId, hostId, open }: { report: Report; title?: string; seat: string; agentId: string; hostId: string; open: Open }) {
  const find = useRpc(findCommits);
  const commits = useQuery({ queryKey: ["capsule-commits", hostId, agentId, r.hashes.join()], enabled: r.hashes.length > 0, staleTime: Infinity, queryFn: () => find({ agentId, hashes: r.hashes }) }).data?.commits ?? [];
  const card = needsAttention(r);
  const { icon, state, label } = card ? STATUS[r.status] : { icon: "CircleCheck", state: "done" as const, label: "" };
  const tone = toneOf(state);
  const color = useColor();
  const heading = (
    <View>
      {card ? <T size="content" bold><T size="content" bold tone={tone}>{label}</T>{`  ${seat}  `}<T size="sm" tone="muted">{name(r.id, r.revision)}</T></T>
        : <T bold>{`${seat} `}<T bold tone={tone}>finished</T>{` ${name(r.id, r.revision)}`}{title ? <T tone="muted">{`  ${title}`}</T> : null}</T>}
      {card && title ? <T size="sm" tone="muted">{title}</T> : null}
    </View>
  );
  const row = (
    <Row icon={icon} tone={tone} heading={heading} message={r} fold="Details" links={<Link icon="FileText" label="Full report" onPress={() => open({ panelId: "paseo/file", params: { path: r.file } })} />}>
      {r.question ? <T size="content" selectable><Rich text={r.question} /></T> : null}
      <T size={r.question ? "base" : "content"} tone={r.question ? "muted" : "default"} lines={card ? 3 : 2}><Rich text={r.result} /></T>
      {r.checks && !r.tests ? <T size="sm" tone="muted" lines={2}>Checks: <Rich text={r.checks} /></T> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 16 }}>
        {r.tests ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Icon name={r.tests.failed ? "X" : "Check"} size={14} color={color(toneOf(r.tests.failed ? "failed" : "done"))} />
            <T size="sm" tone={toneOf(r.tests.failed ? "failed" : "done")}>{`${r.tests.passed} passed${r.tests.failed ? `, ${r.tests.failed} failed` : ""}`}</T>
          </View>
        ) : null}
        {commits.map((sha) => <Link key={sha} icon="GitCommitHorizontal" label={sha.slice(0, 7)} onPress={() => open({ panelId: "paseo/commit-diff", params: { sha } })} />)}
        {r.learned ? <T size="sm" tone="muted">{`${r.learned} ${r.learned === 1 ? "lesson" : "lessons"} saved`}</T> : null}
      </View>
    </Row>
  );
  return card ? <Card tone={tone}>{row}</Card> : row;
}

function AssignmentView({ work: a, title }: { work: Assignment; title?: string }) {
  const facts = [a.type, a.depth, a.acceptance ? `${a.acceptance} check${a.acceptance === 1 ? "" : "s"}` : a.followUp ? "checks as before" : ""].filter(Boolean).join(" · ");
  return (
    <Row icon="ArrowRight" tone={toneOf("routine")} message={a} fold="Request, checks and context" heading={<T bold>{`${a.followUp ? "Follow-up" : "Assignment"} ${name(a.id, a.revision)}`}{title ? <T tone="muted">{`  ${title}`}</T> : null}</T>}>
      <T size="content" lines={2}><Rich text={a.ask} /></T>
      {facts ? <T size="sm" tone="muted">{plain(facts)}</T> : null}
    </Row>
  );
}

const NoteView = ({ note: n, title }: { note: Note; title: string }) => n.card ? <Card tone={toneOf(NOTE_STATE[n.tone])}>{noteRow(n, title)}</Card> : noteRow(n, title);
const noteRow = (n: Note, title: string) => (
  <Row icon={n.icon} tone={toneOf(NOTE_STATE[n.tone])} message={n} fold={n.fold} heading={<T tone={n.tone === "muted" && !n.lines.length ? "muted" : "default"}>{title}</T>}>
    {n.lines.map((line, i) => <T key={i} size="sm" tone="muted" lines={3}><Rich text={line} /></T>)}
  </Row>
);
