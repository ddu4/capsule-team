// The Metrics entry of the Team view and the page it opens. To read only; client/metrics.ts says what it shows.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { readMetrics, type MetricsPage, type MetricsSums, type Roster } from "../shared/team";
import { entryLine, entryTitle, FIRST_JOBS, isBehind, jobLines, metricsQuery, MORE_JOBS, viewOf, type Bar, type CostPart, type JobFilter, type JobLine, type JobPart, type MemberPart, type Stat, type Versions } from "./metrics.ts";
import { Across, HatchKey, Stack, TeamColors, Tile } from "./tile";
import { Button, errorText, Link, T, useUi } from "./ui";

export function MetricsEntry({ sums, open, onPress }: { sums: MetricsSums; open: boolean; onPress(): void }) {
  const { theme: { colors } } = useUi();
  return (
    <View style={{ gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={entryTitle(sums)} aria-expanded={open} onPress={onPress}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, borderWidth: 1, borderColor: open ? colors.foregroundMuted : colors.border, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: open ? colors.surface2 : "transparent", opacity: pressed ? 0.7 : 1 })}>
        <T bold>{entryTitle(sums)}</T>
        <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
      </Pressable>
      <T size="sm" tone="muted">{sums.week ?? entryLine(sums)}</T>
    </View>
  );
}

/** Read when it is open, and again when the Team view says that something changed. */
export function MetricsScreen({ roster, onBack }: { roster: Roster; onBack(): void }) {
  const { workspaceId, metrics } = roster;
  const read = useRpc(readMetrics);
  const versions = useRef<Versions>({}).current;
  versions.seen = metrics?.version;
  const all = useQuery(metricsQuery(workspaceId, versions, () => read({ workspaceId })));
  const { refetch, isFetching } = all;
  useEffect(() => { if (isBehind(versions, isFetching)) void refetch(); }, [metrics?.version, isFetching, refetch, versions]);
  const page = all.data?.metrics;
  return (
    <View style={{ gap: 14 }}>
      <View style={{ flexDirection: "row", marginLeft: -8 }}><Button kind="plain" icon="ArrowLeft" label="Back" onPress={onBack} /></View>
      <T size="lg" bold>Metrics</T>
      {all.error ? <T size="sm" tone={page ? "muted" : "danger"}>{page ? `These are the numbers from before. Renewing them failed: ${errorText(all.error)}` : errorText(all.error)}</T> : null}
      {roster.budget?.about ? <Rule title="Budget"><View style={{ gap: 4 }}>{roster.budget.about.map((l) => <T key={l} size="sm" tone="muted">{l}</T>)}</View></Rule> : null}
      {page ? <TeamColors.Provider value={roster}><Page page={page} seats={roster.members.filter((m) => m.role === "seat" && !m.copy && m.status !== "inactive").length} /></TeamColors.Provider> : all.data ? <T tone="muted">There is no team here any more.</T> : all.error ? null : <View style={{ height: 240 }}><Loading /></View>}
    </View>
  );
}

function Page({ page, seats }: { page: MetricsPage; seats: number }) {
  const { compact } = useUi();
  const [width, setWidth] = useState<number>();
  const narrow = width === undefined ? compact : width < 560;
  const view = viewOf(page, seats);
  return (
    <View style={{ gap: 14 }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <View style={{ gap: 2 }}>
        <T size="sm" tone="muted">{view.subtitle}</T>
        {view.counted ? <T size="sm" tone="muted">{view.counted}</T> : null}
      </View>
      {page.used ? <Used used={page.used} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginHorizontal: -10, rowGap: 24, marginTop: 8 }}>
        {view.stats.map((s) => <StatBlock key={s.label} stat={s} axis={view.axis} width={narrow ? "50%" : view.stats.length === 3 ? "33.3%" : "25%"} />)}
      </View>
      {view.daysNote ? <T size="sm" tone="muted">{view.daysNote}</T> : null}
      {view.cost ? <CostSection cost={view.cost} narrow={narrow} axis={view.axis} /> : null}
      <Members part={view.members} narrow={narrow} />
      <Jobs page={page} part={view.jobs} narrow={narrow} />
    </View>
  );
}

