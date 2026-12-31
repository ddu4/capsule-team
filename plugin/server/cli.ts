// Reads the arguments of a program: which are options, which are values of options, and which command a launcher such as `npx` or `sudo` starts.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLOUD, DATABASE, DEPLOY, FORGE, READERS } from "./programs.ts";

export const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Options that take a value in nearly every tool that has them. Of others nobody can tell, so their value is an operand that is not `sure`. */
const TAKES = /^(-[nNpPugioflmtXHDeCRKUEMSW]|--(namespace|context|cluster|kubeconfig|profile|region|zone|project|account|subscription|resource-group|name|inventory|filename?|output|format|template|query|filter|selector|label|version|port|user|password|header|request|extra-vars|values|set|set-string|env|env-file|tag|message|title|body|repo|branch|cwd|dir|directory|prefix|workspace|config|chart|image|exclude|include|exclude-from|include-from|rsh|mode|owner|group|target|scope|token|org|app|site|stage|timeout|limit|package|from|with|python|using|signal))$/;
/** Words after `paseo` that make it a command, and not a name in a text. */
export const PASEO_COMMAND = /^(plugin|daemon|agent|workspace|project|schedule|terminal|worktree|provider|run|send|stop|start|restart|archive|delete|import|update|permit|onboard)$/;
/** Of npm, whose -w names a workspace. For pnpm it is an option without a value. */
export const NPM_TAKES = new RegExp(`${TAKES.source}|^-[wF]$`);
export type Operand = { text: string; at: number; /** It cannot be the value of the option before it. */ sure: boolean };
/** The arguments that are neither options nor certainly values of options. */
export function operands(plain: readonly string[], takes: RegExp = TAKES): Operand[] {
  const out: Operand[] = [], end = plain.indexOf("--");
  plain.forEach((text, at) => {
    const before = at > 0 && (end < 0 || at < end) ? plain[at - 1] : "", option = before.startsWith("-") && before !== "-" && before !== "--" && !before.includes("=");
    if (!text || (text.startsWith("-") && text !== "-" && (end < 0 || at <= end)) || (option && takes.test(before))) return;
    out.push({ text, at, sure: !option });
  });
  return out;
}

/** Whether a name, also one with wildcards, stands for this one. */
export function standsFor(pattern: string, name: string) {
  const source = pattern.split(/(\*|\?|\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\])/).map((part, i) => {
    if (!(i % 2)) return part.replace(/[.+^$(){}[\]|\\]/g, "\\$&");
    if (part === "*" || part === "?") return part === "*" ? ".*" : ".";
    const [, not, set] = /^\[([!^]?)(.*)\]$/.exec(part)!;
    return set.includes("[:") ? "." : `[${not && "^"}${set.replace(/[\\[\]^]/g, "\\$&")}]`;
  }).join("");
  // A range that runs backwards is no pattern here; it may then stand for anything.
  try { return new RegExp(`^${source}$`).test(name); } catch { return true; }
}

