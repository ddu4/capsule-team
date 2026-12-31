# Capsule Team

Capsule Team is a plugin for [Paseo](https://paseo.sh). It gives you a team of coding agents that stays: a supervisor splits your goal into jobs, members do them in folders of their own, and what they learn is kept for the next job.

![The Team screen: your last request, the supervisor and two members, one of them working, beside the supervisor's chat.](docs/team.png)

## What you need

- Paseo 0.22.1 or later, on Node 22.16 or later (the Node that Ubuntu 24.04 ships is too old).
- GitHub Copilot or Claude Code, signed in and ready in Paseo. If you have only Codex, read [what it may do](#what-it-may-do-on-your-machine) first.
- A project folder, best a git repository. Set your git name and email, so members can commit.
- `npm` and internet access, to fetch the plugin's packages.

## Install and start your first team

1. Turn plugins on: in Paseo, **Settings > Plugins**, press **Turn on** on the **Installed** tab. Or in a terminal:

   ```bash
   paseo daemon config set pluginsEnabled true
   ```

2. Install Capsule Team:

   ```bash
   paseo plugin add git:ddu4/capsule-team:plugin
   ```

   Or in the app: **Settings > Plugins**, the **…** menu, **Install from source**, with `git:ddu4/capsule-team:plugin`. The app asks whether to allow the plugin. It runs outside any sandbox, so read this page first.

3. Add your project in Paseo with **Add project**. You do not need to open a workspace: the next step opens one if the project has none.

4. Open **Team** in the sidebar. Under **Workspace**, choose your project. Say what the team is for and, if you like, what it should do first. Check the supervisor's **Model**. Press **Create team**.

Only the supervisor starts. It adds members when the work needs them. Talk to it in its chat. The Team screen shows who works on what.

## What it may do on your machine

Members run as you, with your files and logins. Under **Capsule's rules**, the default, Capsule approves most requests at once and records them. Members write files, run commands and tests, install packages and commit without asking.

**Capsule's rules do not check what a Codex member does.** In Codex's Auto-review mode nothing reaches Capsule, so even a push does not wait for you. In its other modes you are asked only about what Codex's own sandbox stops (with Full Access, nothing), and you answer in the member's chat. For work where pushes and the like must wait, use Copilot or Claude Code. What follows is about those two.

A short list does not pass by itself:

- pushes, publishing, deploys and changes to cloud resources or remote databases
- sending data or files to another machine
- deleting or overwriting files outside the project and temp folders, or the whole project, `.git` or `.team`
- secrets, credentials and password stores, and a search of your whole home folder
- running as administrator, such as with `sudo`, unless Capsule knows that the command only reads
- changes to services, user accounts, the firewall or disks
- writing or changing a git hook
- your own Paseo, the team's settings and Capsule's records
- commands that cannot be undone or read, such as erasing a disk or running decoded text

A new team lets the supervisor answer these requests and passes the risky ones to you: a change of production; secrets, passwords and access rights; deleting for good, or changing anything outside the project; money and publishing; administrator commands that may change something, and changes to services, accounts, the firewall or disks; a force push, and a push or write to GitHub that changes `.github/`; your own Paseo and git settings; the team's settings and rules; and questions, and requests that Capsule could not check or cannot allow just once. So the supervisor may approve a normal push, or sending a file to another machine. To answer everything yourself, choose **I decide everything** in **Team settings**. The full list is in the [guide](docs/guide.md#what-waits-for-you).

## What it does not protect against

Capsule guards against mistakes, not against a hostile script or agent.

- It is not a sandbox. A script that a member runs can do anything you can.
- It judges a request by what it can see in it. If it sees nothing risky, it approves. An unusual spelling or a tool with a harmless name can pass.
- A member may read files outside the project.
- Copilot reads and searches files inside the project without asking, so Capsule does not see it, even for a file with secrets such as `.env`.
- `env` and `printenv` pass without a request, and print the tokens in your environment into the chat.
- A project script such as `npm run db:reset` can empty a remote database, if the project's settings point to one.
- Its rules for administrator commands, password stores and system changes are a list of known commands. A script can do the same things unseen, and so can a program that is not on the list. A `sudo` command that only reads, such as `sudo cat /var/log/syslog`, passes and is listed under **Worth a look**.
- Issues, messages and web pages can carry text that tries to steer an agent.
- What members read goes to the model provider you use.
- A member in a provider's own mode, or with Auto Accept, is not checked.

Start on a project you can restore.

## What it costs

Capsule is free. A team uses several chats, and you pay your model provider for each.

One measured first job: on a Mac, with the supervisor and one member both on Claude Haiku 5.5 through Copilot, adding a file and committing it took about 1.5 minutes and 1.4 AIU (the unit in which Copilot counts use). The supervisor's default is a Sonnet model, which costs more; this was not measured.

The Team screen shows what the team has used. For Claude Code, the figure is an estimate in dollars at list price. You can give a team a budget in **Team settings**.

## Limits

- A team has at most 4 members unless you change it.
- A trigger (a check on a timer) runs only while Paseo runs. A team can have 20.
- Small models make more mistakes.

## Supported systems and providers

| | Status |
| --- | --- |
| macOS | Tested. |
| Linux, ARM, Ubuntu 24.04 | Tested with stand-in models, not with real ones. |
| Linux, Intel or AMD | Not confirmed. |
| Windows | Not supported yet. Capsule cannot read Windows shell commands. |
| GitHub Copilot | Tested. |
| Claude Code | Tested with 2.1.358, mostly with a stand-in model. |
| Codex | Works as a member: start, messages, Capsule's tools, report, notes and wake. Capsule's rules do not check what it does: in Auto-review even a push does not wait. As supervisor, reviewer or Product: not tried. |
| Pi and other providers | Not tested. |

## Report a problem

Open an issue at <https://github.com/ddu4/capsule-team/issues>. Give your system, the Paseo version, the Capsule version line from the Team screen, what you did, what you expected and what happened. `paseo plugin logs capsule-team` shows the plugin's log. Remove secrets and private names before you post it.

More: the [guide](docs/guide.md) covers each part in detail, updates and removal.

## License

MIT. Copyright (c) 2026 ddu4.
