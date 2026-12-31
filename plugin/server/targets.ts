// Permissions for good for one target on another system: a host, a cluster and namespace, a database host, a project. A different target is a different key, so it asks again.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { values } from "./cli.ts";
import { CHANGES_DATA } from "./programs.ts";
import type { Grant } from "./standing.ts";

type Args = readonly { text: string; open: boolean }[];
const NAME = /^[\w.:/@=-]+$/, HOST = /^([\w.-]+@)?[A-Za-z0-9][\w.-]*$/;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const grant = (key: unknown[], text: string): Grant => ({ key: JSON.stringify(key), text, files: [] });

/** `stdin`: it reads a script that the command line does not show. */
export function onTarget(program: string, args: Args, stdin: boolean): Grant | undefined {
  if (args.some((a) => a.open)) return;
  const words = args.map((a) => a.text);
  if (program === "ssh") return ssh(words);
  if (/^(kubectl|oc)$/.test(program)) return words[0] === "config" ? switchTo(program, words) : kube(program, words);
  if (/^(az|gcloud)$/.test(program) || (program === "oc" && words[0] === "project")) return switchTo(program, words);
  if (/^(psql|mysql|redis-cli)$/.test(program) && !stdin) return database(program, words);
}

export const REMOTE_SECRETS = /\.env|\.my\.|\.cnf\b|\bproc\/|environ|\.pgpass|\.npmrc|\.pypirc|\.gnupg|\.[a-z_]*history\b|fish_history|(?:^|\s)history(?:\s|$)|id_rsa|id_ed25519|\.pem|\.key\b|passwd|shadow|credential|secret|token(?!iz)|password|\.ssh|\.aws|\.netrc|\.kube|\.docker|\.\./i;
const LETTERS = /^-[a-zA-Z0-9]+$/, NONE = /^$/;
// Remote commands that only look: the flags each may have, and whether it takes plain names or paths after them.
const REMOTE: Record<string, { flags: RegExp; names: boolean; first?: RegExp }> = {
  ls: { flags: /^-[lahRtSrF1]+$/, names: true }, cat: { flags: LETTERS, names: true }, head: { flags: LETTERS, names: true }, tail: { flags: LETTERS, names: true },
  wc: { flags: LETTERS, names: true }, stat: { flags: LETTERS, names: true }, grep: { flags: LETTERS, names: true }, egrep: { flags: LETTERS, names: true },
  df: { flags: LETTERS, names: true }, du: { flags: LETTERS, names: true }, id: { flags: LETTERS, names: true },
  uptime: { flags: NONE, names: false }, whoami: { flags: NONE, names: false }, hostname: { flags: NONE, names: false }, pwd: { flags: NONE, names: false },
  free: { flags: /^-[hmgbk]+$/, names: false }, uname: { flags: /^-[asrmn]+$/, names: false }, dmesg: { flags: /^-[TH]+$/, names: false },
  date: { flags: NONE, names: false },
  journalctl: { flags: /^(-[nuprofbkxq]+|--(no-pager|no-hostname|utc|reverse|follow|boot|lines|unit|priority|output)(=[\w.:+-]+)?)$/, names: true },
  systemctl: { flags: /^(-l|-a|--no-pager|--no-legend|--failed)$/, names: true, first: /^(status|is-active|list-units)$/ },
  docker: { flags: /^(-a|-q|-f|-t|--timestamps|--no-stream|--tail(=\d+)?|--since(=[\w.:-]+)?)$/, names: true, first: /^(ps|logs|images|stats)$/ },
};
/** One of the fixed list of commands that only look, with plain words only (the remote shell reads the line again). */
function looksOnly(command: string): boolean {
  if (!/^[\w ./=:+@%,-]+$/.test(command) || REMOTE_SECRETS.test(command)) return false;
  const [name, ...rest] = command.split(/ +/), spec = REMOTE[name];
  if (!spec) return false;
  const first = spec.first ? rest.shift() : undefined;
  if (spec.first && (first === undefined || !spec.first.test(first))) return false;
  for (const w of rest) if (w.startsWith("-") ? !spec.flags.test(w) : !(spec.names || (name === "date" && /^\+[\w%:.-]+$/.test(w)))) return false;
  return true;
}
/** Commands that only look, on one host. */
function ssh(words: readonly string[]): Grant | undefined {
  let i = 0, port = "";
  for (; words[i]?.startsWith("-"); i++) {
    if (words[i] === "-p" && /^\d+$/.test(words[i + 1] ?? "")) port = words[++i];
    else if (!/^-[qTn]+$/.test(words[i])) return;
  }
  const host = words[i], command = words.slice(i + 1).join(" ").trim();
  if (!host || !HOST.test(host) || !looksOnly(command)) return;
  // The host may be a name in the user's ssh settings that is changed to point somewhere else.
  const settings = createHash("sha256").update(read(join(homedir(), ".ssh/config"))).digest("hex").slice(0, 16);
  return grant(["ssh", host, port, settings], `looking around on ${host} over ssh (${port ? `port ${port}, ` : ""}commands that only read)`);
}

