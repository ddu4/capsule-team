// Administering the machine: programs whose purpose is to change services, accounts, the firewall or the disks, and what runs as administrator.

import { resolve } from "node:path";
import { operands, quote } from "./cli.ts";
import { onlyReads } from "./reads.ts";

const has = (plain: readonly string[], what: RegExp) => plain.some((a) => what.test(a));

const ACCOUNTS = /^(useradd|userdel|usermod|groupadd|groupdel|groupmod|adduser|deluser|addgroup|delgroup|chpasswd|newusers|gpasswd|chsh|chfn|vipw|vigr)$/;
const VOLUMES = /^(mkswap|swapoff|umount|lv(create|remove|resize|reduce|extend|change)|vg(create|remove|reduce|extend|change)|pv(create|remove|resize|change|move))$/;

/** Whether such a program is called in a form that changes something. The forms that only show pass. */
export function administers(program: string, plain: readonly string[]): boolean {
  if (has(plain, /^(--help|--version)$/) || (plain.length === 1 && /^(-h|-V)$/.test(plain[0]))) return false;
  const words = operands(plain, program === "systemctl" ? /^(-[HMtpnos]|--(host|machine|type|property|lines|output|state|signal|root))$/ : /^$/).map((w) => w.text);
  if (program === "systemctl") return !!words[0] && !/^(status|show|cat|help|list-[\w-]+|is-[\w-]+|get-default|show-environment)$/.test(words[0]);
  if (program === "service") return !!words.length && words[1] !== "status";
  if (ACCOUNTS.test(program) || VOLUMES.test(program) || /^(update-rc\.d|poweroff|telinit)$/.test(program)) return true;
  if (program === "passwd") return !has(plain, /^(-[a-zA-Z]*S|--status)$/);
  if (program === "chage") return !has(plain, /^(-[a-zA-Z]*l|--list)$/);
  if (program === "visudo") return !has(plain, /^(-[a-zA-Z]*c|--check)$/);
  if (program === "chkconfig") return !!plain.length && !has(plain, /^--list$/);
  if (program === "ufw") return !!words.length && !/^(status|show|version)$/.test(words[0]) && !(words[0] === "app" && /^(list|info)$/.test(words[1] ?? ""));
  if (/^(ip6?tables)(-nft|-legacy)?$/.test(program)) return has(plain, /^-[a-zA-Z]*[ADIRFZNXPE]|^--(append|delete|insert|replace|flush|zero|new-chain|delete-chain|policy|rename-chain)(=|$)/) || !has(plain, /^-[a-zA-Z]*[LSh]|^--(list|list-rules)$/);
  if (/^ip6?tables(-nft|-legacy)?-restore$/.test(program)) return true;
  if (program === "nft") return words[0] !== "list" || has(plain, /^(-[a-zA-Z]*f|--file)/);
  if (program === "firewall-cmd") return !plain.every((a) => /^--(list-[\w-]+|get-[\w-]+|query-[\w-]+|info-[\w-]+|state|permanent|zone)(=|$)/.test(a));
  if (/^(c|s)?fdisk$|^s?gdisk$|^parted$/.test(program)) return !has(plain, program === "sgdisk" ? /^(-p|--print)$/ : program === "sfdisk" ? /^(-l|-d|--list|--dump)$/ : /^(-l|--list)$/) && !(program === "parted" && words.at(-1) === "print");
  if (program === "wipefs") return has(plain, /^-[a-zA-Z]*[ao]|^--(all|offset)/);
  if (program === "mount") return !!words.length || has(plain, /^(-[a-zA-Z]*a|--all)$/);
  if (program === "swapon") return !!words.length || has(plain, /^(-[a-zA-Z]*a|--all)$/);
  if (program === "cryptsetup") return !!words[0] && !/^(status|isLuks)$/.test(words[0]);
  if (program === "zpool" || program === "zfs") return !!words[0] && !/^(list|status|get|version|history|iostat)$/.test(words[0]);
  if (program === "sysctl") return has(plain, /=|^(-[a-zA-Z]*[wp]|--(write|load|system))/);
  return false;
}

/** Options of sudo and its like that take a value. */
const TAKES = /^(-[ugpCDRTrth]|--(user|group|prompt|chdir|chroot|host|role|type|close-from|command-timeout))$/;
/** Programs that only look at the machine, beyond those that `onlyReads` knows. */
const INSPECTS = /^(journalctl|dmesg|du|df|lsof|ss|ps|free|stat|id|whoami|uptime|lsblk)$/;
const WRITING = /^--(vacuum-[\w-]+|rotate|flush|sync|setup-keys|update-catalog|relinquish-var|smart-relinquish-var|kill|clear|read-clear|console-off|console-on|console-level)(=|$)/;
/** Folders under which a search through all files meets a password store. */
const ABOVE_SECRETS = /^(\/|\/etc|\/root|\/(home|Users)(\/[^/]+)?|\/var|\/var\/backups|\/proc(\/.*)?|.*\/~[^/]*)$/;

/**
 * Whether a command run through `sudo` or `doas` is known to only read. What it reads is judged like any other command,
 * so a secret waits anyway; here also what could read one without naming it: a part that only the shell knows, or a search from high up.
 */
export function onlyLooks(plain: readonly string[], open: boolean, lock: { cwd: string; root: string }, env: NodeJS.ProcessEnv): boolean {
  const at = operands(plain, TAKES).find((w) => !/^[A-Za-z_]\w*=/.test(w.text))?.at, options = plain.slice(0, at);
  if (has(options, /^(-[AbBEHknNPSv]*[ise]|--(login|shell|edit))$|^[A-Z_]+=/) || open) return false;
  // `sudo -l` and `-v` run nothing.
  if (at === undefined) return !!plain.length && plain.every((a) => /^(-[lvVkKn]+|--(list|version|help|validate|reset-timestamp|remove-timestamp|non-interactive))$/.test(a));
  const [first, ...args] = plain.slice(at), program = first.replace(/^\/(usr\/)?s?bin\//, "");
  if (/^([ef]?grep|rg|diff)$/.test(program) && (program === "rg" || has(args, /^-[a-zA-Z]*[rR]|^--(recursive|dereference-recursive)$/)) && has(args.map((a) => resolve(lock.cwd, a)), ABOVE_SECRETS)) return false;
  if (INSPECTS.test(program)) return !has(args, WRITING) && !(program === "dmesg" && has(args, /^-[a-zA-Z]*[cCDEn]/)) && !(program === "ss" && has(args, /^-[a-zA-Z]*K/));
  if (/^(systemctl|service|ufw|ip6?tables(-nft|-legacy)?|nft|firewall-cmd|passwd|chage|fdisk|sfdisk|sgdisk|parted|wipefs|mount|swapon|cryptsetup|zpool|zfs|sysctl)$/.test(program)) return !administers(program, args);
  return onlyReads([program, ...args].map(quote).join(" "), env, lock) === undefined;
}
