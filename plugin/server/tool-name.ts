import type { Board } from "./core/board.ts";

/** What a member's own tool names begin with in its chat, by its model's provider. */
export const toolPrefix = (model: string | undefined) => (model?.startsWith("copilot/") ? "paseo-" : model?.startsWith("claude/") ? "mcp__paseo__" : "");
/** One of Capsule's tools in a text that tells a member to call it. Copilot's Haiku types a bare name into the shell, so it gets more words. */
export const toolCall = (prefix: string, name: string) => (prefix === "paseo-" ? `the paseo-${name} tool` : `${prefix}${name}`);
export const notShell = (prefix: string) => (prefix === "paseo-" ? " (a tool call, not a shell command)" : "");
/** The last line of an assignment, as a pattern: every wording that chats hold. */
export const replyCall = (id: string) => `Reply: call (?:report|mcp__paseo__report|the paseo-report tool \\(a tool call, not a shell command\\)) with assignment ${id}, then end your turn`;
/** The tool prefix of a member, by the model it was started on. */
export const seatTool = (board: Board, seat: string | undefined) => toolPrefix(board.seats().find((s) => s.name === seat)?.model);
/** The supervisor's tool for requests, as the chat of a provider shows it. */
export const decideTool = (provider: string | undefined) => `${toolPrefix(`${provider}/`)}decide`;
