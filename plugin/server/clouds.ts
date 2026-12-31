// The forms of az and kubectl that only read but do not look like it. Each names what it allows: whatever else is there waits.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { looksOnly } from "./cli.ts";
import type { Part } from "./commands.ts";

type Arg = Part["args"][number];
export type Local = (path: string) => boolean;

/** It is not known as one word: the shell fills in something that nobody knows, one of several values, or may split or drop what it holds. */
export const unsure = (a: Arg) => a.open || a.texts.length > 1 || a.braced || a.glob || (a.loose && a.texts.some((t) => !t || /[\s*?[]/.test(t)));
/** What the shell fills in, marked. */
const filled = (text: string) => text.replace(/\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$\{\w+\}|\$\w+/g, "§");
/** Quoted, so whatever it holds stays one word. Without quotes it could become more options. */
const quoted = (a: Arg) => !a.loose && !a.braced && !a.glob;

/** Whether every unknown argument is the value of an option in `where`, which only says which thing is read. */
export function onlyWhere(p: Part, where: RegExp, also: (a: Arg, at: number) => boolean = () => false): boolean {
  return p.args.every((a, i) => {
    if (!unsure(a)) return true;
    if (!quoted(a)) return false;
    const before = p.args[i - 1];
    // Every value that it can have, not only the first one.
    if (before && !unsure(before) && where.test(before.texts[0])) return a.texts.every((t) => !t.startsWith("-"));
    return a.texts.every((t) => t.includes("=") && where.test(t.slice(0, t.indexOf("=")))) || also(a, i);
  });
}

type Flags = Record<string, "none" | "one" | "many">;
/** The options with their values, if each is one of `known` in full. Undefined for any other word. */
function options(args: readonly Arg[], known: Flags): { name: string; value?: Arg }[] | undefined {
  const out: { name: string; value?: Arg }[] = [];
  const named = (t: string) => (t.startsWith("--") && t.includes("=") ? t.slice(0, t.indexOf("=")) : t);
  for (let i = 0; i < args.length; i++) {
    const text = args[i].texts[0], name = named(text), eq = name === text ? -1 : name.length, kind = Object.hasOwn(known, name) ? known[name] : undefined;
    // The name of the option is the same whatever the shell fills in.
    if (!kind || (eq > 0 && kind === "none") || args[i].glob || args[i].braced || !args[i].texts.every((t) => named(t) === name && (eq < 0 || t[eq] === "="))) return;
    if (eq < 0 && unsure(args[i])) return;
    if (kind === "none") { out.push({ name }); continue; }
    if (eq > 0) { out.push({ name, value: { ...args[i], texts: args[i].texts.map((t) => t.slice(eq + 1)) } }); continue; }
    let taken = 0;
    while (i + 1 < args.length && !args[i + 1].texts.some((t) => t.startsWith("-")) && (kind === "many" || !taken)) { out.push({ name, value: args[++i] }); taken++; }
    if (!taken) return;
  }
  return out;
}

const HOSTS = /^(https:\/\/(management\.azure\.com|graph\.microsoft\.com)\/|\/(subscriptions|providers)([/?]|$))/;
/** Kinds of resources whose answer holds keys. */
const HOLD_KEYS = /^(configurations|authorizations|sourcecontrols|connections|expressroutecircuits)$/i;
/** Parts of a resource that hold none. Any other part asks: `config/web` as well as `authorizations`. */
const PARTS = /^(revisions|replicas|executions|instances|slots|databases|subnets|firewallrules|deployments|operations|agentpools|queues|topics|subscriptions|eventhubs|consumergroups|blobservices|containers|domains|usages|skus)$/i;
const GRAPH_KINDS = /^(users|groups|applications|serviceprincipals|organization|domains|directoryroles|directoryobjects|devices|subscribedskus)$/i;
const GRAPH_PARTS = /^(memberof|transitivememberof|members|transitivemembers|owners|ownedobjects|approleassignments|approleassignedto|directreports|manager|licensedetails|oauth2permissiongrants|\$count)$/i;
/** A part of an address that asks for a key, a password or another secret. */
const SECRET_PART = /(^|[^a-z])(keys?|secrets?|tokens?|passwords?|credentials?|sas)$|(keys|secrets|tokens|passwords|credentials|connectionstrings?|publishxml|kubeconfig|agentregistrationinformation|userdata|recoverykeys|appsettings|authsettings\w*)$|[a-z]Keys?$|^list\w*(key|secret|token|password|credential|sas|connectionstring|publishing|callbackurl)/i;
const secretAddress = (text: string) => {
  let plain = text;
  try { plain = decodeURIComponent(text); } catch { return true; }
  return plain.split(/[\s/?&=,()';]+/).some((part) => SECRET_PART.test(part));
};
/** Whether the path of an address is of a kind that is known to hold no key. `§`: what the shell fills in, which is only ever a name. */
function knownKind(address: string): boolean {
  const at = address.replace(/\?.*$/s, ""), s = at.replace(/^https:\/\/[^/]*/, "").replace(/^\/|\/$/g, "").split("/");
  let i = 0;
  const word = (w: RegExp) => i < s.length && w.test(s[i]) && ++i > 0;
  // A name is no kind, so `monkeys` asks for no key; one with `%` may hide a further part of the path.
  const name = () => i < s.length && !/^(\.{0,2}|providers)$/i.test(s[i]) && !(s[i].includes("%") && secretAddress(s[i])) && ++i > 0;
  const parts = (kinds: RegExp) => { while (word(kinds)) name(); };
  if (/^https:\/\/graph\./.test(at)) {
    if (!word(/^(v1\.0|beta)$/)) return false;
    if (word(/^me$/i)) parts(GRAPH_PARTS);
    else if (word(GRAPH_KINDS)) { name(); parts(GRAPH_PARTS); }
    return i === s.length;
  }
  if (word(/^subscriptions$/i) && name()) {
    if (word(/^resourcegroups$/i)) { if (name()) parts(/^(resources|deployments|operations)$/i); }
    else word(/^(locations|resources|tagnames)$/i);
  }
  while (word(/^providers$/i)) {
    if (!word(/^[\w-]+\.[\w.-]+$/)) return i === s.length;
    if (i === s.length) break;
    if (HOLD_KEYS.test(s[i]) || secretAddress(s[i]) || !name()) return false;
    if (name()) parts(PARTS);
  }
  return i === s.length;
}
/**
 * What the shell alone knows may only be the name of one thing: a whole part of the path after a written-out word such as `subscriptions`
 * or `containerApps`, or the version of the API. Elsewhere it would choose what is read.
 */
function namesOneThing(address: string): boolean {
  const at = address.indexOf("?"), path = (at < 0 ? address : address.slice(0, at)).replace(/^https:\/\/[^/]*/, "").split("/");
  return path.every((part, i) => !part.includes("§") || (part === "§" && /^[a-z]+$/i.test(path[i - 1] ?? "") && !/^(providers|beta)$/i.test(path[i - 1])))
    && (at < 0 || address.slice(at + 1).split("&").every((q) => !q.includes("§") || /^api-version=§$/.test(q)));
}
const AZ_REST: Flags = { "--method": "one", "-m": "one", "--url": "one", "--uri": "one", "-u": "one", "--headers": "many", "--uri-parameters": "many", "--url-parameters": "many", "--resource": "one", "--output-file": "one",
  "--subscription": "one", "--query": "one", "--output": "one", "-o": "one", "--only-show-errors": "none", "--skip-authorization-header": "none" };
const HEADER = /^(accept|accept-language|content-type|consistencylevel|user-agent|x-ms-client-request-id)=[\w .*/+;=,-]*$/i;
const PARAMETER = /^(api-version|\$?(filter|select|top|expand|orderby|search|count|skip|skiptoken|apply))=/;
/** Of these a value that the shell fills in chooses no fields. */
const FILLABLE = /^(api-version|\$?(filter|search|top|skip|orderby))=/;

/** `az rest` that gets from Azure Resource Manager or Microsoft Graph, without a body. */
export function restGet(p: Part, local: Local): boolean {
  // A variable set in front of it, such as a proxy or a config folder, can change where the login goes.
  if (p.step.plain[0] !== "rest" || p.settings.length) return false;
  const given = options(p.args.slice(1), AZ_REST);
  // az reads a file for a value that starts with `@`, also after the first `=`.
  if (!given || p.args.some((a) => a.texts.some((t) => /^[^=]*=?@/.test(t)))) return false;
  let urls = 0;
  return given.every(({ name, value }) => {
    if (!value) return true;
    const text = value.texts[0], known = !unsure(value);
    if (/^(--url|--uri|-u)$/.test(name)) {
      urls++;
      // The host is written out: nothing that the shell fills in comes before the path.
      return (known || quoted(value)) && value.texts.every((t) => {
        const all = value.open ? filled(t) : t, at = all.indexOf("?");
        return HOSTS.test(t) && !/[\\\x00-\x1f#]|^[^?]*[\s%]/.test(all) && (!value.open || namesOneThing(all)) && knownKind(all) && (at < 0 || !secretAddress(all.slice(at + 1)));
      });
    }
    if (/^--ur[il]-parameters$/.test(name)) return (known || quoted(value)) && value.texts.every((t) => (value.open ? FILLABLE : PARAMETER).test(t) && !secretAddress(filled(t).replaceAll(" ", "%20")));
    if (name === "--subscription") return known || (quoted(value) && value.texts.every((t) => !t.startsWith("-")));
    if (!known) return false;
    if (name === "--method" || name === "-m") return /^get$/i.test(text);
    if (name === "--headers") return HEADER.test(text);
    if (name === "--resource") return /^https:\/\/(management\.azure\.com|graph\.microsoft\.com)\/?$/.test(text);
    return name !== "--output-file" || local(text);
  }) && urls === 1;
}

/** What makes Bicep read a file or the environment while it compiles. */
const READS_MORE = /\b(load\w*(Content|AsBase64|FileInfo)|readEnvironmentVariable|externalInput\w*)\b|\\u\{/;
/** Whether compiling this file of the workspace, and the Bicep files that it names, reads nothing else. */
function compilesAlone(file: string, base: string, local: Local, seen = new Set<string>()): boolean {
  if (!local(file)) return false;
  const path = resolve(base, file);
  if (seen.has(path) || !/\.bicep(param)?$/i.test(path)) return true;
  seen.add(path);
  let text: string;
  try { if (seen.size > 40 || statSync(path).size > 500_000) return false; text = readFileSync(path, "utf8"); } catch { return false; }
  return !READS_MORE.test(text) && [...text.matchAll(/'([^'\n]*\.bicep(?:param)?)'/gi)].every(([, to]) => /^(br|ts)[:/]/.test(to) || (to !== "" && compilesAlone(resolve(dirname(path), to), base, local, seen)));
}

const WHAT_IF: Flags = { "-f": "one", "--template-file": "one", "-p": "many", "--parameters": "many", "-l": "one", "--location": "one", "-g": "one", "--resource-group": "one", "-n": "one", "--name": "one", "--subscription": "one",
  "--query": "one", "-o": "one", "--output": "one", "-r": "one", "--result-format": "one", "-m": "one", "--mode": "one", "--validation-level": "one", "--exclude-change-types": "many", "-x": "many", "--no-pretty-print": "none", "--no-prompt": "none", "--only-show-errors": "none" };
/** `az deployment sub|group what-if` of a template and parameters that are files of the workspace. */
export function whatIf(p: Part, local: Local): boolean {
  const [deployment, scope, verb] = p.step.plain;
  if (deployment !== "deployment" || !/^(sub|group)$/.test(scope ?? "") || verb !== "what-if") return false;
  // In a folder that only the shell knows, the file of that name here is another one.
  const given = p.adrift ? undefined : options(p.args.slice(3), WHAT_IF), compiles = (file: string) => compilesAlone(file, p.step.base, local);
  return !!given && given.every(({ name, value }) => {
    if (!value) return true;
    const text = value.texts[0];
    if (unsure(value)) return quoted(value) && /^(-g|--resource-group|-n|--name|--subscription)$/.test(name) && value.texts.every((t) => !t.startsWith("-"));
    if (name === "-f" || name === "--template-file") return compiles(text);
    if (name !== "-p" && name !== "--parameters") return true;
    const file = /^[^=]*=?@(.*)$/s.exec(text)?.[1] ?? (/\.(json|bicepparam)$/i.test(text) ? text : undefined);
    return file !== undefined ? compiles(file) : /^\w+=/.test(text);
  });
}

/** Programs that write no file, unless the output is sent into one. */
const WRITES_NOTHING = /^(|cd|pushd|popd|ls|cat|echo|printf|pwd|test|\[|\[\[|true|false|grep|egrep|rg|head|tail|wc|jq|which|date|export|set|sleep)$/;
/** Whether an earlier part of the command can write a file, so that what is read now may not be what gets compiled. */
export function writtenBefore(p: Part): boolean {
  return p.earlier.some(({ program, plain, targets }) => targets.length > 0 || (program === "az"
    ? !plain.includes("what-if") && (!looksOnly(program, plain) || plain.some((a) => /^(-f|--file|--output-file|--outfile|--outdir|--dest\w*|--path)(=|$)/.test(a)))
    : !WRITES_NOTHING.test(program)));
}

const BICEP: Flags = { "-f": "one", "--file": "one", "--outfile": "one", "--outdir": "one", "--stdout": "none", "--no-restore": "none", "--only-show-errors": "none" };
/** `az bicep build` or `build-params`, which writes next to its input or where it is told. */
export function bicepBuild(p: Part, local: Local): boolean {
  if (p.adrift || p.step.plain[0] !== "bicep" || !/^build(-params)?$/.test(p.step.plain[1] ?? "")) return false;
  const given = options(p.args.slice(2), BICEP);
  return !!given && given.some(({ name }) => name === "-f" || name === "--file") && given.every(({ name, value }) => !value || (!unsure(value) && (name === "-f" || name === "--file" ? compilesAlone(value.texts[0], p.step.base, local) : local(value.texts[0]))));
}

/** A path of the Kubernetes API that reads and holds no secret. */
const RAW = /^\/(healthz|livez|readyz|version|metrics|(api|apis|openapi)(\/[\w.-]+)*)(\?[\w=&.-]*)?$/;
/** `kubectl get --raw` of such a path, which is written out: whatever the shell fills in could be any path. */
export function rawGet(args: readonly Arg[]): boolean {
  if (args[0]?.texts[0] !== "get") return false;
  const given = options(args.slice(1), { "--raw": "one", "--context": "one", "--request-timeout": "one", "-n": "one", "--namespace": "one" });
  const paths = given?.filter((g) => g.name === "--raw") ?? [];
  if (!given || paths.length !== 1) return false;
  return given.every(({ name, value }) => {
    if (name !== "--raw") return !!value && (!unsure(value) || (quoted(value) && value.texts.every((t) => !t.startsWith("-"))));
    return !value!.open && quoted(value!) && value!.texts.every((t) => RAW.test(t) && !t.includes("..") && !/\/(secrets|proxy|exec|attach|portforward|token)([/?]|$)/i.test(t));
  });
}