/** What the line under the entry says, one figure each with what kind of figure it is and what it misses. */
function Used({ used }: { used: NonNullable<MetricsPage["used"]> }) {
  return (
    <Rule title={used.title}>
      <View style={{ gap: 6 }}>
        {used.rows.map((row) => (
          <View key={row.label}>
            <T selectable>{row.value}</T>
            <T size="sm" tone="muted">{row.label}</T>
          </View>
        ))}
        {used.notes.map((note) => <T key={note} size="sm" tone="muted">{note}</T>)}
      </View>
    </Rule>
  );
}

function Rule({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  const { theme: { colors } } = useUi();
  return (
    <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 16, marginTop: 8, gap: 10 }}>
      <View style={{ gap: 2 }}>
        <T bold>{title}</T>
        {note ? <T size="sm" tone="muted">{note}</T> : null}
      </View>
      {children}
    </View>
  );
}

const TALL = 52, COST_TALL = 160;
/** One column for each day. */
function Bars({ bars, axis, height = TALL }: { bars: Bar[]; axis?: [string, string]; height?: number }) {
  const { theme: { colors } } = useUi();
  const numbers = bars.some((b) => b.text), days = bars.some((b) => b.day);
  return (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: bars.length > 7 ? 2 : 5 }}>
        {bars.map((b, i) => (
          <View key={i} style={{ flex: 1, minWidth: 0, justifyContent: "flex-end", alignItems: "stretch" }}>
            {numbers ? <Text numberOfLines={b.text.endsWith("¢") ? undefined : 1} style={{ textAlign: "center", marginHorizontal: b.text.endsWith("¢") ? -2.5 : 0, fontSize: 11, lineHeight: 16, color: b.height === null ? colors.foregroundMuted : colors.foreground }}>{b.text}</Text> : null}
            {/* A day before, or only part of one, is narrow and not pale: a pale color cannot be told from the background. */}
            <View style={{ width: b.faded ? "55%" : "100%", alignSelf: "center" }}>
              {b.parts ? <Stack parts={b.parts} height={height} />
                : <View style={{ height: b.height === null ? 0 : Math.max(1, b.height * height), backgroundColor: colors.foregroundMuted, borderTopLeftRadius: 2, borderTopRightRadius: 2 }} />}
            </View>
          </View>
        ))}
      </View>
      {days ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 5, borderTopWidth: 1, borderColor: colors.border, paddingTop: 2 }}>
          {axis ? axis.map((d) => <Text key={d} style={{ fontSize: 11, color: colors.foregroundMuted }}>{d}</Text>)
            : bars.map((b, i) => <Text key={i} numberOfLines={1} style={{ flex: 1, textAlign: "center", fontSize: 11, color: colors.foregroundMuted }}>{b.day}</Text>)}
        </View>
      ) : null}
    </View>
  );
}

function StatBlock({ stat, axis, width }: { stat: Stat; axis?: [string, string]; width: `${number}%` }) {
  const { theme: { colors } } = useUi();
  return (
    <View style={{ width, paddingHorizontal: 10, gap: 2 }}>
      <Text numberOfLines={1} style={{ fontSize: 26, lineHeight: 34, fontWeight: "600", color: colors.foreground }}>
        {stat.value}{stat.unit ? <Text style={{ fontSize: 14, fontWeight: "500" }}>{` ${stat.unit}`}</Text> : null}
      </Text>
      <T size="sm">{stat.label}</T>
      {stat.second ? <T size="sm">{stat.second}</T> : null}
      {stat.notes.map((n) => <T key={n} size="sm" tone="muted">{n}</T>)}
      {stat.bars ? <View style={{ marginTop: "auto", paddingTop: 12 }}><Bars bars={stat.bars} axis={axis} /></View> : null}
    </View>
  );
}

