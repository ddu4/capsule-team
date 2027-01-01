# Capsule Team guide

Look up what you need. The [README](../README.md) has the short start.

- [Create a team](#create-a-team)
- [Members and models](#members-and-models)
- [What waits for you](#what-waits-for-you)
- [Who decides](#who-decides)
- [Worth a look and Always allow](#worth-a-look-and-always-allow)
- [Claude Code members](#claude-code-members)
- [Permissions per member](#permissions-per-member)
- [Review, check and finishing work](#review-check-and-finishing-work)
- [Events and triggers](#events-and-triggers)
- [A member that brings in work](#a-member-that-brings-in-work)
- [The Team screen: tracking, usage, budget, metrics](#the-team-screen)
- [Signals](#signals)
- [Skills and your rules](#skills-and-your-rules)
- [Files](#files)
- [A Paseo with a password, or a browser on another machine](#a-paseo-with-a-password)
- [Linux](#linux)
- [Update and remove](#update-and-remove)
- [Work on the code](#work-on-the-code)

## Create a team

Open **Team** in the sidebar, or run **New team in this workspace** from the Command Center. Choose a workspace, or a project that has none yet: Capsule then opens one. Say what the team is for and, if you like, what it should do first. Without a first job the supervisor says it is ready and waits.

Set how many members and which models the supervisor may use. You do not have to choose members: a team can start with only a supervisor. Under **Choose members yourself** you can add them, or let **Suggest from this folder** fill them in.

The model lists show every provider that is ready, so a team can use one provider or several. One provider that is not ready does not stop the others. Price marks show for Copilot's models only. Capsule marks a provider that it was not tested with.

## Members and models

The supervisor adds members when the work needs them, within your limits, and tells you each change in one line. Beyond your limits it asks you once, with one card under **Needs you** that allows or denies the whole change. It needs no card if your newest message to it is a plain order in English, such as "Add two new members on Claude Code with Sonnet 5.6." In a longer message the order must be the first or last paragraph, with no "no" or "not" anywhere and nothing pasted. Anything unclear gets the card.

A member starts with its first job. A Product member can also be written to before that: open it on the **Team** screen (on a phone, unfold it), write and press **Send**. That message starts its chat, which its assignments then go into. All members are ordinary Paseo agents. On a member's card you can edit it, deactivate it (its knowledge stays) and activate it again. **Team settings** holds the purpose, your rules, the limits and **Continue after Paseo was closed**.

You can archive a member's chat. When the member gets work again, Capsule brings that chat back, as Paseo's **Unarchive** does, and the work goes on there, under the permissions the member has by then. A large chat can take minutes to open, and Capsule waits up to 5 minutes. If no answer comes, or the connection to Paseo is lost, Capsule sends nothing and starts no new chat: the supervisor hears that the chat may open later and to try again then. While Capsule has no connection of its own to Paseo (a password it does not have, say), it can wait only 60 seconds, and does the same then. A new chat starts without the earlier conversation only if Paseo answers that it cannot bring the old one back (and the old one is archived again), the chat was deleted, or the member has moved to another provider since; Capsule tells the supervisor so. Clones' chats that Capsule archived stay archived.

The supervisor keeps what you decided, what each member is good for and what waits in its own store (`.team/seats/supervisor/`). It gets this back after its chat is shortened. How a chat is shortened depends on the provider:

- **Copilot.** Capsule shortens a member's chat before it wakes the member once the chat passes 120k tokens with a warm cache (50k once the cache ran out; 120k for a member on Luna). **Shorten chat at** on the member's card changes the 120k for that member, up to 400k where its model's window allows. After a plugin update, a very large chat can take some minutes to reload; its messages wait, and Capsule then shortens it as planned.
- **Claude.** Claude Code shortens its own chat, and Capsule tells it when: at 160k tokens (200k for the Product member where the model can hold that). **Shorten chat at** on the card changes it, from 80k up to 400k where the window allows; **Leave it to Claude Code** sends nothing. If your own Claude Code settings shorten chats earlier, that stays until you pick a size on the card; a size saved for a model also counts when the model is named the Bedrock way (`us.anthropic.…`, `global.anthropic.…`), and of several such names the smallest (with **Leave it to Claude Code**, Claude Code alone decides what counts). A running chat gets a new size once it is idle, by a reload. What Capsule tells Claude Code beats your Claude settings files, but the variable `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and company-managed settings beat it. Capsule sees the variable only where Paseo or your Claude settings set it, and does not read company-managed settings. After a shortening, the member gets its open work (the supervisor also its knowledge) from the board again with its next message from the team or when it calls `lookup` or `paseo-ask` (the supervisor: any team tool), not with a message that you write to it yourself. Messages that were already waiting behind the turn in which the chat was shortened all go without it; it comes with the next message prepared after that turn, or with the next such tool call. A shortening in the middle of a turn is noticed when the turn ends.
- **Codex.** Codex shortens its own chat, near 245k for most models. Capsule offers no size for it.

On Claude and Copilot, the **Team** screen has a **Compact** button on an idle member whose chat is large (Claude: from 80k; Copilot: from the member's "Shorten chat at", or from 50k once the cache ran out). For a Claude member it sends Claude's own `/compact` into the chat and takes a few seconds; messages from the team wait behind it. If it does not work (also if you stop it), you get a notification, and the member's details say **Failed**; its chat says why. **Not known** there instead means Capsule could not check it, or could not take `/compact` back, so it may still run. The size shown right after is Claude's estimate and too low, so the details give only the size before. A message you type into the chat while it runs can cancel it. There is no button for Codex.

The supervisor can also clone a member for a short task. A setting that is off by default lets a clone change files in its own git branch, which Capsule may then fast-forward into yours.

A member can ask the owner of a file, or another member, a question about it. This never interrupts and gives nobody work. It goes to you through the supervisor if it gets no answer. Paseo's own messaging tools are declined for members, so that all messages stay in one place. A member with Paseo's Auto Accept on is labelled and left alone: Capsule records nothing that it does.

A member's details on the Team screen show how often another member's part was in the way, next to the number of jobs. The supervisor gives the cause of each follow-up; you do nothing.

## What waits for you

Under **Capsule's rules**, which each member and the supervisor have unless you choose otherwise, Capsule approves permission requests at once and records them. Only this list waits, with a notification and a card on the Team screen:

- your own Paseo: reload, install, restart, stop, or changing its agents
- pushes, publishing, deploys, changes to cloud resources or remote databases, sending data or files to another machine
- deleting, overwriting or creating files outside the project and temp folders, also through a link, and deleting the project, `.git` or `.team` as a whole, and a delete that starts at the root with a plain variable, such as `rm -rf /$dir` or `rm -rf /${dir}`
- running as administrator (`sudo`, `doas`, `pkexec`, `run0`, `su`), unless Capsule knows that the command only reads
- changes to services, user accounts, the firewall or disks, such as `systemctl restart`, `useradd`, `ufw allow` or `fdisk`, also without `sudo`. Forms that only show, such as `systemctl status`, pass
- secrets and credentials: password stores such as `/etc/shadow` and keyrings, files with keys, variables with a login, what a cloud tool prints (also keys, app settings and `--show-values`, unless it is asked for names only and nothing such as `xargs` can add to the command), and a search or copy of your whole home folder
- a login that a `curl` or `wget` command takes from a variable or another command and sends in a header, unless Capsule can see that it goes only to this machine
- what cannot be undone on this machine: replacing, editing or removing your crontab, `launchctl unload`, `remove` or `bootout`, and deleting after `cd` into a folder that only the shell knows
- text that is decoded and run at once, such as `base64 -d | sh`: nobody can read what it does
- `git config --global`, erasing disks, shutting down
- writing, moving or deleting a git hook (in `.git/hooks`, or where `core.hooksPath` points), and pointing git at another hooks folder. Installers such as `npx husky` pass
- a change of `.team/team.toml` (limits and members), `.team/team.local.json` (what you allowed for good) or Capsule's records in `.team/run/`, by a member or the supervisor (the screens and the supervisor's staffing tool do not ask)
- a trigger command, unless Capsule can see that it only reads

Capsule stops what a request visibly does, also behind `npx`, `sudo`, `xargs` and the like, in inline Python and JavaScript, and by the name of a script, such as `npm run deploy`. If it cannot tell, it approves. If something goes wrong while it decides, or a command is too long to check within a second, the request waits for you. It guards against mistakes, not malice: a script that a member runs can still do anything.

When a request has waited 5 minutes for you, the supervisor is told, so that it gives other work to others. A question of the supervisor that work depends on also stands under **Needs you**, until you write to it. If a team has open work and nothing moves for 5 minutes without such a reason, one line on the Team screen says so.

## Who decides

**Team settings** has one choice: **The supervisor decides, and I get the risky ones** or **I decide everything**. A new team starts with the first.

The risky ones stay yours: a change of production; printing or changing secrets, passwords, access rights and roles; deleting for good, or changing anything outside the project; money and publishing; administrator commands that may change something, and changes to services, accounts, the firewall or disks; a force push, and a push or write to GitHub that changes `.github/`; your own Paseo and git settings; the team's settings and rules; and questions, and requests that Capsule could not check or cannot allow just once. The supervisor gets everything else that Capsule stops, and passes on what it cannot tell. This includes a normal push and sending a file to another machine. Capsule recognises the risky ones by plain words, so an odd spelling reaches the supervisor instead of you. Put other wishes in the team's rules, such as "Ask me before you merge". The Team screen shows what the supervisor decided and why. If it does not answer in 3 minutes, or Paseo does not confirm its answer, you are asked.

## Worth a look and Always allow

The Team screen shows, for example, "312 approved automatically, 3 worth a look", which unfolds. Listed are installs, `sudo` and system settings, throwing work away in git, deleting whole folders (unless git ignores them), changing another member's files that the job does not name, a login written out in a request that only reads from another machine, programs from outside the project, and places that only the shell knows, such as `$X/y`. Every request is in `.team/run/permissions.jsonl`.

For a push, publishing one npm package, one deploy script or one kind of change to one GitHub repository, the card also offers **Always allow**, and says exactly what: for example "pushing to origin (github.com/you/shop)". It never covers a forced push, deleting a branch or tag, or another remote. If the address, the package or a script changes, you are asked again. The Approvals part lists what you always allow, with **Take back**.

Do not use **Always allow** in Paseo's own card in the chat. Copilot then stops asking in that chat about the whole kind of command, for `git push` also forced ones, so Capsule can neither check nor record it. Capsule tells you when that happened. `/reset-allowed-tools` in that chat undoes it, and also clears approvals you saved for the folder.

## Claude Code members

If a Claude chat says that you are not signed in, run `claude auth login`, then send the chat a message.

A member that Capsule starts on a `claude/` model under its rules follows the same rules, in every Claude mode. A tool that Capsule does not know waits for you, and so does starting work with Paseo's own tools. A connector (MCP) tool is judged by its name: one with a neutral name, such as `run_command`, runs without a card even if it changes something, on Claude as on Copilot.

So that every call asks, such a member starts with its own settings: your Claude hooks and mods, and the project's, do not run in it, and your Claude settings files are not changed. Your `deny` rules still apply. A Claude chat from a provider entry under another name has no such settings: its own mode decides what asks, so do not count on Capsule there.

If you move a chat to another provider in Paseo's picker, those settings are lost. Capsule sets them again once the chat is idle (moved to Claude), or sets Auto Accept off (back to Copilot), and meanwhile tells you that it does not see the chat. The turn in which it moves is not checked. A member's card says where Capsule does not see what it does. Capsule is tested with Claude Code 2.1.358, and the card says so if yours is older.

## Codex members

Capsule's rules do not check what a Codex member does. In Auto-review nothing reaches Capsule, pushes included. In the other modes you are asked only about what Codex's sandbox stops, and you answer in its chat.

## Permissions per member

Each member, and the supervisor, runs under **Capsule's rules** unless you choose one of its provider's own modes (Claude or Copilot). The **Permissions** field stands under the model, when you create a team and in **Edit** on a member's card. Only these screens can choose a mode: no member, no `team.toml` and no change in Paseo does. A warning comes first, and only its **Use** button saves. A member added later starts with Capsule's rules.

In a mode, Capsule's rules and stop list are off for that chat, and its provider decides what asks. This includes Copilot's "Agent" and both Plan modes. What the mode does not ask about runs unchecked, among it pushes and deploys, deleting and overwriting files (also others' uncommitted work), reading secrets and sending data elsewhere, and changing your own Paseo, the team's settings and Capsule's records.

What the mode asks comes to you, not to the supervisor. In a Claude chat your own Claude hooks and allow rules apply again. A member in a mode gets no events: they go to the supervisor. A supervisor in a mode still reads events, which are text from outside, and can change the team.

The change applies to the same chat with its history: Copilot at once, also in the middle of a turn; Claude when the chat is next idle. Until then the old state holds, also back to the rules. The member's card stays marked and says whether the choice is in effect.

A mode switched in Paseo does not count as your choice. For Copilot, any mode but Agent is set back and Capsule asks "Was that you?" under **Needs you**. For Claude, only Auto and Bypass are asked about. Capsule sees a switch only after it happened. It offers no modes for other providers.

## Review, check and finishing work

The supervisor can have work reviewed by one member and tested by running it by another. Both look at the same commit at the same time, and the author gets their findings in one message once both have answered. A finding blocks only if the reviewer says how it saw the fault; the rest are notes. The reviewer also judges whether the work does what was asked. A small fix is looked at alone. A fix that changes only the wording of documentation is not looked at again; a check that failed still runs. A finding that the author disputes goes back to the member who raised it.

If checks were agreed and a done report leaves them out altogether, Capsule first sends it back to the member, once, to say what was run. Capsule asks the supervisor once before it closes work whose report says it is unfinished, or lists none of the agreed checks. Closing again goes through, and the board shows "closed with: not finished" or "no checks listed". After two reports by a member with no commit or finding, or 3 hours of work on one task, Capsule asks what the last two rounds brought, and the supervisor is told to tell you rather than start a third round with nothing new. Both numbers are guesses. Nothing is stopped.

## Events and triggers

Say in the chat what the supervisor should watch, such as new issues or whether a page answers. It writes the command, tries it, tells you what it found and registers it. Under Capsule's rules, the supervisor and members are refused Paseo's own heartbeats and schedules, and a Claude chat of a team is not offered Claude's own timer: a trigger is the way to watch something. Capsule then runs it on a timer without a model and wakes the receiver, by default the supervisor, only for what is new or changed. A team can have up to 20 triggers.

For a measurement such as a health check, one failure is not enough: a rule (say, 90 % of the last 10 checks) decides when it is an alert. A command that Capsule cannot see to only read waits for your yes on the Team screen, in plain words. A few programs in forms that only read pass, such as `gh issue list`, `curl` as GET, some `az` reads, `kubectl get` without secrets, `docker ps`, `ls`, `jq` and `grep`. Any other program (`git` too, as a repository's own settings can make it run programs), a script, or a runner such as `npm` or `make` waits for your yes and does not run before it.

After your yes, a change of a file that the command names pauses the trigger and asks again. A change of something else that it runs may go unnoticed, and the card says so. A trigger that fails goes to the supervisor first, and to you if it still fails an hour after. An event is closed only with what was checked live, and for one that somebody reported also the reply. Commands run with Paseo's environment, which may lack your shell's `PATH` when Paseo was started from the Dock.

The **Events** page lists what came in and the triggers in plain words. **Add trigger** asks what to watch and sends it to the supervisor's chat. You can drop an event, switch a trigger or all of them off (**Check for new events**), check now, remove, and set how long events gather and how many messages a day go out. It says when checks were missed. Triggers run only while Paseo runs. If **Check for new events** is off when the supervisor wants to test or add a trigger, a card on the Team screen asks you: **Allow** does what was asked and switches it on, unless the command fails, and the card names the other triggers that then run again.

### Text from strangers

An event carries text from strangers. A member that may bring in work can get events instead of the supervisor. It may change things without a question only in a turn that a job or your own message started, or one that goes on with it. In any other turn, plain reads and Capsule's own tools run, and everything else is put to the supervisor, or denied where it cannot answer. The same holds for a turn of another member that such text reaches. Text from strangers can still put a card on your screen for a call that is always yours.

An event that comes during a background job keeps the member locked until you or the supervisor writes. A member whose calls Capsule does not all see (Auto Accept, a Claude chat without Capsule's rules, Pi) gets no events. A member that ends its turn with an event still open is reminded once, and an hour later the supervisor gets it. An urgent thing that was closed as live and is down again is told at once; other repeats wait at least 30 minutes. Small models often do not pass requests on.

## A member that brings in work

A member that talks with people outside the team can be asked for something that it has no job for. Switch on **May bring in work** on its card: the switch saves at once, and is off by default, except for a Product member. When the supervisor proposes to switch it on or off, or to add a Product member, you get a card with **Allow** and **Deny**. The member then brings the request with the person's words, what is meant, how to tell it is done and the size. It appears on the **Events** page as "product asks: …", with its state. The supervisor has to start it, put it on the backlog or decline it with a reason. The member hears each step. The words are shown as quoted information. Capsule marks words that it recognises as typed by you in that member's chat. A message with a question mark, a colon or a quotation mark anywhere in it is not marked (an apostrophe in a word is fine), so put an instruction in a message of its own. The supervisor takes marked words as your decision, unless the member's account of what is meant names somebody else as their source, so for an ordinary go-ahead you need not say yes a second time. Words that are not marked count only as information. Capsule can be wrong: text that you pasted can be marked as yours, and one sentence out of a longer message can be taken for a decision that you did not mean. Marked words never approve a risky action. The switch takes effect when the member's chat is opened again, which Capsule does once it is idle; for a Copilot member, once it also has no open assignment.

## The Team screen

- **Worth knowing** (closed until you open it) says what matters now: what is stuck and since when, what waits, what was looked at, and what keeps coming back. It is made from what Capsule records, without a model.
- **Tracking** shows the backlog, your decisions, accepted risks and notes, with search and filters.
- **Used** shows the team's last 7 days, such as "11 h 24 min · 1.8k AIU · about $6.42": hours while anyone worked, AIU as Copilot counts them, and for Claude Code and Pi an estimate in dollars at list price. A figure that may miss something says "at least".
- **Budget** (in **Team settings**) sets a limit in hours, AIU and dollars, once or every week. At 80 % of hours or AIU the supervisor is told to finish; at 100 % nothing new starts. Running turns finish, so expect to go a little over. Dollars are estimates: they warn and ask, and stop the team only if you press **Stop the team**. Only you can change a budget.
- **Metrics** shows jobs finished, cost per job, how often the team waited for you, how many reviewed jobs still had problems at the second review, cost per day and by kind of work, each member, and finished jobs with cost and time. What is not known shows as a dash with the reason, never as 0. Costs in dollars are not your bill under a subscription.

## Signals

The supervisor is told some things as they happen: a command or tool that seems stuck, a turn that has shown no sign of life for 10 minutes, work that has come back three times, finished work left open, and a review that changed files. The Team screen shows what was sent. The limits are in `.team/team.toml` under `[signals]`. The supervisor can interrupt a member with a follow-up that cannot wait, and cancelling a job stops the turn that works on it. Your messages are never taken back. The supervisor can also give a job ahead of time that starts once others are closed.

## Skills and your rules

Capsule ships nine skills. Six are for the supervisor: decide after two reviews, act on a signal, change the team, clone a member, agree on a big goal before anyone builds, and check a finished result. Three are for kinds of member: `operate-live` for an operator, `talk-with-customers` for a Product member, and `plan-with-user` to plan with you.

The other jobs (review, split work, report to you, research, explore, risky change) start empty. Fill one with a team skill in `.team/skills/<job>/`, or name your own skill in `team.toml` under `[skills]` (for example `review = "my-review"`). **Which skill to use when** on the Team screen does the same, and also offers the skills of your Copilot plugins. **Skills** shows all of them, and you can add, edit, restore and give them there. The supervisor can write or change a team skill and give it out; you get one line for each change, and the version before is kept. A skill that you installed is not overwritten: a change to it becomes the team's own copy named `<name>-team`.

Copilot gives the descriptions of all skills 15,000 characters together, so with many skills installed a member would see only the names of the team's. Capsule therefore starts its Copilot members with `SKILL_CHAR_BUDGET=30000`, which adds to what each new chat reads; a value you set for Paseo or in its provider settings stays. A chat that already runs gets it the next time Paseo opens it.

What you want to hold from now on, the supervisor saves with your words in `.team/rules.md`, and every member sees it.

## Files

Capsule keeps its files in `.team/` in the project, and keeps them out of git through `.git/info/exclude`. After an update the team goes on with the same agents, chats and files. Members whose instructions changed get them once, with their next message. If an update must convert the files, it first saves them in `.team/backup/`, with steps to go back.

## A Paseo with a password

Capsule opens its own connection to Paseo and needs the password; there is nothing to set in Capsule. Put `?password=…` behind your address in `daemon.listen` of Paseo's `config.json`, as `127.0.0.1:6767?password=…` (keep your own address; percent-encode the password), and restart Paseo. This works beside a password set with `paseo daemon set-password`, and not with `tcp://` in front. With `paseo daemon run` or in Docker, `PASEO_PASSWORD` is enough; `paseo daemon start` drops that variable. While Capsule is kept out, the Team screen and Paseo's log say so. The screen still works and what you press there goes through, except what needs Capsule's own connection, such as changing a member's model or mode, or **Compact** on a Copilot member; a mode pick that needs that connection is refused and says why, also while the member's chat is archived. Members can read `PASEO_PASSWORD` if Paseo has it, because Paseo passes it on to the agents it starts.

To use Paseo from a browser on another machine, run these lines one at a time: the second asks for the password. In the third line, replace `YOUR_PASSWORD` with the password that you gave in the second line, percent-encoded:

```bash
paseo daemon config set features.webUi.enabled true
paseo daemon set-password
paseo daemon config set daemon.listen "0.0.0.0:6767?password=YOUR_PASSWORD"
paseo daemon restart
```

Keep your own address in `daemon.listen` when you add the password. A host name gives "403" until you add it to `daemon.hostnames`; the IP address works.

## Linux

Tried on Ubuntu 24.04 on ARM, with stand-in models. Ubuntu's own Node 18 is too old. From a new machine, with a sudo user and `curl`:

```bash
sudo apt-get update && sudo apt-get install -y git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
git config --global user.name "Your Name"; git config --global user.email "you@example.com"
sudo npm install -g @getpaseo/cli @github/copilot @anthropic-ai/claude-code
paseo daemon start
paseo daemon config set pluginsEnabled true
paseo daemon config set features.webUi.enabled true
paseo daemon restart
paseo plugin add git:ddu4/capsule-team:plugin
```

Then sign in to Copilot or Claude Code, and add a project. Without the app, this opens one:

```bash
paseo workspace create --isolation local --path ~/your-project
```

Open `http://localhost:6767` for the app. For a browser on another machine, see above.

## Update and remove

```bash
paseo plugin update capsule-team
paseo plugin remove capsule-team
paseo plugin logs capsule-team
```

Updating shows the old and new revision and asks you to confirm (`--yes` skips the question). It fetches the plugin's packages again, so it needs `npm` on Paseo's `PATH` and internet access. Removing the plugin leaves your `.team/` folders.

Paseo's **Plugins** page shows new commits of the default branch as updates, and after one the app asks you to **Allow** the plugin again.

## Work on the code

```bash
cd plugin && npm install && npm run typecheck && npm test
```

**Load check:** `node tools/plugin.mjs check` loads the plugin on a test daemon of its own checkout, starting and stopping the daemon if need be. It fails unless the plugin runs, answers and logs no error. It uses no model. Run it before you report a change to `plugin/index.server.ts`, `plugin/server/`, `plugin/shared/` or the dependencies as done: tests can pass on a plugin that does not load.
