// The one kind of mongosh call to a remote database that is known to only read. This reads no JavaScript; whatever does not fit is stopped.

const ALONE = ["--quiet", "--norc", "--tls"], VALUED = ["--host", "--port", "-u", "--username", "-p", "--password", "--authenticationDatabase", "--eval"];

/** The texts that the call runs, or undefined if it says anything that is not known. */
function evals(args: readonly string[]): string[] | undefined {
  const texts: string[] = [], words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i], at = a.startsWith("--") ? a.indexOf("=") : -1, flag = at < 0 ? a : a.slice(0, at);
    if (VALUED.includes(flag)) {
      const value = at < 0 ? args[++i] : a.slice(at + 1);
      if (value === undefined) return;
      if (flag === "--eval") texts.push(value);
    } else if (a.startsWith("-") && a.length > 1) {
      if (!ALONE.includes(a)) return;
    } else words.push(a);
  }
  return words.length <= 1 && words.every((w) => /^(mongodb(\+srv)?:\/\/\S+|[\w-]+)$/.test(w)) ? texts : undefined;
}

const METHODS = "find|findOne|count|countDocuments";

/** The whole call is one read with data that is written out, and no script file. */
export function plainMongoRead(args: readonly string[]): boolean {
  const texts = evals(args), text = texts?.[0]?.replace(/;\s*$/, "");
  // These operators run code, also in a find.
  if (texts?.length !== 1 || !text || !/^\s*db\./.test(text) || /[\\`]|\$(where|function|accumulator)\b/i.test(text)) return false;
  // What stands in a string is a value: `';'` and `'$x'` do nothing. `$gt` and the like are names of operators.
  const bare = text.replace(/'[^'\n]*'|"[^"\n]*"/g, "0").replace(/(?<=[{,]\s*)\$(?=[a-z]+\s*:)/gi, "");
  if (bare.includes(";") || /\$|\/\/|\/\*/.test(bare)) return false;
  const literal = (inside: string) => !inside.replace(/(?<=[{,]\s*)[A-Za-z_]\w*(?=\s*:)/g, "").replace(/\b(true|false|null)\b|(?<![\w.])-?\d+(\.\d+)?(?![\w.])|[{}[\]\s,:]/g, "");
  const call = new RegExp(`^\\s*db\\.\\w+\\.(?:${METHODS})\\(([^()]*)\\)((?:\\.(?:limit|sort|skip|count|toArray|pretty)\\([^()]*\\))*)\\s*$`).exec(bare);
  return !!call && literal(call[1]) && [...call[2].matchAll(/\(([^()]*)\)/g)].every((m) => literal(m[1]));
}

/** Whether a command can give a client other input than its arguments say: a file or a process as input, or code run by the shell. */
export const otherInput = (command: string) => /<|(^|[;&|\n({]|\bthen|\bdo)\s*(exec|source|eval|\.)\s/.test(command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "0"));