function CostSection({ cost, narrow, axis }: { cost: CostPart; narrow: boolean; axis?: [string, string] }) {
  const { theme: { colors } } = useUi();
  const said = (b: { total: string; why?: string }) => (b.why ? `${b.total} · ${b.why}` : b.total);
  const chart = (bars: Bar[], label: string) => (
    <View style={{ flex: narrow ? undefined : 1, gap: 4 }}>
      <Bars bars={bars} axis={axis} height={COST_TALL} />
      <T size="sm" tone="muted">{label}</T>
    </View>
  );
  const side = { flexDirection: narrow ? "column" : "row", alignItems: narrow ? "stretch" : "flex-end", gap: narrow ? 18 : 32 } as const;
  const column = (text: string, muted?: boolean) => <View style={{ width: 72, alignItems: "flex-end" }}><T size="sm" tone={muted ? "muted" : "default"}>{text}</T></View>;
  return (
    <Rule title="Cost" note={said(cost)}>
      {cost.dollars ? <View style={{ marginTop: -8, gap: 2 }}><T size="sm" tone="muted">{said(cost.dollars)}</T></View> : null}
      {cost.note ? <T size="sm" tone="muted">{cost.note}</T> : null}
      {said(cost).includes("AIU") ? <T size="sm" tone="muted">AIU are Copilot's units of use.</T> : null}
      {cost.legend.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 6 }}>
          {cost.legend.map((name) => <View key={name} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}><Tile name={name} /><T size="sm">{name}</T></View>)}
        </View>
      ) : null}
      {cost.dollars && (cost.perDay || cost.dollars.perDay) ? (
        <View style={side}>
          {cost.perDay ? chart(cost.perDay, cost.perDayLabel) : null}
          {cost.dollars.perDay ? chart(cost.dollars.perDay, cost.dollars.perDayLabel) : null}
        </View>
      ) : null}
      {cost.table ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", gap: 12 }}><View style={{ flex: 1 }}><T size="sm" tone="muted">What it went to</T></View>{column("AIU", true)}{column("$", true)}</View>
          {cost.table.map((k) => (
            <View key={k.label} style={{ gap: 2 }}>
              <View style={{ flexDirection: "row", gap: 12 }}><View style={{ flex: 1 }}><T size="sm">{k.label}</T></View>{column(k.aiu)}{column(k.usd)}</View>
              {k.why ? <T size="sm" tone="muted">{k.why}</T> : null}
            </View>
          ))}
        </View>
      ) : null}
      {!cost.dollars && (cost.perDay || cost.kinds) ? (
        <View style={side}>
          {cost.perDay ? chart(cost.perDay, cost.perDayLabel) : null}
          {cost.kinds ? (
            <View style={{ flex: narrow ? undefined : 1, gap: 8 }}>
              {cost.kinds.map((k) => (
                <View key={k.label} style={{ gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                    <View style={{ width: 90 }}><T size="sm">{k.label}</T></View>
                    <View style={{ flex: 1 }}>
                      {k.parts.length ? <Across parts={k.parts} height={18} letters />
                        : <View style={{ width: `${Math.round(k.size * 100)}%`, height: 10, borderRadius: 2, backgroundColor: colors.foregroundMuted }} />}
                    </View>
                    <View style={{ minWidth: 44, alignItems: "flex-end" }}><T size="sm">{k.text}</T></View>
                  </View>
                  {k.why ? <T size="sm" tone="muted">{k.why}</T> : null}
                </View>
              ))}
              <T size="sm" tone="muted">{cost.kindsLabel}</T>
            </View>
          ) : null}
        </View>
      ) : null}
    </Rule>
  );
}

