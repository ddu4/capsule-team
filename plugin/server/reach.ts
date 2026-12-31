// Commands that reach another system but only read from it, or only download into the workspace. They pass, and audit.ts lists them as worth a look.
import { relative, resolve } from "node:path";
import { operands, values } from "./cli.ts";
import { bicepBuild, onlyWhere, rawGet, restGet, whatIf, writtenBefore, type Local } from "./clouds.ts";
import type { Part } from "./commands.ts";
import { real, within, type Context } from "./scope.ts";
import { REMOTE_SECRETS } from "./targets.ts";

const REMOTE = /^[a-z][a-z0-9+.-]*:\/\//i, HOST_PATH = /^(?:[\w.-]+@)?[\w-][\w.-]*:(?!\/\/|\\)/;
const WRITES_SQL = /\b(insert|update|delete|merge|drop|create|alter|truncate|call|export|load|grant|revoke|replace)\b/i;

/** What the command reads from, such as `kubectl cluster-info`; undefined if it does more or cannot be told. */
export function readsFar(p: Part, c: Context & { fed?: boolean }): string | undefined {
  const { program, step: { plain } } = p;
  // `xargs` and `parallel` add words that nobody sees. The forms that need every word known then wait, as does any value of the shell.
  const fed = p.step.piped || !!c.fed;
  if (fed && p.args.some((a) => a.open)) return;
  const words = operands(program === "gsutil" ? plain.filter((a) => !/^-[mq]$/.test(a)) : plain).map((w) => w.text), head = words.slice(0, 3).join(" ");
  // Elsewhere nothing that the shell alone knows is let pass.
  if (!/^(az|aws|gcloud|gsutil|kubectl|oc)$/.test(program) && p.args.some((a) => a.open)) return;
  const OWN = /^(\.team|\.m0|\.git)(\/|$)/i, top = real(c.root);
  const local = (w: string) => w !== "-" && !REMOTE.test(w) && !HOST_PATH.test(w) && p.outside(w) === undefined && within(real(resolve(p.step.base, w)), top) && !OWN.test(relative(top, real(resolve(p.step.base, w)))) && relative(top, real(resolve(p.step.base, w))) !== "";
  // Only the first place may be on another system: whatever comes after is where it goes.
  const download = (from: number) => {
    const places = words.slice(from);
    // A copy that deletes local files, or that takes a secret.
    if (plain.some((a) => /^--(delete|del|remove)\b|^--delete-/.test(a) || (program === "gsutil" && /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a))) || places.some((w) => REMOTE_SECRETS.test(w))) return false;
    // An option that names a path is another place that it writes to or reads from. Another endpoint gets the login.
    if (plain.some((a) => /^--(endpoint[a-z-]*|no-verify-ssl|ca-bundle)(=|$)/.test(a))) return false;
    if (plain.some((a) => /^--(log-file|backup-dir|temp-dir|partial-dir|write-batch|only-write-batch|read-batch|files-from|exclude-from|include-from|compare-dest|copy-dest|link-dest|out-format|config|password-file|known-hosts)(=|$)|^-[a-zA-Z]*T$|^-T./.test(a))) return false;
    const known = program === "rsync" ? /^(-[avzrtpqhnPuc]+|--(progress|stats|dry-run|partial|human-readable))$/ : program === "scp" ? /^-[rqpCv]+$/ : undefined;
    if (known && !plain.every((a) => !a.startsWith("-") || known.test(a))) return false;
    return places.length > 1 && places.slice(1).every(local) && !plain.some((a) => /^(-[a-zA-Z]*[eoFJS][a-zA-Z]*|--(rsh|rsync-path|remove-source-files))(=|$)/.test(a));
  };
  // The source may be named by another read, as long as it is written out to be in the cloud.
  const fetches = (from: number, scheme: string) => download(from) && onlyWhere(p, NOTHING, (a) => a.texts[0] === words[from] && a.texts.every((t) => t.startsWith(scheme)));
  switch (program) {
    case "kubectl": case "oc":
      if (!fed && rawGet(p.args)) return `${program} get --raw`;
      return words.length === 1 && /^(cluster-info|api-resources|api-versions)$/.test(words[0]) && onlyWhere(p, /^(--context|-n|--namespace)$/) ? `${program} ${words[0]}` : undefined;
    case "az": return azure(p, head, local, fed);
    case "gcloud": return /^logging read/.test(head) && onlyWhere(p, GCLOUD_WHERE, (a, at) => at > 1 && !plain[at - 1].startsWith("-") && a.texts.every((t) => /^[A-Za-z(][^$`]*[=<>:]/.test(t))) ? "gcloud logging read" : undefined;
    case "consul": return words.length === 1 && words[0] === "members" ? "consul members" : undefined;
    case "ansible": return values(plain, "m", "module-name").join() === "ping" ? "ansible -m ping" : undefined;
    case "helm": return words[0] === "repo" && /^(add|update|list)$/.test(words[1] ?? "") ? `helm repo ${words[1]}` : undefined;
    case "aws": return words[0] === "s3" && /^(cp|sync)$/.test(words[1] ?? "") && fetches(2, "s3://") ? `aws s3 ${words[1]}` : undefined;
    case "gsutil": return /^(cp|rsync)$/.test(words[0] ?? "") && fetches(1, "gs://") ? `gsutil ${words[0]}` : undefined;
    case "azcopy": return /^(copy|cp|sync)$/.test(words[0] ?? "") && download(1) ? `azcopy ${words[0]}` : undefined;
    case "scp": case "rsync": return HOST_PATH.test(words[0] ?? "") && download(0) ? program : undefined;
    case "bq": return bigquery(plain);
    case "gh": return github(words, plain);
    case "curl": return asks(plain) ? "curl -G" : undefined;
  }
}

const NOTHING = /(?!)/;
const AZ_WHERE = /^(-w|--workspaces?|--subscriptions?|-g|--resource-group|--apps?|-a|--analytics-query|-q|--graph-query|-t|--timespan|--start-time|--end-time|--offset|-n|--name|-r|--registry|--repository|--scope|--timeframe)$/;
const GCLOUD_WHERE = /^--(project|folder|organization|billing-account|bucket|location|view|freshness|limit)$/;

/** The reads of az that no word of theirs says are reads. */
function azure(p: Part, head: string, local: Local, fed: boolean): string | undefined {
  if (!fed && restGet(p, local)) return "az rest";
  if (!fed && !writtenBefore(p) && whatIf(p, local)) return "az deployment what-if";
  if (!fed && !writtenBefore(p) && bicepBuild(p, local)) return "az bicep build";
  const what = (fed ? /^(monitor log-analytics query|graph query)( |$)/ : /^(monitor log-analytics query|graph query|costmanagement query|acr show-usage|acr repository show-tags|group exists)( |$)/).exec(head)?.[1];
  // az reads a file for a value that starts with `@`, also after the first `=`.
  if (!what || !p.args.every((a) => a.texts.every((t) => { const file = /^[^=]*=?@(.*)$/s.exec(t)?.[1]; return file === undefined || (!a.open && local(file)); }))) return;
  return onlyWhere(p, AZ_WHERE, (a) => a.texts.every((t) => /^(from|to)=/.test(t))) ? `az ${what}` : undefined;
}

function bigquery(plain: readonly string[]): string | undefined {
  const at = plain.indexOf("query");
  if (at < 0 || plain.slice(0, at).some((a) => !a.startsWith("-"))) return;
  const rest = plain.slice(at + 1), text = rest.filter((a) => !a.startsWith("-")).join(" ");
  if (rest.some((a) => /^--(destination|replace|append|schedule|target|clustering|time_partitioning)/.test(a))) return;
  const dry = rest.filter((a) => /^--(no)?dry_run(=\w+)?$/i.test(a));
  if (dry.length > 1) return; // repeated or conflicting flags: not one clear request
  const on = dry.length === 1 && /^--dry_run(=(true|1|yes))?$/i.test(dry[0]);
  return on || (/^\s*(select|with)\b/i.test(text) && !WRITES_SQL.test(text)) ? "bq query" : undefined;
}

/** `gh api` with GET, or a GraphQL query that is no mutation. */
function github(words: readonly string[], plain: readonly string[]): string | undefined {
  if (words[0] !== "api" || plain.some((a) => /^--input(=|$)/.test(a)) || [...values(plain, "F", "field")].some((f) => /=@/.test(f))) return;
  const method = values(plain, "X", "method").map((m) => m.toUpperCase());
  if (words[1] === "graphql") {
    const queries = [...values(plain, "f", "raw-field"), ...values(plain, "F", "field")].filter((f) => f.startsWith("query="));
    if (queries.length !== 1) return; // two query fields: the later one may be a mutation
    const query = queries[0].slice(6);
    return method.every((m) => m === "POST" || m === "GET") && /^\s*(query\b|\{)/i.test(query) && !/\b(mutation|subscription)\b/i.test(query) ? "gh api graphql" : undefined;
  }
  return method.every((m) => m === "GET") && (method.length || !plain.some((a) => /^(-[fF]|--(raw-)?field)/.test(a))) ? "gh api" : undefined;
}

/** `curl -G` turns the data into a query string, so it only asks. */
function asks(plain: readonly string[]): boolean {
  if (!plain.some((a) => /^-[a-zA-Z]*G|^--get$/.test(a)) || !plain.some((a) => /^--data-urlencode|^-d|^--data/.test(a))) return false;
  // One plain transfer: no config file, no second transfer, no local file as the URL.
  if (plain.some((a) => /^(-[a-zA-Z]*[K:]|--(config|next|url-query|variable|expand-\S*))(=|$)/.test(a) || /^file:/i.test(a)) || plain.filter((a) => /^(https?:\/\/|[\w.-]+\.\w+\/)/i.test(a) || /^--url(=|$)/.test(a)).length > 1) return false;
  if (values(plain, "X", "request").some((m) => !/^(GET|HEAD)$/i.test(m)) || plain.some((a) => /^(-[a-zA-Z]*[FT]|--(form|upload-file|json))(=|$)/.test(a))) return false;
  return !plain.some((a) => /^[\w-]*@|=@/.test(a.replace(/^--?[\w-]+=?/, "")));
}
