// How figures are written, for the screens and for what the server says in words.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const aiu = (n: number) => (n >= 999_950 ? `${(n / 1e6).toFixed(1)}M` : n >= 999.5 ? `${(n / 1000).toFixed(1)}k` : n > 0 && n < 9.95 ? n.toFixed(1) : String(Math.round(n)));
export const money = (n: number) => (n >= 999.5 ? `$${(n / 1000).toFixed(1)}k` : n > 0 && n < 0.005 ? "<$0.01" : `$${n.toFixed(2)}`);
export function duration(ms: number) {
  const min = Math.round(ms / 60_000);
  return min < 1 ? (ms > 0 ? "under 1 min" : "0 min") : min < 60 ? `${min} min` : min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}
const two = (n: number) => String(n).padStart(2, "0");
export const dateOf = (at: number) => `${new Date(at).getDate()} ${MONTHS[new Date(at).getMonth()]}`;
export const clock = (at: number) => `${two(new Date(at).getHours())}:${two(new Date(at).getMinutes())}`;
export const stamp = (at: number) => `${dateOf(at)}, ${clock(at)}`;