function Members({ part, narrow }: { part: MemberPart; narrow: boolean }) {
  const cell = (text: string, width: number, muted?: boolean) => <View style={{ width, alignItems: "flex-end" }}><T size="sm" tone={muted ? "muted" : "default"}>{text}</T></View>;
  // Two bills have no bar and no share. The dollar columns need the room of "Share".
  const barred = !(part.cost && part.dollars) && (part.cost || part.dollars), share = part.cost && !part.dollars;
  const gap = part.dollars && narrow ? 8 : 12, finished = part.dollars ? 80 : 92;
  return (
    <Rule title="Members">
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap }}>
          <View style={{ flex: 1, minWidth: 0 }}><T size="sm" tone="muted">Member</T></View>
          {barred && !narrow ? <View style={{ width: 128, flexDirection: "row", alignItems: "center", gap: 5 }}><T size="sm" tone="muted">Cost, with corrections</T><HatchKey /></View> : null}
          {part.cost ? cell("AIU", part.dollars ? 44 : 56, true) : null}
          {share ? cell("Share", 44, true) : null}
          {part.dollars ? cell("$", 52, true) : null}
          {part.dollars ? cell("Tokens", 48, true) : null}
          {part.dollars ? cell("Cache", 40, true) : null}
          {part.worked && !narrow ? cell("Worked", 62, true) : null}
          {!narrow ? cell("Finished", finished, true) : null}
        </View>
        {part.rows.map((r) => (
          <View key={r.name} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}><Tile name={r.name} /><View style={{ flexShrink: 1 }}><T bold lines={1}>{r.name}</T></View></View>
                {narrow || r.sub === "not started" ? <T size="sm" tone="muted">{r.sub}</T> : null}
              </View>
              {barred && !narrow ? <View style={{ width: 128 }}><Across parts={r.bar} height={16} /></View> : null}
              {part.cost ? cell(r.cost, part.dollars ? 44 : 56) : null}
              {share ? cell(r.share, 44, true) : null}
              {part.dollars ? cell(r.usd, 52) : null}
              {part.dollars ? cell(r.tokens, 48) : null}
              {part.dollars ? cell(r.cache, 40, true) : null}
              {part.worked && !narrow ? cell(r.worked, 62) : null}
              {!narrow ? cell(r.done, finished) : null}
            </View>
            {barred && narrow ? <Across parts={r.bar} height={16} /> : null}
            {r.notes.map((n) => <T key={n} size="sm" tone="muted">{n}</T>)}
          </View>
        ))}
        {part.notes.map((n) => <T key={n} size="sm" tone="muted">{n}</T>)}
      </View>
    </Rule>
  );
}

function Jobs({ page, part, narrow }: { page: MetricsPage; part: JobPart; narrow: boolean }) {
  const { theme: { colors } } = useUi();
  const [filter, setFilter] = useState<JobFilter>("latest");
  const [shown, setShown] = useState(FIRST_JOBS);
  const chosen = part.filters.some(([f]) => f === filter) ? filter : "latest";
  const rows = jobLines(page, chosen);
  return (
    <Rule title={part.title} note={part.about}>
      {part.why ? <T size="sm" tone="muted">{`For every job: ${part.why}`}</T> : null}
      {part.filters.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {part.filters.map(([key, label]) => {
            const on = key === chosen;
            return (
              <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} onPress={() => { setFilter(key); setShown(FIRST_JOBS); }}
                style={({ pressed }) => ({ borderWidth: 1, borderColor: on ? colors.foreground : colors.border, backgroundColor: on ? colors.surface2 : "transparent", borderRadius: 99, paddingHorizontal: 10, paddingVertical: 3, opacity: pressed ? 0.6 : 1 })}>
                <T size="sm" bold={on}>{label}</T>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {chosen === "problems" && part.problemsNote ? <T size="sm" tone="muted">{part.problemsNote}</T> : null}
      {rows.slice(0, shown).map((j) => <JobRow key={j.id} job={part.why ? { ...j, why: undefined } : j} narrow={narrow} />)}
      {rows.length > shown ? <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label={`${rows.length - shown} more`} open={false} onPress={() => setShown(shown + MORE_JOBS)} /></View> : null}
    </Rule>
  );
}

function JobRow({ job: j, narrow }: { job: JobLine; narrow: boolean }) {
  return (
    <View style={{ flexDirection: "row", gap: 16 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <T lines={2}>{j.title}</T>
        <T size="sm" tone="muted">{`${j.id} · `}<Tile name={j.seat} small inText />{`${j.seat} · ${j.when}`}{j.problems ? <T size="sm" tone={j.bad ? "warning" : "default"}>{` · ${j.problems}`}</T> : null}</T>
        {j.why ? <T size="sm" tone="muted">{j.why}</T> : null}
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <T>{j.cost || j.time}</T>
        {j.cost ? <T size="sm" tone="muted">{j.time}</T> : null}
        {j.parts.length ? <View style={{ width: narrow ? 78 : 112, marginTop: 4 }}><Across parts={j.parts} height={5} end /></View> : null}
      </View>
    </View>
  );
}