/** The values of an option in every way to write it: `-X v`, `-Xv`, `-sX v`, `--long v`, `--long=v`. `short` is one letter. */
export function values(plain: readonly string[], short: string, ...long: string[]): string[] {
  return plain.flatMap((a, i) => {
    const name = /^--([^=]+)(=(.*))?$/s.exec(a);
    if (name) return long.includes(name[1]) ? [name[2] ? name[3] : plain[i + 1] ?? ""] : [];
    const at = short && /^-[a-zA-Z]/.test(a) ? a.indexOf(short, 1) : -1;
    // Letters in front of it are options without a value. Anything else there means that it is part of a value.
    return at > 0 && /^[a-zA-Z0-9#]*$/.test(a.slice(1, at)) ? [a.slice(at + 1).replace(/^=/, "") || (plain[i + 1] ?? "")] : [];
  });
}

/** A URL on this machine. A variable may only follow the host and port: before that, it could name another host. */
export const isLoopback = (url: string) => /^(https?:\/\/)?(127(\.\d{1,3}){3}|localhost|\[::1\])(:\d+)?([/?#]|$)/i.test(url);

export const WEB = /^(curl|wget|http|https|xh)$/;

const CURL_FLAGS = "sSvkiIfgGnNOJqR#46";
const CURL_LONG_FLAGS = /^--(silent|show-error|verbose|insecure|include|head|fail|fail-with-body|fail-early|globoff|get|compressed|no-buffer|no-progress-meter|progress-bar|netrc|remote-name|ipv4|ipv6|http1\.[01]|http2|http2-prior-knowledge|tlsv1\.[23]|path-as-is|retry-all-errors|retry-connrefused|no-keepalive|tcp-nodelay|create-dirs|disable)$/;
const CURL_LONG_VALUES = /^--(data|data-raw|data-binary|data-urlencode|data-ascii|json|form|form-string|header|request|output|write-out|max-time|connect-timeout|retry|retry-delay|retry-max-time|max-redirs|user-agent|referer|user|cookie|cookie-jar|dump-header|cacert|capath|cert|key|range|limit-rate|speed-limit|speed-time|stderr|trace|trace-ascii|oauth2-bearer|url-query|upload-file|noproxy)$/;
/** The words that curl takes as addresses. Undefined if a word is not known here, so that nothing can be said. */
export function curlAddresses(plain: readonly string[]): string[] | undefined {
  const found: string[] = [];
  for (let i = 0; i < plain.length; i++) {
    const a = plain[i];
    if (a === "--url") found.push(plain[++i] ?? "");
    else if (a.startsWith("--url=")) found.push(a.slice(6));
    else if (a.startsWith("--")) {
      const [name] = a.split("=", 1);
      if (CURL_LONG_VALUES.test(name)) { if (name === a) i++; } else if (!CURL_LONG_FLAGS.test(a)) return;
    } else if (/^-./.test(a)) {
      let at = 1;
      while (at < a.length && CURL_FLAGS.includes(a[at])) at++;
      if (at === a.length) continue;
      if (!"dFHXowmAeubcDErT".includes(a[at])) return;
      if (at === a.length - 1) i++;
    } else found.push(a);
  }
  return found;
}

/** Something in the command makes the machine that is called another one than the address says. */
export function detoured(program: string, plain: readonly string[]) {
  return program === "curl"
    ? plain.some((a) => new RegExp(`^-[${CURL_FLAGS}]*[xKL:]`).test(a) || /^--(proxy|proxy1\.0|preproxy|socks[\w-]*|connect-to|resolve|config|next|location|location-trusted|unix-socket|abstract-unix-socket|variable|expand-[\w-]+|doh-url)(=|$)/.test(a))
    : plain.some((a) => /^(-e|--execute|--config|--proxy|--follow|--unix-socket)(=|$)/.test(a) || (program !== "wget" && /^-[a-zA-Z]*F/.test(a)));
}

/** A proxy that the environment sets and the loopback address is not excepted from, or a config file that the program reads by itself. */
export function rerouted(program: string, plain: readonly string[], urls: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  const set = Object.entries(env).filter(([k, v]) => v && /^(https?|all)_proxy$/i.test(k));
  const exempt = [env.no_proxy, env.NO_PROXY, ...values(plain, "", "noproxy")].flatMap((v) => v?.split(",") ?? []).map((v) => v.trim().toLowerCase());
  const host = (url: string) => url.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (set.length && !exempt.includes("*") && !urls.every((u) => exempt.includes(host(u)))) return true;
  const home = env.HOME || homedir();
  if (program === "curl") {
    if (/^(--disable$|-q)/.test(plain[0] ?? "")) return false;
    return [env.CURL_HOME && join(env.CURL_HOME, ".curlrc"), env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, "curlrc"), join(home, ".curlrc"), join(home, ".config/curlrc")].some((f) => f && existsSync(f));
  }
  return program === "wget" && (!!env.WGETRC || existsSync(join(home, ".wgetrc")));
}

/** What a request to a web address does: whether it sends something, its addresses, and its Authorization headers. */
export function webRequest(program: string, plain: readonly string[]) {
  const curl = program === "curl", files = plain.filter((a) => !a.startsWith("-")), asks = curl && plain.some((a) => /^-[a-zA-Z]*G|^--get$/.test(a)), methods = curl ? values(plain, "X", "request") : values(plain, "", "method");
  // curl that reads a config file, makes more than one transfer, or sends a local file's content is not one plain request, `-G` or not.
  const fileBacked = curl && (plain.some((a) => /^(-[a-zA-Z]*[K:]|--(config|next|variable|expand-\S*))(=|$)/.test(a) || /^file:/i.test(a)) || plain.some((a, i) => (/^(-d|--data[\w-]*)$/.test(a) && /(^|=)@|^[\w-]+@/.test(plain[i + 1] ?? "")) || (/^(-d|--data[\w-]*)=/.test(a) && /(^|=)@|^[\w-]+@/.test(a.replace(/^[^=]*=/, "")))));
  const sends = fileBacked || methods.some((m) => !/^(GET|HEAD|OPTIONS)$/i.test(m)) || (curl ? ["F", "T"].some((x) => values(plain, x).length) || plain.some((a) => /^--(form|json|upload-file)/.test(a)) || (!asks && (values(plain, "d").length || plain.some((a) => /^--data/.test(a)))) : plain.some((a) => /^--(post|body)-/.test(a)) || (program !== "wget" && (/^(POST|PUT|PATCH|DELETE)$/.test(files[0] ?? "") || files.slice(1).some((f) => /^[\w-]+:?=/.test(f)))));
  const urls = plain.filter((a, i) => /:\/\//.test(a) || isLoopback(a) || (!a.startsWith("-") && /^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(a) && !/^-/.test(plain[i - 1] ?? "")));
  return { sends, urls, logins: (curl || program === "wget" ? values(plain, curl ? "H" : "", "header") : files).filter((h) => /^authorization:(?!=)/i.test(h)) };
}

const LOOK = /^(ls|list|get|show|describe|status|logs?|tail|inspect|view|version|help|whoami|diff|plan|preview|synth|top|explain|search|wait|watch|validate|lint|template|fmt|output|history|checks|events?|info|usage|head|ps|images|current-context|doctor|docs|browse|checkout|clone|download)$/;
const CHANGE = /^(delete|remove|rm|destroy|apply|create|update|upgrade|install|uninstall|deploy|set|unset|put|patch|edit|scale|restart|rollback|rollout|promote|start|stop|run|exec|invoke|cp|mv|sync|mb|rb|import|publish|push|merge|close|reopen|comment|login|up|down|replace|taint|drain|cordon|expose|annotate|add|enable|disable|reset|purge|terminate|reboot|restore|submit|send|execute|migrate)$/;
/** The word that says what it does: `apps:list`, `describe-instances` and `list` all list. */
const does = (word: string, what: RegExp) => what.test(word) || what.test(word.split(":").at(-1)!) || (/^(get|list|describe|head|delete|create|update|put|remove|start|stop|terminate|run|add|set|send|invoke|modify)-/.test(word) && what.test(word.split("-")[0]));
/** Local work of tools that otherwise deploy. */
const LOCALLY = /^(dev|build|serve|test|start|generate)$/;
/** Tools that mostly work on this machine: only these words send or change something elsewhere, also as `functions:delete`. */
const SENDING: Record<string, RegExp> = {
  expo: /^(publish|submit|login|upload.*|build|push|credentials)$/, supabase: /^(push|deploy|set|unset|create|delete|remove|repair|restore|pause|update|rm|cp|mv|login)$/, firebase: /^(deploy|delete|set|unset|create|update|push|remove|import|clone|distribute|upload|disable|rollback|migrate|login|ci)$/,
  wrangler: /^(deploy|publish|delete|remove|rollback|put|bulk|create|update|upload|execute|apply|add|set|purge|pause|resume|trigger|login)$/, serverless: /^(deploy|remove|rollback|publish|invoke|login)$/, sst: /^(deploy|remove|refresh|set|load|unlock|repair|login)$/, amplify: /^(push|publish|deploy|delete|remove)$/,
  terraform: /^(apply|destroy|import|taint|untaint|refresh|force-unlock|rm|mv|push|replace-provider|delete|test|login)$/, sam: /^(deploy|delete|sync|package|publish|remote)$/, cdk: /^(deploy|destroy|bootstrap|import|watch|rollback|gc)$/ };
Object.assign(SENDING, { sls: SENDING.serverless, tofu: SENDING.terraform, terragrunt: SENDING.terraform });
/** Tools that publish whatever they are given: a word after them is a folder or a name. */
const ALWAYS_SEND = /^(surge|gh-pages|np|release-it|semantic-release)$/;
function sendsAway(program: string, plain: readonly string[]): boolean {
  if (/^(wrangler|supabase)$/.test(program) && plain.includes("--local")) return false;
  const words = operands(plain).slice(0, 5).map((w) => w.text), elsewhere = plain.some((a) => /^(--(linked|db-url|remote)(=|$)|-migrate-state)/.test(a));
  if (/^(serverless|sls)$/.test(program) && (words[0] === "plugin" || (words[0] === "invoke" && words[1] === "local"))) return false;
  return words.some((w) => w.split(":").some((x, i, all) => (i === all.length - 1 || program === "expo") && SENDING[program].test(x)) || (elsewhere && /^(reset|up|down|squash|init|query)$/.test(w)));
}

/** Tools in which `-h` is help on every command. Not `gh`, where it is also --hostname and --homepage. */
const SHORT_HELP = /^(az|kubectl|helm|terraform)$/;
/** Whether `exec`, `run` and the like stand where the subcommand does, also behind options and their values: these hand words on. A later word is only a name. */
function handsOn(plain: readonly string[]): boolean {
  for (let i = 0; i < plain.length; i++) {
    if (plain[i].startsWith("-")) continue;
    if (/^(exec|run|debug|ssh)$/.test(plain[i])) return true;
    // After an option it may be that option's value, and `plugin` is followed by what to do with one.
    if (plain[i] !== "plugin" && !/^-[^=]*$/.test(plain[i - 1] ?? "")) return false;
  }
  return false;
}
/** Whether it only asks for help. After an option `-h` may be that option's value, and a command that hands words on may hand it on: then the command runs. */
export function asksHelp(program: string, plain: readonly string[]): boolean {
  if (plain.includes("--help")) return true;
  const at = plain.indexOf("-h"), before = plain.slice(0, at);
  return at >= 0 && SHORT_HELP.test(program) && !(at && /^-[^=]*$/.test(plain[at - 1])) && !before.includes("--") && !handsOn(before);
}

/** Whether a command of a cloud, deploy or forge tool only looks, or only says what it would do. An option or its value never makes it so. */
export function looksOnly(program: string, plain: readonly string[]): boolean {
  // `kubectl options` only lists the options that every command takes.
  if (/^(kubectl|oc)$/.test(program) && plain.join() === "options") return true;
  if (asksHelp(program, plain) || plain.some((a) => /^--(help|dry-run|check|syntax-check|list-hosts|list-tasks)$|^--dry-run=(client|server|true)$/.test(a)) || plain[0] === "help" || (plain.length === 1 && /^(-h|-v|-V|--version)$/.test(plain[0]))) return true;
  if (SENDING[program]) return !sendsAway(program, plain);
  // The first word of a forge tool is what it is about: `gh run watch`. So are `kubectl rollout` and `gcloud run`.
  const given = operands(plain).slice(0, 5), about = (/^(kubectl|oc)$/.test(program) && given[0]?.text === "rollout") || (program === "gcloud" && given[0]?.text === "run"), all = about ? given.slice(1) : given;
  if (ALWAYS_SEND.test(program)) return program === "surge" && all.length === 1 && /^(list|whoami)$/.test(all[0].text);
  const words = FORGE.has(program) && all.length > 1 ? all.slice(1) : all, look = words.find((w) => does(w.text, LOOK) || (DEPLOY.has(program) || program === "sam" ? program !== "eas" && LOCALLY.test(w.text) : false)), change = words.find((w) => does(w.text, CHANGE));
  if (FORGE.has(program) && /^(search|browse|status)$/.test(all[0]?.text ?? "")) return true;
  if (!look) return plain.at(-1) === "-h" && !change;
  // `kubectl --watch get pods`: the word after an unknown option may be its value, so it counts only where nothing says otherwise.
  return change ? look.sure && look.at < change.at : look.sure || look === words[0];
}

/** Packages that bring a program of another name. */
const PACKAGES: Record<string, string> = { "firebase-tools": "firebase", "netlify-cli": "netlify", "aws-cdk": "cdk", "@changesets/cli": "changeset", "eas-cli": "eas", "fkill-cli": "fkill", "@getpaseo/cli": "paseo", awscli: "aws", "azure-cli": "az" };
const programOf = (word: string) => { const name = word.replace(/(?!^)@[^/]*$/, "").replace(/\[[^\]]*\]$|[=<>~!].*$/, ""); return PACKAGES[name] ?? /^@([\w-]+)\/(?:cli|\1|\1-cli)$/.exec(name)?.[1] ?? name; };

/** Programs that start another one: what comes before it, and which of its options take a value. */
const LAUNCHERS: readonly (readonly [program: RegExp, verb: RegExp | undefined, takes: RegExp])[] = [
  [/^(npx|bunx|pnpx)$/, undefined, /^(-p|-w|--(package|workspace|cache|registry|userconfig))$/], [/^uvx$/, undefined, /^(-p|-w|--(with|from|python|index-url|with-requirements))$/],
  [/^(npm|pnpm|yarn|bun)$/, /^(exec|x|dlx)$/, /^(-p|-w|-C|-F|--(package|workspace|dir|filter|cwd|prefix))$/],
  [/^(uv|pipx|poetry|pipenv|pdm|hatch|rye|conda|mamba|micromamba)$/, /^run$/, /^(-p|-n|-C|-e|--(with|from|python|project|directory|name|prefix|extra|group|env-file|spec))$/],
  [/^(bundle|rbenv|pyenv|asdf|mise|nvm|fnm|volta|direnv|chamber)$/, /^(exec|x|run)$/, /^(--(using|version|node|npm|yarn))$/], [/^(dotenvx|dotenv|doppler|infisical|op|teller|env-cmd|with-env)$/, undefined, /^(-f|-e|-p|-c|--(env-file|project|config|env))$/],
  [/^(sudo|doas|pkexec|run0)$/, undefined, /^(-[ugpCDRTrth]|--(user|group|prompt|chdir|chroot|host|role|type|close-from|command-timeout))$/],
  [/^(corepack|xcrun|arch|cross-env|cross-env-shell|setsid|stdbuf|unbuffer|ionice|chronic|flock|script|parallel|entr|retry|chrt|taskset|busybox|shx)$/, undefined, /^(-[cnpiow]|--(sdk|toolchain|class))$/],
];
/** Names that are hardly ever anything but the program, so an unknown program that is given one probably starts it. */
const STARTED = /^(paseo|git|gh|glab|npm|pnpm|yarn|npx|rm|kill|pkill|killall|vercel|netlify|flyctl|heroku|firebase|wrangler|kubectl|helm|terraform|tofu|pulumi|aws|az|azd|gcloud|gsutil|docker|psql|mysql|mongosh|redis-cli|twine|ssh|scp|rsync|curl|wget|sudo)$/;
const known = (name: string) => CLOUD.has(name) || DEPLOY.has(name) || DATABASE.has(name) || FORGE.has(name) || STARTED.test(name);

/** The command that a launcher starts, as shell text. Undefined when the program is none, or does not say. */
export function launched(program: string, plain: readonly string[], data: readonly boolean[]): string | undefined {
  const text = (from: number) => (from >= 0 && from < plain.length ? [quote(programOf(plain[from])), ...plain.slice(from + 1).map(quote)].join(" ") : undefined);
  if (/^python/.test(program)) { const m = plain.findIndex((a) => /^-[a-zA-Z]*m$/.test(a)); return m >= 0 && !plain.slice(0, m).some((a) => !a.startsWith("-")) ? text(m + 1) : undefined; }
  if (program === "yarn") { const [first, name] = operands(plain); if (first?.text === "workspace" && name) return ["yarn", ...plain.slice(name.at + 1).map(quote)].join(" "); }
  const [, verb, takes] = LAUNCHERS.find(([p]) => p.test(program)) ?? [];
  if (takes) {
    const call = /^(npx|npm|pnpm|bunx)$/.test(program) ? values(plain, "c", "call")[0] : undefined;
    if (call && (!verb || plain.some((a) => verb.test(a)))) return call;
    const words = operands(plain, takes).filter((w) => !/^[A-Za-z_]\w*=/.test(w.text)), at = verb ? words.findIndex((w) => verb.test(w.text)) : -1, end = plain.indexOf("--");
    if (verb && at < 0) return /^(pnpm|yarn|bun)$/.test(program) && words[0] && known(programOf(words[0].text)) ? text(words[0].at) : undefined;
    const after = words.slice(at + 1);
    // `nvm exec 20 vercel`, `flock /tmp/x vercel`: what is no program is skipped if a known one follows.
    const first = end >= 0 && end < plain.length - 1 && !/^(npx|npm|pnpm|yarn|bun|sudo|doas)$/.test(program) ? end + 1 : (after.find((w) => /^(npx|bunx|pnpx|uvx|npm|pnpm|yarn|bun|sudo|doas|bundle|poetry|uv|pipx)$/.test(program) || known(programOf(w.text))) ?? after[0])?.at;
    return first === undefined ? undefined : data[first] && after.length === 1 ? plain[first] : text(first);
  }
  // `command` is one only with -v or -V, which `unwrap` leaves in place: these look names up and start none.
  if (known(program) || READERS.has(program) || /^(command|type|which|node|bun|deno|ruby|perl|php|tsx|ts-node|sh|bash|zsh|dash|fish|ksh|eval|watch|make|just|task|rake|brew|apt|apt-get|pip3?|cargo|go|gem|uv|code|open|tee|touch|mkdir|cp|mv|ln)$/.test(program)) return;
  // Any other program that is given the name of a known one, or a whole command in quotes.
  const at = plain.findIndex((a, i) => !data[i] && STARTED.test(/^[/~]/.test(a) ? a.split("/").pop()! : a) && (!/paseo$/.test(a) || PASEO_COMMAND.test(plain[i + 1] ?? "")) && !/^--[^=]+$/.test(plain[i - 1] ?? ""));
  if (at >= 0) return text(at);
  const told = plain.find((a, i) => data[i] && STARTED.test(/^(?:\S*\/)?([\w-]+)\s/.exec(a)?.[1] ?? "") && !/^--?[\w-]+$/.test(plain[i - 1] ?? ""));
  return told ?? undefined;
}