/** The context in the user's kubeconfig that is in use. */
function kubeconfig(): string | undefined {
  const file = process.env.KUBECONFIG || join(homedir(), ".kube/config");
  return file.includes(":") || !isAbsolute(file) || !existsSync(file) ? undefined : realpathSync(file);
}
function current(): string | undefined {
  const file = kubeconfig();
  return file ? /^current-context:\s*(\S+)/m.exec(read(file))?.[1] : undefined;
}
/** exec and port-forward in one cluster and namespace. */
function kube(program: string, words: readonly string[]): Grant | undefined {
  const end = words.indexOf("--"), head = end < 0 ? words : words.slice(0, end);
  if (!/^(exec|port-forward)$/.test(head[0] ?? "")) return;
  // What exec runs in the pod has to be one of the commands that only look, as over ssh.
  if (head[0] === "exec" && (end < 0 || !looksOnly(words.slice(end + 1).join(" ").trim()))) return;
  if (head[0] === "port-forward" && end >= 0) return;
  let namespace = "", context: string | undefined;
  const given = head.filter((w) => /^(-n|--namespace|--context)(=|$)/.test(w)).map((w) => w.replace(/=.*/, ""));
  // A selector given twice, or in two spellings, leaves it unclear where the command goes.
  const names = given.map((w) => (w === "-n" ? "--namespace" : w));
  if (new Set(names).size !== names.length) return;
  for (let i = 1; i < head.length; i++) {
    const w = head[i], eq = /^--(namespace|context|container)=(.+)$/.exec(w);
    if (eq) { if (eq[1] === "namespace") namespace = eq[2]; else if (eq[1] === "context") context = eq[2]; }
    else if (/^(-n|--namespace|--context|-c|--container)$/.test(w)) {
      const value = head[++i];
      if (value === undefined || value.startsWith("-")) return;
      if (/^(-n|--namespace)$/.test(w)) namespace = value; else if (w === "--context") context = value;
    } else if (w.startsWith("-") ? !/^(-i|-t|-it|-ti|-q|--quiet|--stdin|--tty)$/.test(w) : !/^[\w./:-]+$/.test(w)) return;
  }
  if (!kubeconfig()) return;
  context ??= current();
  if (!context || !NAME.test(context) || !/^[\w.-]*$/.test(namespace)) return;
  const file = kubeconfig();
  if (!file) return;
  const settings = createHash("sha256").update(read(file)).digest("hex").slice(0, 16);
  return grant(["kube", head[0], context, namespace, file, settings], `${program} ${head[0]}${head[0] === "exec" ? " (commands that only read)" : ""} in the context ${context}, ${namespace ? `namespace ${namespace}` : "the namespace of that context"}`);
}

