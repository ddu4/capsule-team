// The files that a command names, read as the shell reads it, for the comparison before an allow.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { follow, literalHeredoc, type Part } from "./commands.ts";
import { SHELLS } from "./programs.ts";

/** `folder`: all files in it count, if it is one. */
export type Named = { path: string; folder: boolean };

/** An option after which a file is read. */
const READS = /^(-[a-zA-Z]*[fk]=?|--[\w-]*(file|filename|template|values|uri)[\w-]*=?)/;
const ADDRESS = /^(?!file:)[a-z][\w+.-]*:\/\//i;
/** `name:$TAG`, `reg.example.com/name:v-$TAG`, also after `-t=` or `container=`. */
const IMAGE_TAG = /^(-t|--tag=|--image=|[\w.-]+=)?([\w.-]+(:\d+)?\/)*[\w.-]{2,}:[\w.-]*\$\{?\w+\}?[\w.-]*$/;

/**
 * Every argument that may be a file or a folder is taken, whatever the option before it, also joined to option letters. Of git only files:
 * what a push sends is compared on its own. `whole`: false if a name of a file that would be read cannot be told; the others are still given.
 */
export function named(command: string, cwd: string, root: string, depth = 0): { names: Named[]; whole: boolean } {
  const out: Named[] = [];
  let unknown = false, filled = false, onlyPrinted = true;
  // A quoted here-document is text as written; followed, its lines would look like commands of their own.
  const read = command.replace(/\$\(\s*cat <<-?[ \t]*(['"])([\w.-]+)\1\n[\s\S]*?\n\t*\2\n?[ \t]*\)/g, (all) => (literalHeredoc(all) ? "text" : all));
  follow(read, { root, cwd, role: "seat", seat: "", owners: [] }, (p: Part) => {
    const { program } = p, plain = p.step.plain;
    const add = (value: string, folder: boolean) => { if (value && value !== "-") out.push({ path: resolve(p.step.base, value.replace(/^~(?=\/|$)/, homedir())), folder }); };
    if (!/^(cd|pushd|popd)$/.test(program)) plain.forEach((word, i) => {
      if (program === "git" && /^(-[a-zA-Z]*m|--message)$/.test(plain[i - 1] ?? "")) return;
      const a = p.args[i];
      // The tag of an image (`reg/app:$SHA`) is no file, and a text written out in the command is known.
      const known = !!a && a.texts.length === 1 && (literalHeredoc(a.texts[0]) || (a.open && !a.loose && IMAGE_TAG.test(word) && /^(docker|podman|nerdctl|buildah|az|kubectl|gcloud|helm)$/.test(program)));
      if (!/^(echo|printf)$/.test(program) && !known && (!a || a.open || a.glob || a.texts.length !== 1 || (a.braced && /,|\.\./.test(word)))) unknown = true;
      if (p.adrift && !/^[-/~]/.test(word)) unknown = true;
      const [option = ""] = READS.exec(word) ?? [];
      if (ADDRESS.test(word.slice(option.length)) && (option || READS.test(plain[i - 1] ?? ""))) unknown = true;
      // What comes through a pipe is known only if it is printed from what the command shows.
      if (/^(-|-[a-zA-Z]*f-|.*=-|\/dev\/stdin)$/.test(word) && p.step.piped && !onlyPrinted) unknown = true;
      if (/(@|file:\/\/)[$`]/.test(word)) unknown = true;
      // `-fapp.yaml`, also behind other letters.
      const letters = /^-(?!-)[a-zA-Z]*/.exec(word)?.[0].length ?? 0;
      const joined = Array.from({ length: Math.max(0, letters - 1) }, (_, k) => word.slice(k + 2));
      for (const piece of [word, word.replace(/^file:\/\//, ""), ...word.split(/[=,@]/), ...joined, ...(a?.loose ? word.split(/\s+/) : [])]) add(piece, program !== "git");
      // Code and text that names files in quotes.
      if (/\s|['"]/.test(word)) for (const [, quoted] of word.matchAll(/['"]([^'"\n]+)['"]/g)) add(quoted, false);
      if (SHELLS.has(program) && /^-[a-zA-Z]*c$/.test(plain[i - 1] ?? "") && depth < 3) {
        const inner = named(word, p.step.base, root, depth + 1);
        out.push(...inner.names);
        unknown ||= !inner.whole;
      }
    });
    for (const input of p.inputs) { if (/[$`*?]/.test(input)) unknown = true; else add(input, false); }
    for (const body of p.bodies) for (const word of body.split(/[\s"'`();,&|<>=]+/)) add(word, false);
    filled ||= p.args.some((a) => a.open);
    onlyPrinted &&= /^(cat|echo|printf|cd)$/.test(program) && !filled;
  });
  return { names: out, whole: !unknown };
}
