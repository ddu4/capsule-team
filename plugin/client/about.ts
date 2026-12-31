// The small line under the team column of the Team view.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Capsule x.y.z · updated 23 Dec 2026". `updated` is the day of this version, YYYY-MM-DD, and is not shifted by a time zone. */
export function aboutLine(version: string, updated: string): string {
  const [y, m, d] = updated.split("-").map(Number);
  return `Capsule ${version} · updated ${MONTHS[m - 1] && d ? `${d} ${MONTHS[m - 1]} ${y}` : "at an unknown date"}`;
}

export type Version = { version: string; updated: string };
/** The line for this screen, unless Paseo runs another version of the server part: then both are named. A server that does not say is older. */
export function runningLine(screen: Version, server: Version | undefined): string {
  if (server?.version === screen.version && server.updated === screen.updated) return aboutLine(screen.version, screen.updated);
  return `This screen is ${aboutLine(screen.version, screen.updated)}, but Paseo runs ${server ? aboutLine(server.version, server.updated) : "an older version"}. Reload the app.`;
}
