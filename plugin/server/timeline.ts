// Paseo 0.23.0 gives a client that says it takes pages at most 200 rows or 512 KiB of a chat at a time; Paseo 0.22.3 gives all that is asked. Every read of a chat goes through here.
import type { PaseoApi } from "@getpaseo/client";

export type Timeline = ReturnType<PaseoApi["agents"]["ref"]>["timeline"];
type Options = NonNullable<Parameters<Timeline["refetch"]>[0]> & { limit: number };

/** A `tail` or `before` page of up to `limit` rows. It throws if an older part cannot be read, so that a part is never taken for all of it. */
export async function readPage(timeline: Timeline, options: Options) {
  const first = await timeline.refetch(options);
  // A cursor from before a change of history gets the newest rows instead, which are not older than anything.
  if (options.direction === "before" && first.reset) throw new Error("The chat's history changed while it was read.");
  let page = first, entries = first.entries, asked = "";
  while (entries.length < options.limit && page.hasOlder && page.startCursor && JSON.stringify(page.startCursor) !== asked) {
    asked = JSON.stringify(page.startCursor);
    page = await timeline.refetch({ ...options, direction: "before", cursor: page.startCursor, limit: options.limit - entries.length });
    if (page.reset) throw new Error("The chat's history changed while it was read.");
    entries = [...page.entries, ...entries];
  }
  return page === first ? first : { ...first, entries, hasOlder: page.hasOlder, startCursor: page.startCursor };
}
