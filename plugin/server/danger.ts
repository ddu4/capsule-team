// Who may answer a request that is stopped. The user gets a short list of recognised dangers: a change of production; printing
// or changing secrets; access rights and roles; deleting for good or outside the workspace; money and publishing; a force push;
// .github/; his own Paseo; the team's settings and rules.md. Everything else that is stopped goes to the supervisor.
// They are recognised by plain words and verbs; an odd spelling that slips through reaches the supervisor, not nobody.
// Nothing here stops a command.
import { quote } from "./cli.ts";
import type { USER_DECIDES } from "../shared/team.ts";

/** `user`: the reason is one of the dangers by itself, under this heading of `USER_DECIDES`. `remote`: it reaches beyond this machine, so a change that names production is one. */
export const REASONS = {
  push: { remote: true },
  forge: { remote: true },
  cloud: { remote: true },
  deploy: { remote: true },
  "by-name": { remote: true },
  publish: { user: "money", remote: true },
  database: { remote: true },
  "other-machine": { remote: true },
  "sends-data": { remote: true },
  "outside-tool": { remote: true },
  secrets: { user: "secrets" },
  "secrets-in-code": {},
  "printed-unquoted": {},
  "password-sent": { user: "secrets" },
  "login-header": { user: "secrets" },
  "home-read": { user: "secrets" },
  "git-hook": {},
  outside: { user: "delete" },
  "workspace-deleted": { user: "delete" },
  machine: { user: "admin" },
  "delete-unknown-folder": { user: "delete" },
  "place-unknown": {},
  hidden: {},
  clone: {},
  "paseo-own": { user: "own" },
  "team-files": { user: "team" },
  "git-settings": { user: "own" },
  "git-alias": {},
  "unknown-tool": {},
  connection: {},
  "paseo-agents": { user: "own" },
  "paseo-starts": {},
  "outside-team": {},
  "memory-import": {},
  question: { user: "unclear" },
  "once-impossible": { user: "unclear" },
  unreadable: { user: "unclear" },
  unchecked: { user: "unclear" },
} satisfies Record<string, { user?: keyof typeof USER_DECIDES; remote?: true }>;

export type ReasonId = keyof typeof REASONS;
type Reason = { user?: keyof typeof USER_DECIDES; remote?: true };
/** `local`: a push that certainly stays in the workspace, whatever its words say. */
export type Stop = { id: ReasonId; why: string; user: boolean; local?: boolean; /** What a push would send, as things are when judged. */ sends?: string; /** It only reads there; it is stopped for what could not be read. */ reads?: true; /** A push or a pull request: only its target makes it a change of production, and `user` says so already. */ byTarget?: true; /** A push whose target could not be worked out: any word for production in the command but a title counts. */ unaimed?: true; /** What a delete takes if a variable in it is empty. Words only. */ stake?: string };

export const stopped = (id: ReasonId, why: string, user = !!(REASONS[id] as Reason).user): Stop => ({ id, why, user });

/** `prod`, `prd`, `production` or `live` as a word, also inside a camelCase name: `ProdCluster`, `productionDb`. */
export const mentionsProduction = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z]+/).some((w) => /^(prod|prd|production|live)$/i.test(w));

