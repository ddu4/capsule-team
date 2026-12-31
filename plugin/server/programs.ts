// Lists of programs, for the stop list (stops.ts), what is worth a look (audit.ts), and what the user can allow for good (standing.ts).
const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

/** Read, search and print. They change nothing. */
export const READERS = words(`ls cat head tail wc grep egrep fgrep rg ag find fd tree stat file du df diff cmp comm sort uniq cut tr paste column nl rev fold jq yq awk gawk sed
  echo printf pwd cd which type command true false test [ date sleep seq basename dirname realpath readlink uname whoami hostname id ps lsof md5 md5sum shasum sha256sum cksum xxd hexdump od strings less more
  man export set unset read exit wait return local : fmt expand tac sw_vers nproc uptime`);
/** Write files they name. */
export const WRITERS = words("touch mkdir cp mv ln tee truncate");
/** Run a target that the project defines. The target's name decides. */
export const RUNNERS = words("make gmake just task rake mage gradle gradlew mvn mvnw ant bazel npm-run turbo nx moon");
/** Run a file or inline code. */
export const RUNTIMES = words("node bun deno python python3 ruby perl php tsx ts-node");
export const SHELLS = words("sh bash zsh dash fish ksh");

export const CLOUD = words(`kubectl helm kustomize k9s kind minikube eksctl oc ko argocd flux istioctl az azd azcopy gcloud gsutil bq aws sam cdk eb terraform tofu terragrunt pulumi ansible ansible-playbook
    packer vagrant docker docker-compose podman buildah skopeo nerdctl doctl hcloud linode-cli ibmcloud oci cf nomad consul vault salt chef puppet`);
export const DEPLOY = words("vercel netlify fly flyctl heroku firebase wrangler supabase railway render surge serverless sls sst amplify twine semantic-release release-it goreleaser np changeset lerna gem fastlane eas expo cap dokku gh-pages");
export const DATABASE = words("psql mysql mariadb mysqldump mysqladmin sqlite3 mongo mongosh mongodump mongorestore redis-cli pg_dump pg_restore pg_ctl createdb dropdb sqlcmd bcp duckdb clickhouse clickhouse-client cqlsh influx prisma");
export const FORGE = words("gh hub glab tea");
export const INSTALLERS = words("brew port apt apt-get dnf yum pacman apk snap npx bunx uvx pipx corepack nvm fnm volta asdf mise rustup pod carthage conda mamba");
/** Settings of the machine and its accounts. */
export const SYSTEM = words("sudo su doas chown crontab defaults launchctl systemctl service networksetup scutil systemsetup pmset csrutil spctl softwareupdate nvram tccutil kextload installer");

/** Target and script names that leave the machine or cannot be undone. */
export const RISKY_TARGET = /deploy|releas|publish|upload|destroy|provision|production|rollback|rollout|promote|migrat|terraform|infra|teardown|(^|[^a-z])(ship|prod|push|db|drop|reset|seed|wipe|nuke|purge|install|uninstall)($|[^a-z])/i;
/** Git that only reads: by its first word, and the listing forms of commands that can also write. */
export const GIT_READ = words(`status diff log show ls-files ls-tree ls-remote rev-parse rev-list blame annotate grep describe shortlog cat-file merge-base name-rev for-each-ref show-ref show-branch diff-tree diff-index
  diff-files check-ignore check-attr count-objects cherry whatchanged var version help fsck range-diff --version --help`);
export const GIT_LIST = /^(branch( (-[arv]+|--all|--remotes|--list|--show-current|--contains|--merged|--no-merged|--no-color|--sort=\S+|--format=.*))*|tag( (-l|--list)( \S+)?| -n\d*)?|remote( -v| show \S+| get-url \S+)?|stash (list|show)( .*)?|config (--get|--get-all|--list|-l|get|list)( .*)?|worktree list( .*)?|reflog( show)?( .*)?|notes (list|show)( .*)?|submodule( status)?|bisect (log|view))$/;

/** Paseo tools that would go around the board. They are declined, so nobody is asked. */
export const PASEO_BYPASS = words("send_agent_prompt subscribe_agent respond_to_permission");

/** Words of a query that change data. */
export const CHANGES_DATA = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|replace|flushall|flushdb|set|del)\b/i;
