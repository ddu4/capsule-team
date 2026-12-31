// Cloud and forge tools that print a login or the content of a secret. Listing names is fine.
import { rawGet } from "./clouds.ts";
import { operands, values } from "./cli.ts";
import type { Part } from "./commands.ts";

export const SECRET_WORD = /secret|token(?!iz)|credential|passw|(private|access|api|account|storage)[-_]?keys?\b|publishing-profile/i;

/** az, aws and gcloud also take the start of a flag for the flag. */
const starts = (arg: string, flag: string, least: string) => { const name = arg.split("=")[0]; return name.startsWith(least) && flag.startsWith(name); };
const SHOWS: readonly (readonly [flag: string, least: string])[] = [["--show-values", "--sh"], ["--show-secrets", "--sh"], ["--include-secrets", "--include-s"], ["--with-secrets", "--with-s"], ["--include-attrib-secret", "--include-at"], ["--include-static-delivery-attribute-secret", "--include-st"], ["--resolve-keyvault", "--resolve-k"]];

/** Commands that print what is in an app's settings, or keys, without a word that says so. */
const AZ_PRINTS = [
  /^(webapp|functionapp|logicapp|staticwebapp) (config )?(appsettings|connection-string) (list|show)\b/, /^staticwebapp secrets list\b/,
  /^(webapp|functionapp|logicapp) deployment list-publishing-profiles\b/, /^(webapp|functionapp) config (container|backup) show\b/,
  /^iot (hub|dps) (shared-access-)?policy (list|show)\b/, /^(?!keyvault |sshkey )(.* )?(key|keys|[\w-]+-keys?) (list|show)\b/,
  /^(?!keyvault )(.* )?list-[\w-]*(secrets?|keys?|credentials?|tokens?|passwords?|connection-strings?|publishing|callback-url)\b/,
  // The answer holds a shared, service or authorization key (the output schemas of az 2.91).
  /^network (vpn-connection|express-route( (peering|auth))?) (show|list)(\s|$)/,
];
const AWS_PRINTS = /^(lambda (get-function|get-function-configuration|list-functions|list-versions-by-function)|elasticbeanstalk describe-configuration-settings|ecr get-login|cognito-idp describe-user-pool-client|appsync list-api-keys|lightsail (get-instance-access-details|download-default-key-pair))\b/;