/** A title or body of one word, only where the program's `-t`, `-b` or `-m` is one: elsewhere they name a host, a tag or a branch. */
const ONE_WORD = [
  { call: /\bgh\s+(?:pr|issue)\s+(?:create|edit|comment|merge|review)\b[^;&|\n]*/g, option: /(\s(?:--title|--body)(?:=|\s+)|\s-[tb](?:=|\s+))[^\s"'`$()<>-][^\s"'`$()<>]*/g },
  { call: /\bgit\s+(?:commit|tag|merge)\b[^;&|\n]*/g, option: /(\s--message(?:=|\s+)|\s-m\s+)[^\s"'`$()<>-][^\s"'`$()<>]*/g },
];

/** A branch or remote that is production itself. A branch about it, such as `team/prod-accounts` or `feat/live`, is not. */
export const productionBranch = (name: string) => /^(refs\/heads\/)?((deploy|release|env|environment)s?\/)?(prod|prd|production|live)$/i.test(name);

/** The rest of one call, to the next `;`, `&` or `|` that is not quoted. */
const REST = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^;&|\n"'])*`;
/** What sends work or talks about it: its words name files, branches, labels and texts, never what production is. */
const WORK = new RegExp(String.raw`\b(?:git\s+(?:-C\s+\S+\s+)?(?:add|commit|push|tag|merge)|(?:gh|glab)\s+(?:pr|mr|issue|label))\b${REST}`, "g");
const SENT = new RegExp(String.raw`\b(?:curl|wget|https?(?=\s)|psql|mysql|mongosh?)\b${REST}`, "g");
/** What is sent to addresses that are all for testing is test text. */
const testSend = (call: string) => {
  const hosts = [...call.matchAll(/(?:[a-z+]+:\/\/(?:[^\s"'/@]*@)?|\s(?:-h|--host)(?:=|\s+))([^\s"'/:?#]+)/g)].map((m) => m[1]);
  return hosts.length > 0 && hosts.every((h) => FOR_TESTING.test(h));
};

/** A command without its titles, bodies and messages, and without text sent to a staging address. */
const untexted = (text: string) => ONE_WORD.reduce((t, { call, option }) => t.replace(call, (c) => c.replace(option, "$1")), text
  .replace(/\$\(cat <<-?\s*(['"])(\w+)\1\n[\s\S]*?\n\s*\2\s*\)/g, "")
  .replace(/(\s--(?:title|body|message|description|notes|comment)(?:=|\s+)|\s-[mtb]\s+(?=["'][^"'\n]*\s))(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')/g, "$1"))
  .replace(SENT, (call) => (testSend(call) ? "" : call));

/** And without the words of a commit, push or pull request: what names a target. */
export const untitled = (text: string) => untexted(text.replace(WORK, ""));

/**
 * One danger makes the request the user's. `text` is what it says, for the word that marks production, which only matters for a change.
 * `production`: the word is there, but what Capsule could tell only reads.
 */
export function whose(stops: readonly Stop[], text = ""): { user: boolean; production?: true } {
  const named = mentionsProduction(untitled(text)), said = named || (stops.some((s) => s.unaimed) && mentionsProduction(untexted(text)));
  const user = !stops.length || stops.some((s) => s.user || ((s.unaimed ? said : named) && !s.local && !s.reads && !s.byTarget && !!(REASONS[s.id] as Reason).remote));
  return { user, ...(named && !user ? { production: true as const } : {}) };
}

/** An argument of a script that names a target for testing: `staging`, `--env=qa`. */
export const TEST_TARGET = /^(--?(env|environment|stage|target)=)?(test|testing|qa|staging|stage|dev|sandbox|e2e)$/i;

/** A script where `$1` may not be what the call gave: its arguments move, a function has its own, other code runs in it, a subshell writes, or one arm falls into the next. */
const ARGUMENTS_CHANGE = /(^|[\s;&|({])(shift|source|eval|function|\.(?=\s))(?=$|[\s;])|(^|[;&])[ \t]*\((?=[ \t]*($|[A-Za-z_]\w*=))|\w\s*\(\s*\)\s*[{(]|;;?&/m;
/** `set` with more than options: `set -- x`, `set -e x`. The options, also `-o name`, leave the arguments alone. */
const setsArguments = (script: string) => [...script.matchAll(/(?<![^\s;&|({])set(?=[ \t])([^\n;&|#)}]*)/g)].some(([, rest]) => !/^([ \t]+[-+][A-Za-z]*o[ \t]+[a-z]+|[ \t]+[-+][A-Za-z]+)*[ \t]*$/.test(rest));

/** A variable that holds the first argument wherever it is read: every write to it is the plain `X=$1`, perhaps with a default. */
function holdsArgument(script: string, name: string): boolean {
  const writes = script.match(new RegExp(String.raw`(?<![\w$-])${name}\+?=|\$\{${name}:?=|\b(read|readarray|mapfile|getopts|printf\s+-v|for|select|unset|let)\b[^\n;|&]*(?<![$\w{])${name}(?!\w)`, "g"));
  const plain = script.match(new RegExp(String.raw`(?<![\w$-])${name}=("?)\$(?:1|\{1(?::?-[^}]*)?\})\1(?=\s*(?:$|;|&&|\|\|))`, "gm"));
  return !!plain && writes?.length === plain.length;
}

/**
 * A shell script without what it does only for production, going by its first argument: a `case` arm, the block of an `if`,
 * and what it only echoes. Whatever is not one of these plain forms stays, so a script that does more is still the user's.
 */
export function withoutProduction(script: string): string {
  if (ARGUMENTS_CHANGE.test(script) || setsArguments(script)) return script;
  const names = ["1", ...[...script.matchAll(/(?:^|[\s;])([A-Za-z_]\w*)="?\$\{?1\b/g)].map((m) => m[1]).filter((n) => holdsArgument(script, n))];
  const argument = String.raw`"?\$\{?(?:${names.join("|")})\b(?::?-[^}]*)?\}?"?`, production = String.raw`["']?(?:prod|prd|production|live)["']?`;
  const arm = new RegExp(String.raw`(\bin\s+|;;\s*)\(?\s*${production}(?:\s*\|\s*${production})*\s*\)[\s\S]*?(?=;;|\besac\b)`, "g");
  return script
    .replace(new RegExp(String.raw`\bcase\s+${argument}\s+in\b[\s\S]*?\besac\b`, "g"), (block) => block.replace(arm, "$1_) :"))
    .replace(new RegExp(String.raw`\b(if|elif)\s+\[\[?\s+${argument}\s+==?\s+${production}\s+\]\]?\s*(?:;\s*)?then\b(?:(?!\bif\b)[\s\S])*?(?=\b(?:elif|else|fi)\b)`, "g"), "$1 false; then :\n")
    .replace(/(^|;|\)|\bthen\b|\belse\b)(\s*)echo\s+(?:"(?:\\.|[^"\\`$]|\$(?!\())*"|'[^']*')(?:\s*>&2)?(?=\s*(?:;|$))/gm, "$1$2:");
}

// ---------- the words ----------
const split = (word: string) => word.split(/[-_:./]+/).filter(Boolean);
const has = (words: readonly string[], what: RegExp) => words.some((w) => what.test(w));

/** Options whose value is a name or a text, which says nothing about what is done. */
const NAMES = /^(-b|-n|-g|-m|-t|-B|-H|--head|--base|--branch|--label|--labels|--add-label|--remove-label|--name|--namespace|--resource-group|--message|--description|--title|--body|--notes|--comment|--tags?|--image|--subscription|--context|--cluster|--project|--profile|--region|--app|--query|--filter|--format|--output)$/;
const said = (plain: readonly string[]) => plain.filter((a, i) => !NAMES.test(plain[i - 1] ?? "") && !/^(-m|--message|--description|--title|--body|--notes|--comment|--query|--filter|--format)=/.test(a));

const SQL = /\b(drop\s+(table|database|schema|view|index|collection|keyspace|column|user|role)|truncate\s+(table\s+)?[\w."`]|delete\s+from|grant\s+[\w, ]+\s+on|revoke\s+[\w, ]+\s+(on|from)|(create|alter)\s+(user|role))\b|\.(dropDatabase|drop|deleteMany|deleteOne|dropCollection)\s*\(/i;
const DELETE_WORD = /^(delete|destroy|purge|prune|wipe|nuke|drop|truncate|terminate|erase|flushall|flushdb|reset|shred|mkfs|uninstall|deregister|teardown)$/i;
const MONEY = /^(buy|purchase|pay|refunds?|charge|payouts?|checkout-session)$/i;
/** Also the name of a service or a bucket, which is no purchase where it is one for testing. */
const MONEY_NAME = /^(payment|payments|billing|invoice|invoices)$/i;
const FOR_TESTING = /(^|[-_./:=])(tests?|testing|qa|staging|stage|dev|sandbox|e2e|fixtures?)($|[-_./:=])/i;
const ACCESS = /^(invite|invites|invitation|invitations|collaborators?|firewall|firewall-rules|usermod|useradd|adduser|userdel|groupadd|visudo|passwd|chpasswd|sudoers|authorized_keys|grant|revoke|add-iam-policy-binding)$/i;
const SECRET_ARG = /(^|\/)etc\/(shadow|master\.passwd|sudoers)\b|\bid_(rsa|ed25519|ecdsa)\b|authorized_keys/i;

/** Money, publishing, deleting for good, access and secrets, from the words of one program's call. */
export function dangerous(program: string, plain: readonly string[]): boolean {
  const words = said(plain), operand = words.filter((w) => !w.startsWith("-")), flags = words.filter((w) => w.startsWith("-"));
  const segments = operand.slice(0, 4).flatMap((w) => (/\s/.test(w) || (w.includes("/") && !w.includes("://")) ? [] : [w, ...w.split(w.includes("://") ? /[-_:./?=&]+/ : /[-_:.]+/)]));
  const text = words.join(" "), verbs = operand.slice(0, 4).flatMap((w) => [w, ...split(w)]);
  // A test word excuses only the argument it stands in.
  const money = operand.some((w) => (/^https?:\/\//i.test(w) ? w.split(/[-_:./?=&]+/) : [w]).some((part) => MONEY.test(part) || (MONEY_NAME.test(part) && !FOR_TESTING.test(w))))
    || verbs.some((w) => /^(register-domain|transfer-domain|renew-domain)$/i.test(w) || /^purchase-/i.test(w)) || operand.some((w) => /^(purchase|register)-/i.test(w) && /domain|instance|offering|reservation/i.test(w));
  const publishes = operand.some((w) => /^(publish|unpublish|release)$/i.test(w) || /(^|:)publish$/i.test(w)) || (program === "eas" && operand[0] === "submit") || (/^(mvn|mvnw|gradle|gradlew)$/.test(program) && operand.some((w) => /^(deploy|publish\w*|release:perform)$/i.test(w)));
  const deletes = segments.some((w) => DELETE_WORD.test(w)) || operand.some((w) => /^(rm|remove|del)$/i.test(w))
    || flags.some((f) => /^-X\s*DELETE$/i.test(f) || /^--(request|method)=DELETE$/i.test(f)) || words.some((w, i) => /^(-X|--request|--method)$/.test(words[i - 1] ?? "") && /^DELETE$/i.test(w));
  const access = /^(usermod|useradd|adduser|userdel|groupadd|visudo|passwd|chpasswd)$/.test(program) || segments.some((w) => ACCESS.test(w)) || words.some((w) => /\/(collaborators|members|memberships|invitations|permissions)(\/|$|\?)/i.test(w))
    || operand.some((w) => /^(firewall-rules|members?|collaborators?)$/i.test(w) || /^(access|members?|orgs?|team):/i.test(w));
  const secrets = words.some((w) => SECRET_ARG.test(w)) || (operand.includes("env") && operand.some((w) => /^(add|set|pull|rm)$/.test(w))) || (operand.some((w) => /^login$/i.test(w)) && flags.some((f) => /^(-p|--password)(=|$)/.test(f)))
    || program === "printenv" || (program === "env" && !plain.length);
  return money || publishes || deletes || access || secrets || SQL.test(text);
}

/** What a package script says in plain words, beside what its programs do: production, `.github/`, the team's files, your Paseo, a forced push. */
export const scriptDanger = (text: string) => mentionsProduction(untitled(text)) || /(^|[\s'"=/])\.(github|team|paseo)\/|(^|[;&|]\s*)paseo\s|\b6767\b|\bgit\s+push\b[^;&|\n]*\s(-f|--force[\w-]*|--mirror|--delete|\+\S+)(\s|$)/.test(text);

/** What the name of a script, target or workflow says: `release`, `db:reset`. Production is found in the whole text. */
export const dangerousName = (name: string) => split(name).some((w) => /^(publish|release|secrets?)$/i.test(w) || DELETE_WORD.test(w));

const DELETES = /(^|[-_:.])(delete|destroy|purge|remove|rm|rb|uninstall|terminate|deregister|drop|prune|wipe|nuke|migrate|migrations?|restore)($|[-_:.])|^--?(delete|destroy|prune|force-delete)($|=)/i;
const RIGHTS = /(^|[-_:.])(role|roles|rolebinding|rolebindings|clusterrole|clusterrolebinding|iam|access|rbac|permission|permissions|policy|policies|assignment|identity|ad|sp|serviceaccount|acl|add-iam-policy-binding|collaborators?|members?|visibility)($|[-_:.])|^--(allow-unauthenticated|public-access)/i;
const SECRETS = /(^|[-_:.])(keyvault|secret|secrets|secretsmanager|key|keys|kms|ssm|credential|credentials|token|tokens)($|[-_:.])/i;

/** A number or limit of tokens, which is no secret. */
export const TOKEN_COUNT = /\b(max|min)[-_]?([a-z]+[-_])?tokens?\b|\btokens?[-_](limit|count|budget|ttl|size)\b/gi;

/** What a command of a cloud or deploy tool does beside changing something. `words`: its operands and flags. */
export function toolDanger(given: readonly string[], reads = false): boolean {
  const words = given.map((w) => w.replace(TOKEN_COUNT, ""));
  const open = has(words, /(^|[=\W])(0\.0\.0\.0\/0|::\/0)/) || (has(words, /^--source-address-prefix(es)?($|=)/) && has(words, /(^|=)(\*|internet|any)$/i)) || (has(words, /^--end-ip-address($|=)/) && has(words, /(^|=)255\.255\.255\.255$/));
  const whole = has(words, /^--mode($|=)/) && has(words, /(^|=)complete$/i);
  // `db push` can overwrite the data of a database.
  const overwrites = has(words, /^db$/) && has(words, /^push$/);
  return open || whole || overwrites || has(words, DELETES) || has(words, RIGHTS) || (!reads && has(words, SECRETS));
}

const READ = /^(get|list|ls|show|describe|logs?|tail|status|top|explain|diff|events?|version|info|history|query|head)$/i;
const CHANGE = /^(create|apply|update|upgrade|delete|set|add|remove|rm|patch|replace|edit|label|annotate|scale|restart|rollout|deploy|exec|ssh|run|start|stop|install|put|cp|sync|mv|upload|push|invoke|import)$/i;
/** A call whose word says that it only reads: `az containerapp show`, `kubectl get`. */
export function onlyReads(operands: readonly string[]): boolean {
  // `az bicep build` and the like compile files here and reach no cloud.
  if (operands[0] === "bicep" && /^(build|build-params|lint|version|list-versions|decompile|decompile-params|format)$/.test(operands[1] ?? "")) return true;
  const verb = operands.slice(0, 4).flatMap((w) => w.split(":")).map((w) => w.split("-")[0]).find((w) => READ.test(w) || CHANGE.test(w));
  return !!verb && READ.test(verb);
}

/** The API of a forge, by its address. */
const FORGE_API = /^https?:\/\/(?:[^@/]*@)?(?:api\.github\.com|api\.bitbucket\.org|uploads\.github\.com|[^/]+\/api\/(?:v3|v4|v1\/repos)(?=\/)|gitlab\.[^/]+\/api)\/?/i;
const API_PATHS = /\.github\b|collaborators|permissions|memberships|\/members\b|teams|invitations|protection|protected_|rulesets|\/keys\b|\/hooks\b|visibility|secrets|\/variables\b|releases|gists|packages|\/transfer\b/i;

/** A path of a forge's API that is about one of the dangers. */
export const dangerousUrl = (url: string) => FORGE_API.test(url) && API_PATHS.test(url.replace(FORGE_API, "/").split(/[?#]/)[0]);

/** `gh …`, `glab …` and the like. `words`: the operands. */
export function forgeDanger(plain: readonly string[], words: readonly string[]): boolean {
  const [noun = "", verb = ""] = words;
  if (noun === "api") {
    // Flags and their values apart, the path is the first other word.
    const at = plain.indexOf("api"), path = plain.slice(at + 1).find((a, i, rest) => !a.startsWith("-") && !/^(-X|-f|-F|-H|-q|-t|-p|--method|--field|--raw-field|--header|--jq|--template|--input|--hostname|--cache|--preview)$/.test(rest[i - 1] ?? "")) ?? "";
    const removes = plain.some((a, i) => /^(-X|--method=)?DELETE$/i.test(a) && (/^(-X|--method)/.test(a) || /^(-X|--method)$/.test(plain[i - 1] ?? "")));
    // The last makes a repository public.
    return removes || API_PATHS.test(path) || plain.some((a) => /(^|=)(force=true|private=false|visibility=public)$/.test(a)) || (path === "graphql" && /delete|collaborator|permission|protection|visibility|ruleset|member|secret|release/i.test(plain.join(" ")));
  }
  if (/^(release|gist|secret|variable)$/.test(noun) && !/^(view|list|ls|download)$/.test(verb)) return true;
  if (/^(ssh-key|gpg-key|org|team)$/.test(noun) || (noun === "repo" && /^(create|edit|rename|transfer)$/.test(verb))) return true;
  if (/^(delete|remove|rm|destroy|archive)$/.test(verb) || plain.some((a) => /^--admin(=|$)/.test(a))) return true;
  // Deleting the branch of a merged request loses nothing; of a closed one it loses the work.
  if (words.includes("close") && plain.some((a) => /^(-[a-ce-zA-Z]*d[a-zA-Z]*|--delete-branch|--remove-source-branch)(=|$)/.test(a))) return true;
  return /^(workflow|run|ci|job)$/.test(noun) && words.slice(2).some((w) => dangerousName(w.replace(/\.ya?ml$/, "")));
}

const PROSE = /^(title|body|message|description|comment|content|text|notes|summary)$/i;
/** A tool's arguments without its titles, bodies and file contents, which name no target. */
export const targetsOf = (value: unknown): unknown => (Array.isArray(value) ? value.map(targetsOf)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([k]) => !PROSE.test(k)).map(([k, v]) => [k, targetsOf(v)])) : value);

/** A path among a tool's arguments that lies under .github/, which runs on the forge. */
export function underGithub(value: unknown): boolean {
  return textsIn(targetsOf(value)).some((s) => /^(file:\/\/)?([^\n]*\/)?\.github(\/[^\n]*)?$/i.test(s));
}

const TOOL_WORD = /^(delete|remove|rm|destroy|purge|prune|drop|truncate|wipe|terminate|archive|secrets?|passwords?|keys?|tokens?|credentials?|variables?|releases?|gists?|publish|packages?|pay|payments?|payouts?|buy|purchase|order|charge|invoice|refunds?|transfer|collaborators?|members?|permissions?|protection|visibility|invite|invitation|grant|share|roles?|teams?|orgs?|webhooks?|hooks?|fork)$/i;

const RISKY_TOOL = /^(secrets?|credentials?|passwords?|collaborators?|invite|grant|revoke|buy|purchase|pay|refund|charge|destroy|truncate|drop|wipe|purge|terminate)$/i;
const toolWords = (tool: string) => tool.replace(/([a-z])([A-Z])/g, "$1_$2").split(/[_.-]/).filter(Boolean);
const textsIn = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(textsIn) : []);

const CHANGING = /^(update|set|modify|edit|put|configure|create|add|enable|disable|start|stop|run|execute|insert|upsert|import|restore|reset|promote|rotate|migrate|sync|write)$/i;
/** Arguments that say what a change is made to. */
const TARGET_KEY = /^(env|environment|stage|target|cluster|context|namespace|project|subscription|database|db|server|host|instance|resource_?group|app|service|deployment|workspace|profile|account|name)(_?(name|id))?$/i;
const productionTarget = (value: unknown, key = ""): boolean => (typeof value === "string" ? TARGET_KEY.test(key) && mentionsProduction(value)
  : !!value && typeof value === "object" && Object.entries(value).some(([k, v]) => productionTarget(v, Array.isArray(value) ? key : k)));

/** An MCP tool that changes something dangerous by its own words, also where nothing in its name says that it reaches out. */
export const riskyTool = (tool: string, input: unknown) => {
  const words = toolWords(tool);
  return has(words, RISKY_TOOL) || (/^(apply|patch|scale|rollout|restart)$/i.test(words[0] ?? "") && textsIn(targetsOf(input)).some(mentionsProduction))
    || (has(words, CHANGING) && (has(words, /^(prod|prd|production)$/i) || productionTarget(input)));
};

/** An MCP tool that hands out the value of a secret. What only tells about one does not. */
export function readsSecret(tool: string): boolean {
  const words = toolWords(tool);
  if (!has(words, /^(secrets?|passwords?|credentials?|tokens?)$/i) && !/(api|access|private|account)[_-]?keys?/i.test(tool)) return false;
  return has(words, /^values?$/i) || (has(words, /^(get|read|show|fetch|reveal|retrieve|access|decrypt|export|dump|view|print)$/i)
    && !has(words, /^(list|metadata|propert(y|ies)|names?|scanning|alerts?|polic(y|ies)|status|info|usage|count|versions|rotation|settings|config|expiry|expiration|describe|tags|limit|search|check|validate|exists)$/i));
}

/** An MCP tool, by the words of its name and what its arguments say. */
export function mcpDanger(tool: string, input: unknown): boolean {
  const words = toolWords(tool);
  return underGithub(input) || (input as { force?: unknown } | undefined)?.force === true || words.some((w) => TOOL_WORD.test(w)) || riskyTool(tool, input)
    // A new or changed repository comes with who can see it.
    || (has(words, /^(create|rename|update|edit)$/i) && has(words, /^(repository|repo)$/i))
    || textsIn(has(words, /^(sql|db|database|query|postgres|mysql|mongo\w*)$/i) ? input : targetsOf(input)).some((s) => SQL.test(s));
}

/** `drop`, `delete`, `grant` and the like in what a database client is given. */
export const databaseDanger = (program: string, text: string) => /^(dropdb|createuser|dropuser)$/.test(program)
  || /\b(drop|truncate|delete|flushall|flushdb|reset|grant|revoke|superuser|deleteMany|deleteOne|dropDatabase|dropCollection|createUser|updateUser|createRole|grantRolesToUser)\b|\b(alter|create)\s+(role|user)\b|\bremove\s*\(|--force-reset|\bredis-cli\b[^;&|\n]* (del|unlink|getdel)\b/i.test(text);

/** The words of an ssh, exec or run call that are the command for the other side; undefined if it gives none. */
export function remoteCommand(program: string, plain: readonly string[]): string | undefined {
  const after = (flag: RegExp) => { const i = plain.findIndex((a) => flag.test(a)); return i < 0 ? undefined : plain[i].includes("=") ? plain[i].slice(plain[i].indexOf("=") + 1) : plain[i + 1]; };
  if (program === "ssh" || program === "mosh") {
    let i = 0;
    for (; i < plain.length && plain[i].startsWith("-"); i++) if (/^-[bcDEeFIiJLlmOoPpQRSWw]$/.test(plain[i])) i++;
    return plain.slice(i + 1).join(" ") || undefined;
  }
  const at = plain.indexOf("exec");
  if ((program === "kubectl" || program === "oc") && at >= 0) {
    const dashes = plain.indexOf("--");
    return dashes >= 0 ? plain.slice(dashes + 1).map(quote).join(" ") || undefined : undefined;
  }
  if ((program === "docker" || program === "podman") && at >= 0) {
    let i = at + 1;
    for (; i < plain.length && plain[i].startsWith("-"); i++) if (/^(-e|-u|-w|--env|--user|--workdir|--index)$/.test(plain[i])) i++;
    return plain.slice(i + 1).map(quote).join(" ") || undefined;
  }
  if (program === "heroku" && plain[0] === "run") return plain.slice(1).filter((a, i, all) => !a.startsWith("-") && !/^(-a|--app|-r|--remote|-s|--size)$/.test(all[i - 1] ?? "")).join(" ") || undefined;
  if (program === "fly" || program === "flyctl") return after(/^(-C|--command)(=|$)/);
  if (program === "az" && plain.includes("run-command")) {
    const at = plain.findIndex((a) => /^--scripts?(=|$)/.test(a));
    if (at < 0) return undefined;
    const rest = [plain[at].replace(/^--scripts?=?/, ""), ...plain.slice(at + 1)].filter(Boolean), end = rest.findIndex((a) => a.startsWith("--"));
    return rest.slice(0, end < 0 ? rest.length : end).join("\n") || undefined;
  }
  if (/^(az|aws|gcloud)$/.test(program)) return after(/^--command(=|$)/);
  return undefined;
}