/** Moving to one named project, subscription or context. */
function switchTo(program: string, words: readonly string[]): Grant | undefined {
  const rest = words.filter((w) => !/^--?(quiet|q)$/.test(w));
  const [kind, name] = (/^(kubectl|oc)$/.test(program) && rest[0] === "config" && rest[1] === "use-context" && rest.length === 3 ? ["context", rest[2]]
    : program === "oc" && rest[0] === "project" && rest.length === 2 ? ["project", rest[1]]
    : program === "az" && rest[0] === "account" && rest[1] === "set" ? ["subscription", values(rest, "s", "subscription")[0] ?? (rest.length === 3 ? rest[2] : undefined)]
    : program === "gcloud" && rest[0] === "config" && rest[1] === "set" && rest[2] === "project" && rest.length === 4 ? ["project", rest[3]]
    : program === "gcloud" && rest.slice(0, 3).join(" ") === "config configurations activate" && rest.length === 4 ? ["configuration", rest[3]] : []);
  const selectors = rest.filter((w) => /^(-s|--subscription)(=|$)/.test(w)).length;
  if (!kind || !name || !NAME.test(name) || (program === "az" && (rest.length > 4 || selectors > 1 || rest.some((w) => w.startsWith("-") && !/^(-s|--subscription(=.*)?|--only-show-errors)$/.test(w)) || (selectors === 1 && rest.length === 3 && !rest.some((w) => w.includes("="))) ))) return;
  return grant(["switch", program, kind, name], `switching ${program} to the ${kind} ${name}`);
}

const SELECT = /^select\s+(\*|count\(\*\)|[\w.,\s]+?)(\s+from\s+[\w.]+(\s+where\s+[\w.\s=<>'%-]+?)?(\s+order\s+by\s+[\w.\s,]+?)?(\s+limit\s+\d+)?)?;?$/i;
const SQL_READS: Record<string, RegExp> = {
  psql: /^(\\(d|dt|dv|ds|di|dn|df|du|l)\+?(\s+[\w.]+)?)$/,
  mysql: /^(show\s+(full\s+)?(tables|databases|columns\s+from\s+[\w.]+)|describe\s+[\w.]+|desc\s+[\w.]+);?$/i,
};
const REDIS = /^(get|mget|keys|scan|exists|ttl|type|info|ping|dbsize|hget|hgetall|lrange|smembers|zrange|strlen|llen|scard|zcard)$/i;
const NOT_READS = /\b(into|for|outfile|dumpfile|load_file|pg_\w+|lo_\w+|dblink\w*|nextval|setval|set_config|sleep|benchmark)\b/i;
const FLAGS: Record<string, { host: string; port: string; plain: RegExp; query?: string }> = {
  psql: { host: "-h", port: "-p", plain: /^-[tAxqw]$/, query: "-c" },
  mysql: { host: "-h", port: "-P", plain: /^-[tBsN]$/, query: "-e" },
  "redis-cli": { host: "-h", port: "-p", plain: /^--tls$/ },
};
const VALUES: Record<string, RegExp> = { "-U": /^[\w.-]+$/, "-u": /^[\w.-]+$/, "-d": /^[\w.-]+$/, "-D": /^[\w.-]+$/, "-n": /^\d+$/, "-p": /^\d+$/, "-P": /^\d+$/ };
/** Reads on one host: only -h, a port, a user and a database as plain words, and one plain query. No file, no URI, no connection string. */
export function plainRead(program: string, words: readonly string[]): { host: string } | undefined {
  const spec = FLAGS[program];
  if (!spec) return;
  let host: string | undefined, query: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (spec.plain.test(w)) continue;
    if ((w in VALUES) && ((program === "mysql" && w === "-p") || (program === "redis-cli" && !/^(-p|-n)$/.test(w)))) return;
    if (w === spec.host || w === spec.query || w in VALUES) {
      const value = words[++i];
      if (value === undefined || value.startsWith("-")) return;
      if (w === spec.host) { if (host !== undefined || !HOST.test(value) || value.includes("@")) return; host = value; }
      else if (w === spec.query) { if (query !== undefined) return; query = value; }
      else if (!VALUES[w].test(value)) return;
    } else if (w.startsWith("-") || program !== "redis-cli") return;
    else rest.push(w);
  }
  if (!host || /^(localhost|127\.|::1)/.test(host)) return;
  if (program === "redis-cli") return rest.length && REDIS.test(rest[0]) && rest.every((x) => /^[\w.:*-]+$/.test(x)) ? { host } : undefined;
  if (query === undefined) return;
  const sql = query.trim();
  return !NOT_READS.test(sql) && !CHANGES_DATA.test(sql) && (SQL_READS[program].test(sql) || SELECT.test(sql)) ? { host } : undefined;
}
function database(program: string, words: readonly string[]): Grant | undefined {
  const read = plainRead(program, words);
  return read ? grant(["db", program, read.host], `reading from the database on ${read.host} (${program}, queries that only read)`) : undefined;
}