/** A field of a JMESPath that names something, and holds nothing else. */
const NAME_FIELD = /^(name|\w*Name|\w*Arn|slotSetting|type|kind|id)$/;
/** A field that describes a thing and holds no value of it. */
const ABOUT_FIELD = /^\s*(name|state|status|region|runtime|updateTime)\s*(:.*)?$/;
/** Whether a `--query` or `--format` asks for names only. */
function namesOnly(query: string): boolean {
  const format = /^(value|table|csv|list)(\[[\w-]*\])?\(([^()]*)\)$/.exec(query);
  if (format) return format[3].split(",").every((f) => ABOUT_FIELD.test(f));
  // A filter may only look at names.
  const rest = query.replace(/\[\?(?:(?:starts_with|ends_with|contains)\(name,\s*'[^']*'\)|name\s*[!=]=\s*'[^']*')\]/g, "[]").replace(/\[\d*\*?\]/g, "").replace(/^\./, "");
  const picked = /^((?:\w+\.)*)(?:\{([^{}]*)\}|keys\((?:@|[\w.]+)\)|(\w+))$/.exec(rest.replace(/\.(?=\{)/, "."));
  // A count.
  if (/^length\((@|[\w.]*)\)$/.test(rest)) return true;
  if (!picked) return false;
  if (picked[2] !== undefined) return picked[2].split(",").every((f) => { const m = /^\s*\w+\s*:\s*(\w+)\s*$/.exec(f); return !!m && NAME_FIELD.test(m[1]); });
  return picked[3] === undefined || NAME_FIELD.test(picked[3]);
}

/** The tool also logs what it got, before anything picks from it. */
const logsAll = (plain: readonly string[]) => plain.some((a) => starts(a, "--debug", "--de") || starts(a, "--log-http", "--log-h")) || values(plain, "", "verbosity").includes("debug");
/** A field of a Lambda function that says how it is, outside the variables it runs with. */
const LAMBDA_FIELD = /^((Configuration|Functions\[\]|Versions\[\])\.)?(State|LastUpdateStatus|LastModified|Runtime|Handler|Version|CodeSize|MemorySize|Timeout)$/;
/** `sure`: no word that is not known can add to what was asked for. */
const limited = (program: string, plain: readonly string[], sure: boolean) => {
  const asked = [...values(plain, "", "query"), ...(program === "gcloud" ? values(plain, "", "format") : [])];
  // The tools take the start of an option for the option, and then the last one counts.
  const short = [...values(plain, "", "q", "qu", "que", "quer"), ...(program === "gcloud" ? values(plain, "", "f", "fo", "for", "form", "forma") : [])];
  const lambda = program === "aws" && operands(plain)[0]?.text === "lambda";
  return sure && asked.length > 0 && [...asked, ...short].every((q) => namesOnly(q) || (lambda && LAMBDA_FIELD.test(q))) && !logsAll(plain);
};
function prints(program: string, plain: readonly string[], line: string): boolean {
  if (program === "az") return plain.some((a) => !/=false$/i.test(a) && SHOWS.some(([flag, least]) => starts(a, flag, least))) || AZ_PRINTS.some((p) => p.test(line));
  if (program === "aws") return AWS_PRINTS.test(line);
  if (program === "gcloud") return /^(beta |alpha )?functions (describe|list)\b/.test(line) && (/ describe\b/.test(line) || values(plain, "", "format").length > 0 || logsAll(plain));
  return false;
}

/** Names that hold a word for a secret but are a setting about one. */
const SETTING = /passw(or)?d[-_]?(auth(entication)?([-_]?(enabled|disabled))?|polic(y|ies)|login([-_]?enabled)?|last[-_]?(used|set|changed)|expir[a-z]*|rotation[a-z]*|length|complexity|enabled|disabled|reset([-_]?enabled)?)(?![a-z])|automountServiceAccountToken/gi;
/** The argument without those names; in a query also without a label that is given to one of them. */
function withoutSettings(arg: string, query: boolean): string {
  const cut = arg.replace(SETTING, "\0");
  return query ? cut.replace(/\bpassw\w*\s*:\s*(?=[\w.]*\0)/gi, "") : cut;
}
/** Reads that tell about a secret without its value. */
const ABOUT: Record<string, RegExp> = { aws: /^(secretsmanager (describe-secret|list-secret-version-ids)|iam get-credential-report)\b/, gcloud: /^(beta |alpha )?secrets (versions )?describe\b/ };

/** Options that take the next word as their value. */
const VALUED = /^(-g|--resource-group|-n|--name|--subscription|--query|-o|--output|--secret-name|--vault-name|--ids|--environment|--job-name|--revision|--replica|--container|--location|--tail|--type|--resource-type|--account-name|--region|--profile|--project|--format|--context|--namespace)$/;
/** Commands of which a flag decides whether a secret is printed. */
const DECIDED: Record<string, RegExp> = { az: /^(containerapp|resource|bot)\b|\bsecrets?\b/, aws: /^ssm get-parameters?(-by-path|-history)?\b/, gcloud: /^(beta |alpha )?functions list\b/, kubectl: /^config view\b/, oc: /^config view\b/, gh: /^auth status\b/ };
/** Of those, the ones that have such an option (az as installed, 2.91), so that a value without quotes could add it. */
const HAS_OPTION: Record<string, readonly (readonly [RegExp, string])[]> = {
  az: [[/^containerapp show\b/, "--show-secrets"], [/^containerapp (job )?secret list\b/, "--show-values"], [/^(bot \S+|ams content-key-policy) show\b/, "--with-secrets"], [/^eventgrid (.* )?event-subscription (show|list)\b/, "--include-attrib-secret"]],
  aws: [[DECIDED.aws, "--with-decryption"]], gcloud: [[DECIDED.gcloud, "--format"]], kubectl: [[DECIDED.kubectl, "--raw"]], oc: [[DECIDED.oc, "--raw"]], gh: [[DECIDED.gh, "--show-token"]],
};
/**
 * What the shell fills in may be a flag. `word`: it stands where one can. `split`: it is the value of an option, but without quotes
 * it can be several words or names of files.
 */
function mayBeFlag(args: Part["args"], i: number): "word" | "split" | undefined {
  const a = args[i];
  const splits = a.loose && (a.open || a.texts.some((t) => /[*?[]/.test(t)));
  if (!splits && !(a.open && a.texts.some((t) => /^[$`-]/.test(t)))) return;
  const valued = a.texts.every((t) => /^--?[\w-]+=/.test(t)) || (i > 0 && VALUED.test(args[i - 1].texts[0]));
  // `"$@"` is several words also in quotes.
  if (!valued || a.texts.some((t) => /\$\{?[@!]|\[@\]/.test(t))) return "word";
  return splits ? "split" : undefined;
}
type Said = { text: string; data: boolean };
/** The words of the command once for every value that an argument can have, each with the first value of the others. */
function readings(args: Part["args"]): Said[][] {
  const words = (a: Part["args"][number], text: string): Said[] => (a.loose && !a.open ? text.split(/\s+/).filter(Boolean) : [text]).map((t) => ({ text: t, data: a.data }));
  const first = args.map((a) => words(a, a.texts[0]));
  return [first.flat(), ...args.flatMap((a, i) => a.texts.slice(1).map((t) => first.flatMap((w, j) => (j === i ? words(a, t) : w))))];
}

/**
 * Whether it prints a secret; a text says why, where only a missing quote makes it so. `fed`: `xargs` or `parallel` add words that
 * nobody sees.
 */
export function showsSecret(program: string, args: Part["args"], fed = false): boolean | string {
  const kinds = args.map((_, i) => mayBeFlag(args, i)), split = kinds.indexOf("split");
  const word = kinds.includes("word"), sure = !word && split < 0 && !fed;
  let why: string | undefined;
  const found = readings(args).some((said) => {
    const plain = said.map((w) => w.text), line = operands(plain).map((w) => w.text).join(" ");
    if ((word && DECIDED[program]?.test(line)) || (fed && program === "az" && /^containerapp (job )?secret list\b/.test(line))) return true;
    if (shows(program, args, said, plain, line, sure, fed)) return true;
    const option = split < 0 ? undefined : HAS_OPTION[program]?.find(([what]) => what.test(line))?.[1];
    if (option) why = `could print secrets: "${args[split].texts[0].slice(0, 40)}" is not quoted and could add ${option}`;
    return false;
  });
  return found || (why ?? false);
}

function shows(program: string, args: Part["args"], said: readonly Said[], plain: readonly string[], line: string, sure: boolean, fed: boolean): boolean {
  const verbs = operands(plain).slice(0, 3).map((w) => w.text);
  if (/^(heroku|railway)$/.test(program) && /^(config|variables)$/.test(verbs[0] ?? "")) return true;
  if (plain.some((a) => starts(a, "--with-decryption", "--with-d"))) return true;
  if (verbs[0] === "env" && /^(pull|get)$/.test(verbs[1] ?? "") || /^env:(get|list|clone)$/.test(verbs[0] ?? "")) return true;
  if (program === "vault" && /^(read|kv get|login|token\b)/.test(verbs.join(" "))) return true;
  if (/^gh$/.test(program) && verbs[0] === "auth") return verbs[1] !== "status" || plain.some((a) => /^(--show-token|-a*t)(=(?!false$).*)?$/.test(a));
  if (program === "oc" && verbs[0] === "whoami" && plain.some((a) => /^(--show-token|-t)(=(?!false$).*)?$/.test(a))) return true;
  // az leaves the values out of what it prints, not out of what it logs.
  if (program === "az" && logsAll(plain) && operands(plain).some((w) => w.text === "secret")) return true;
  const names = limited(program, plain, sure);
  if (program === "az" && !names && /\b(keys|access-keys?|credentials?|connection-strings?) (list|show|renew)\b|\b(list-keys|list-connection-strings|show-connection-string)\b/.test(plain.join(" "))) return true;
  if (!names && prints(program, plain, line)) return true;
  if (ABOUT[program]?.test(line)) return false;
  // Text that a person reads is no name of a secret.
  const asks = (a: string, i: number) => /^--(query|format)=|^jsonpath|^(-o|--output)=?(jsonpath|go-template|custom-columns)/.test(a) || /^--(query|format)$/.test(plain[i - 1] ?? "");
  const named = plain.filter((a, i) => !said[i].data && !/^(-[mbtSL]|--(search|title|body|message|label|description|notes))$/.test(plain[i - 1] ?? "") && !/^--(search|title|body|message|label|description|notes)=/.test(a) && SECRET_WORD.test(withoutSettings(a, asks(a, i))) && !/^[./]|\.\w{2,4}$/.test(a));
  if (/^(kubectl|oc)$/.test(program)) return ((fed || !rawGet(args)) && plain.some((a) => /^--raw(=(?!false$).*)?$/i.test(a))) || (named.length > 0 && values(plain, "o", "output", "template").some((o) => !/^(name|wide)$/.test(o)));
  return named.length > 0 && !verbs.some((v) => /^(ls|list|list-.*)$/.test(v)) && !/^(create|apply|install|upgrade)$/.test(verbs[0] ?? "");
}
