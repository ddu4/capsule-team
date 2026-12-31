// What a cloud tool prints that is a login or a secret, and reads of a cloud that need no yes. No command here is run.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { needsApproval } from "../server/event-run.ts";
import { judge } from "../server/rules.ts";
import type { Context } from "../server/scope.ts";
import { stopIn } from "../server/stops.ts";
import { openTeam } from "../server/team.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { request, setUp } from "./paseo.ts";

function approvals(t: TestContext) {
  const root = tmpdir(t, "cloud-");
  write(`${root}/web/a.js`, "");
  write(`${root}/web/main.bicep`, "module n './net.bicep' = { name: 'n' }\nmodule r 'br/public:avm/res/x:1.0' = { name: 'r' }\n");
  write(`${root}/web/net.bicep`, "param location string = 'eastus'\n");
  write(`${root}/web/main.parameters.json`, "{}");
  write(`${root}/web/p.json`, "{}");
  write(`${root}/web/env.bicepparam`, "using './main.bicep'\nparam k = readEnvironmentVariable('HOME')\n");
  write(`${root}/web/file.bicep`, "var k = loadTextContent('a.js')\n");
  write(`${root}/web/sys.bicep`, "var k = sys.loadFileAsBase64('a.js')\n");
  write(`${root}/web/deep.bicep`, "module f './file.bicep' = { name: 'f' }\n");
  write(`${root}/web/out.bicep`, "module f '../../x.bicep' = { name: 'f' }\n");
  const c: Context = { root, cwd: root, role: "seat", seat: "web", owners: [] };
  return (command: string) => stopIn(command, c);
}

const SECRET = [
  "az containerapp secret list -g g -n n --show-values", "az containerapp job secret list -g g -n n --show-values", "az containerapp secret list -g g -n n --sho",
  "az containerapp show -g g -n n --show-secrets", "az containerapp list --show-secrets", "az containerapp job show -g g -n n --show-s", "az resource show --ids x --include-secrets", "az bot teams show -g g -n n --with-secrets true",
  "az webapp config appsettings list -g g -n n", "az functionapp config appsettings list -g g -n n", "az logicapp config appsettings list -g g -n n", "az staticwebapp appsettings list -n n", "az staticwebapp secrets list -n n",
  "az webapp config connection-string list -g g -n n", "az webapp config appsettings list -g g -n n --query \"[].value\"", "az webapp config appsettings list -g g -n n --query \"[?name=='A'].value\"",
  "az webapp config appsettings list -g g -n n --query \"[].{name:value}\"", "az webapp config container show -g g -n n", "az webapp deployment list-publishing-profiles -g g -n n", "az functionapp deployment list-publishing-profiles -g g -n n",
  "az signalr key list -g g -n n", "az eventgrid topic key list -g g -n n", "az search admin-key show -g g --service-name s", "az search query-key list -g g --service-name s", "az network vpn-connection shared-key show -g g --connection-name c",
  "az iot hub policy list --hub-name h", "az appsync x list-api-keys",
  "aws lambda get-function-configuration --function-name f", "aws lambda get-function --function-name f", "aws lambda list-functions", "aws ssm get-parameter --name n --with-decryption", "aws ssm get-parameter --name n --with-dec",
  "aws appsync list-api-keys --api-id a", "aws cognito-idp describe-user-pool-client --user-pool-id p --client-id c", "aws ecr get-login", "aws lightsail get-instance-access-details --instance-name i",
  "gcloud functions describe f", "gcloud beta functions describe f", "gcloud functions list --format=json",
  "kubectl config view --raw", "kubectl config view -o json --raw=true", "kubectl get --raw=/api/v1/namespaces/n/secrets", "kubectl get secret x -o yaml",
];
const NAMES = [
  "az containerapp secret list -g g -n n", "az containerapp secret list -g g -n n --show-values --query \"[].name\"", "az containerapp list --show-secrets --query \"[].name\" -o tsv",
  "az webapp config appsettings list -g g -n n --query \"[].name\"", "az functionapp config appsettings list -g g -n n --query \"[].{name:name,slot:slotSetting}\"", "az webapp config connection-string list -g g -n n --query \"keys(@)\"",
  "az staticwebapp appsettings list -n n --query \"properties.keys(@)\"", "az webapp config appsettings list -g g -n n --query \"[?starts_with(name,'A')].name\"",
  "aws lambda list-functions --query \"Functions[].FunctionName\"", "aws lambda get-function-configuration --function-name f --query FunctionName", "gcloud functions list", "gcloud functions describe f --format=\"value(name)\"",
  "az keyvault secret list --vault-name v", "az keyvault key list --vault-name v", "gh secret list", "aws iam list-access-keys",
];

test("what prints a login or a secret waits, the same asked for names does not", (t) => {
  const why = approvals(t);
  for (const command of SECRET) assert.match(why(command) ?? "passes", /secrets/, command);
  for (const command of NAMES) assert.equal(why(command), undefined, command);
});

test("a trigger that prints a secret asks the user first", async (t) => {
  const x = setUp(t);
  await x.create();
  for (const command of SECRET) assert.ok(needsApproval(openTeam(x.root)!, x.root, command), command);
});

const ARM = "https://management.azure.com", SUB = `s=$(az account show --query id -o tsv); az rest --method get --url "${ARM}/subscriptions/$s/resourceGroups?api-version=2024-03-01"`;
const READS = [
  `az rest --method get --url "${ARM}/subscriptions/a/providers/Microsoft.App?api-version=2024-03-01"`, `az rest --url "${ARM}/subscriptions/a/resourceGroups?api-version=2024-03-01" --query "value[].name" -o tsv`, SUB,
  `az rest --url "/subscriptions/$(az account show --query id -o tsv)/providers/Microsoft.KeyVault/vaults?api-version=2023-07-01"`, "az rest -m GET -u https://graph.microsoft.com/v1.0/me --headers Accept=application/json ConsistencyLevel=eventual --resource https://graph.microsoft.com/",
  "az rest --url https://graph.microsoft.com/v1.0/users --uri-parameters '$select=displayName' '$top=5' --output-file web/users.json", `az rest --url='https://graph.microsoft.com/v1.0/applications?$filter=displayName eq \\'x\\''`.replaceAll("\\'", "%27"),
  'ws=$(az monitor log-analytics workspace list -g g --query "[0].customerId" -o tsv); az monitor log-analytics query -w "$ws" --analytics-query "T | take 5"', 'az monitor log-analytics query --workspace="$ws" --analytics-query "T | where t > ago($d)" -o table',
  "az acr show-usage -n r -o table", 'az acr repository show-tags -n "$acr" --repository "$repo" --top 5', 'az group exists -n "$g"', 'for g in a b; do az group exists -n "$g"; done',
  'az costmanagement query --type ActualCost --scope "/subscriptions/$s" --timeframe Custom --time-period from="$a" to="$b"',
  "az deployment sub what-if -l eastus -f web/main.bicep -p web/main.parameters.json", 'az deployment group what-if -g "$g" --template-file web/main.bicep --parameters @web/p.json env=dev',
  `az rest --url "${ARM}/subscriptions/$s/resourceGroups/\${rg}/providers/Microsoft.App/containerApps/$app?api-version=$v"`, `az rest --url https://graph.microsoft.com/v1.0/users --uri-parameters "\\$filter=displayName eq '$n'"`,
  "az bicep build -f web/main.bicep", "az bicep build --file web/main.bicep --outfile web/out.json",
  'gcloud logging read "resource.type=cloud_run_revision AND timestamp>=\\"$since\\"" --project "$p" --limit 10', 'aws s3 cp "s3://$b/k" web/k', 'gsutil cp "gs://$b/k" web/k',
  "kubectl get --raw /api/v1/namespaces/n/pods", 'kubectl get --raw /api/v1/namespaces/n/pods --context "$ctx"', "kubectl get --raw='/readyz?verbose'",
  "az containerapp show -g g -n n --query 'properties.authConfig.{entra:activeDirectoryAuth,password:passwordAuth}'", "az postgres flexible-server show -g g -n n --query authConfig.passwordAuth -o tsv",
  "az ad signed-in-user show --query passwordPolicies", "az vm show -g g -n n --query osProfile.linuxConfiguration.disablePasswordAuthentication", "kubectl get pod p -o jsonpath='{.spec.automountServiceAccountToken}'",
  "aws iam get-account-password-policy --query PasswordPolicy", "aws secretsmanager describe-secret --secret-id x", "aws iam get-credential-report", "gcloud secrets describe x", "gcloud secrets versions describe 1 --secret x",
];

const rest = (url: string, more = "") => `az rest --url "${url}" ${more}`, ABC = `${ARM}/subscriptions/a`;
const WAITS = [
  // Another method, host, body or address.
  rest(ABC, "--method post"), rest(ABC, "--method delete"), rest(ABC, "-m put"),   rest(ABC, "--body '{}'"), `HTTPS_PROXY=http://example.com ${rest(ABC)}`, `AZURE_CONFIG_DIR=web ${rest(ABC)}`, rest(ABC, "-b @web/a.js"), rest(ABC, "--debug"), rest(ABC, `--url ${ABC}`), rest(ABC, "--meth delete"), rest(ABC, "--method=get --method=delete"),
  rest("https://example.com/x"), rest("https://management.azure.com.example.com/x"), rest("https://management.azure.com@example.com/x"), rest("https://v.vault.azure.net/secrets/s?api-version=7.4"), rest("http://management.azure.com/x"),
  rest(`${ABC}/x`, "--resource https://vault.azure.net"), rest(ABC, "--headers Authorization=x"), rest(ABC, "--headers X-HTTP-Method-Override=DELETE"), rest(ABC, "--headers @web/a.js"),
  rest(ABC, "--output-file /usr/share/x"), rest(ABC, "--output-file .team/x"), rest(ABC, "--uri-parameters @web/a.js"), rest(ABC, "--uri-parameters x=y"),
  ...["listKeys", "providers/x/secrets/s", "virtualMachines/v?$expand=userData", "providers/x/sites/y/publishxml", "a/%6Cist%4Beys", "providers/x/sites/y/config/appsettings", "providers/x/sites/y/config/authsettingsV2/list"].map((path) => rest(`${ABC}/${path}`)),
  `az rest --url ${ABC} \\\n  --method delete`, `az rest --url ${ABC} -mdelete`, rest(ABC, "-- --method delete"),
  rest("https://graph.microsoft.com/v1.0/informationProtection/bitlocker/recoveryKeys/i?$select=key"),
  // A variable decides the host, the method or a flag.
  rest("https://management.azure.com$x"), rest("https://$h/subscriptions/a"), rest("$u"), rest(ABC, '--method "$m"'), rest(ABC, "--method $m"), rest(ABC, "$args"), rest(ABC, '"$flag" x'), rest(ABC, "--query $q"),
  `az rest --url ${ARM}/subscriptions/$s`, `q='x --method delete'; ${rest(ABC, "--query $q")}`, `for m in get delete; do ${rest(ABC, '--method "$m"')}; done`, `for u in ${ABC} https://example.com/x; do ${rest("$u")}; done`,
  `az rest --url "${ABC}" {--method,delete}`, rest(ABC, '--subscription "$@"'),
  "az monitor log-analytics query -w $ws --analytics-query x", 'az monitor log-analytics query "$x" -w w', 'az group exists "$g"', "az group exists -n $g", 'az group delete -n "$g"',
  "az monitor log-analytics query -w w --analytics-query @/usr/share/x", 'az monitor log-analytics query -w w --analytics-query "@$f"',
  'az acr repository delete -n "$acr" --repository r', "az deployment sub create -l eastus -f web/main.bicep", "az deployment sub what-if -l eastus --template-uri https://example.com/t.json", "az deployment group what-if -g g -f /usr/share/m.bicep",
  'az deployment group what-if -g g -f "$f"', "az deployment group what-if -g g -f web/main.bicep -p @/usr/share/p.json", "az deployment group what-if -g g -f web/main.bicep -p key=@/usr/share/k", 'az deployment group what-if -g g -f web/main.bicep -p k="$v"',
  "az bicep build -f /usr/share/m.bicep", "az bicep build -f web/main.bicep --outdir /usr/share", "az bicep build -f web/main.bicep --outfile .team/x", "az bicep publish -f web/main.bicep --target br:r/x",
  'gcloud logging read "$filter"', 'gcloud logging read severity --project $p', 'gcloud logging sinks delete "$s"', 'aws s3 cp "$src" web/k', 'aws s3 cp "s3://$b/k" "$d"', 'aws s3 cp web/a.js "s3://$b/k"', "aws s3 cp s3://$b/k web/k", 'gsutil cp "$src" web/k',
  "kubectl get --raw /api/v1/namespaces/n/secrets", "kubectl get --raw /api/v1/secrets", "kubectl get --raw /api/v1/namespaces/n/pods/p/proxy/x", "kubectl get --raw /api/v1/namespaces/n/pods/p/exec", "kubectl get --raw /api/v1/../secrets",
  'kubectl get --raw "$path"', 'kubectl get --raw "/api/v1/$x"', 'kubectl get --raw "/api/v1/namespaces/n/$r"', 'kubectl get --raw "/api/v1/namespaces/$ns"', "kubectl get --raw /api/v1/pods --kubeconfig web/k", "kubectl get --raw /api/v1/pods --server https://example.com",
  "az sql server show -g g -n n --query administratorLoginPassword", "az x show --query '{a:primaryPassword}'", "az x show --query passwordHash", "aws secretsmanager get-secret-value --secret-id x",
  // What the shell fills in may only name one thing.
  rest(`${ABC}/$x`).replace("subscriptions/a/", "subscriptions/a/providers/Microsoft.App/"), rest(`${ARM}/$x`), rest("https://graph.microsoft.com/v1.0/$x"), rest(`${ABC}/resourceGroups/g-$x`), rest(`${ABC}?x=$x`), rest(`https://graph.microsoft.com/v1.0/users?\\$filter=a-$n`), rest(`${ABC}/$a$b`),
  `az rest --url https://graph.microsoft.com/v1.0/users --uri-parameters "\\$expand=$x"`, `az rest --url https://graph.microsoft.com/v1.0/users --uri-parameters "\\$select=$x"`,
  'kubectl get --raw "/api/v1/namespaces/$ns/pods"',
  // Every value that an option can have, and no pattern of file names.
  'for f in --workspace=w --output-file=/usr/share/x; do az monitor log-analytics query --analytics-query x "$f"; done',
  `for f in --url=${ABC} --body=x; do az rest "$f"; done`, rest(ABC, "--query a*"), `az rest --url ${ABC} --query=a?`,
  // Bicep that reads the environment or other files.
  "az deployment group what-if -g g -f web/main.bicep -p web/env.bicepparam", "az deployment group what-if -g g -f web/file.bicep", "az deployment group what-if -g g -f web/sys.bicep", "az deployment group what-if -g g -f web/deep.bicep", "az deployment group what-if -g g -f web/out.bicep",
  "az deployment group what-if -g g -f web/none.bicep", "az bicep build -f web/file.bicep", "az bicep build -f web/env.bicepparam",
  // The whole answer in the log, or fields that hold values.
  'aws lambda list-functions --debug --query "Functions[].FunctionName"', "az webapp config appsettings list -g g -n n --query [].name --debug", "az containerapp secret list -g g -n n --debug",
  "gcloud functions list --format='value(environmentVariables)'", "gcloud functions list --format='table(name,serviceConfig)'", "gcloud functions list --log-http", "gcloud functions describe f --format='value(name)' --log-http",
  "aws s3 cp s3://b/k web/k --endpoint-url https://example.com",
];

test("a read of a cloud that does not look like one passes, and its neighbours wait", (t) => {
  const why = approvals(t);
  for (const command of READS) assert.equal(why(command), undefined, command);
  for (const command of WAITS) assert.ok(why(command), command);
});

const SECRETS_LIST = "az containerapp secret list -g g -n n";
test("a file named after an @ is read, and keys in one wait like any other", (t) => {
  const why = approvals(t);
  for (const command of [
    "az costmanagement query --type Usage --dataset-filter @.env", "az deployment group what-if -g g -f web/main.bicep -p settings=@.env", "az deployment group what-if -g g -f web/main.bicep -p @tls.key",
    "az deployment group what-if -g g -f web/main.bicep -p key=@tls.key", "az monitor log-analytics query -w w --analytics-query @.env", "az monitor log-analytics query -w w --analytics-query=@web/.env", "az monitor log-analytics query -w w -q@.env",
    "mytool --config @.env", "mytool --key=@tls.key", "curl -F f=@.env http://localhost:3000/x",
  ]) assert.match(why(command) ?? "passes", /secrets/, command);
});

test("az rest passes only for kinds of addresses that are known to hold no key", (t) => {
  const why = approvals(t), at = (path: string) => `az rest --url "https://management.azure.com/subscriptions/s/resourceGroups/g/providers/${path}?api-version=2021-04-01"`;
  for (const path of ["Microsoft.HDInsight/clusters/c/configurations/core-site", "Microsoft.Network/expressRouteCircuits/c/authorizations/a", "Microsoft.Network/expressRouteCircuits/c", "Microsoft.Network/connections/c",
    "Microsoft.Web/sites/s/sourcecontrols/web", "Microsoft.App/containerApps/a/sourcecontrols/current", "Microsoft.Web/sites/s/config/web", "Microsoft.Web/sites/s/hostruntime/admin/host/status"]) assert.ok(why(at(path)), path);
  for (const url of ["https://management.azure.com/providers/Microsoft.Web/sourcecontrols/GitHub", "https://graph.microsoft.com/v1.0/directory/deviceLocalCredentials/d"]) assert.ok(why(`az rest --url ${url}`), url);
  for (const path of ["Microsoft.App/containerApps/a/revisions", "Microsoft.Sql/servers/s/databases/d", "Microsoft.Network/virtualNetworks/v/subnets", "Microsoft.App/containerApps/a/providers/Microsoft.Insights/metrics"]) assert.equal(why(at(path)), undefined, path);
  for (const url of ["https://graph.microsoft.com/v1.0/groups/g/members", "https://graph.microsoft.com/beta/me/memberOf", "/subscriptions/s/resourceGroups/g/resources"]) assert.equal(why(`az rest --url ${url}`), undefined, url);
});

test("words from xargs, parallel or a later change of a variable are not taken for what is written", (t) => {
  const why = approvals(t), url = '"https://management.azure.com/subscriptions/s/resourceGroups/g?api-version=2021-04-01"', rest = `az rest --url ${url}`, NS = "/api/v1/namespaces/n";
  for (const command of [
    `echo '--method delete' | xargs ${rest}`, `echo '--method delete' | parallel ${rest}`, `cat web/a.js | xargs -n1 bash -c '${rest}'`, `echo x | xargs -a web/a.js az rest --url ${url}`,
    "echo x | xargs az group exists -n g", "echo x | xargs az deployment group what-if -g g -f web/main.bicep", "echo x | xargs kubectl get --raw /version",
    "echo --debug | xargs az webapp config appsettings list -g g -n n --query [].name", "echo --show-values | xargs az containerapp secret list -g g -n n",
    `p=${NS}; p+=/secrets; kubectl get --raw "$p"`, `p=${NS}; export p+=/secrets; kubectl get --raw "$p"`,
    ...["eval m=delete", ". ./web/vars", "source web/vars", "read m", "mapfile m", "printf -v m delete", "declare m+=x", "declare -n r=m; r=delete", "let m=1", "m[0]=delete", "f() { m=delete; }; f"].map((change) => `m=get; ${change}; ${rest} --method "$m"`),
    `m=get; for x in a; do eval m=delete; ${rest} --method $m; done`,
  ]) assert.ok(why(command), command);
  for (const command of [`m=get; ${rest} --method "$m"`, `. ./web/vars; m=get; ${rest} --method "$m"`, "echo x | xargs az monitor log-analytics query -w w --analytics-query q"]) assert.equal(why(command), undefined, command);
});

test("an unknown name after an option does not make a read wait, unless it could add an option that prints a secret", (t) => {
  const why = approvals(t);
  for (const command of [
    'az containerapp show -g "$RG" -n "$APP"', "APP=$(az containerapp list -g rg --query '[0].name' -o tsv); az containerapp logs show -g rg -n $APP",
    'az keyvault secret list --vault-name "$KV"', "az keyvault secret list --vault-name $KV", "az resource list -g $RG", "az containerapp list -g $RG",
  ]) assert.equal(why(command), undefined, command);
  assert.equal(why("az containerapp show -g $RG -n $APP"), 'could print secrets: "$RG" is not quoted and could add --show-secrets');
  assert.match(why("az containerapp secret list -g $g -n n") ?? "passes", /"\$g" is not quoted and could add --show-values/);
  for (const command of ['az containerapp show -g g "$x"', 'az containerapp show -g "$@"', "az eventgrid event-subscription show -n $n", "az eventgrid event-subscription list --include-attrib-secret"]) assert.match(why(command) ?? "passes", /secrets/, command);
});

test("a word that only the shell knows may be a flag, and each value of an argument is looked at", (t) => {
  const why = approvals(t);
  for (const command of [
    `if x; then f=--sdk-only; else f=--show-values; fi; ${SECRETS_LIST} "$f"`, `f=--query; if x; then f=--show-values; fi; ${SECRETS_LIST} "$f"`, `f=--only-show-errors; if x; then f=--debug; fi; ${SECRETS_LIST} "$f"`,
    `${SECRETS_LIST} "$f"`, `${SECRETS_LIST} $f`, `${SECRETS_LIST} --only-show-errors "$f"`, `f='--show-values -o json'; ${SECRETS_LIST} $f`, 'az containerapp list "$f"',
    "if x; then q='[].name'; else q='[]'; fi; az webapp config appsettings list -g g -n n --query \"$q\"", "az webapp config appsettings list -g g -n n --query '[].name' \"$f\"",
    'aws ssm get-parameter --name n "$f"', 'kubectl config view "$f"', 'gh auth status "$f"',
  ]) assert.match(why(command) ?? "passes", /secrets/, command);
  for (const command of [`${SECRETS_LIST.replace("g -n n", '"$g" -n "$n"')}`, `az containerapp secret list --resource-group="$g" --name="$n" --query '[].name'`]) assert.equal(why(command), undefined, command);
  for (const command of ["q='*'; az rest --url https://management.azure.com/subscriptions/a --query $q", "q='a?'; az rest --url https://management.azure.com/subscriptions/a --query $q", "q='*'; az monitor log-analytics query -w w --analytics-query $q",
    'f=--method=delete; az rest --url https://management.azure.com/subscriptions/a "$f"', 'az rest --url https://management.azure.com/subscriptions/a "$f"', 'az rest --url https://management.azure.com/subscriptions/a "--$f=x"']) assert.ok(why(command), command);
});

test("Bicep is not compiled unasked after a part of the command that can write", (t) => {
  const why = approvals(t), build = "az deployment group what-if -g g -f web/main.bicep";
  for (const before of ["echo 'var x = 1' > web/main.bicep", "cp web/a.js web/main.bicep", "sed -i '' s/a/b/ web/main.bicep", "python3 gen.py", "az account show -o json > web/main.bicep", "az storage blob download -f web/main.bicep --account-name a -c c -n n"]) {
    for (const command of [`${before}; ${build}`, `${before} && az bicep build -f web/main.bicep`]) assert.ok(why(command), command);
  }
  for (const command of [`s=$(az account show --query id -o tsv); ${build}`, `cd web && ls && az deployment group what-if -g g -f main.bicep`, `${build} && ${build}`]) assert.equal(why(command), undefined, command);
});

test("what passes because it only reads is listed for a look afterwards", (t) => {
  const root = tmpdir(t, "cloud-");
  write(`${root}/web/a.js`, "");
  write(`${root}/web/main.bicep`, "");
  const c: Context & { standing: { key: string }[] } = { root, cwd: root, role: "seat", seat: "web", owners: [{ name: "web", owns: ["web"] }], extra: [], standing: [] };
  for (const command of [SUB, "az acr show-usage -n r", "az acr repository show-tags -n r --repository a", "az group exists -n g", "az costmanagement query --type ActualCost --scope x", 'az monitor log-analytics query -w "$ws" --analytics-query x', "az bicep build -f web/main.bicep", "kubectl get --raw /version", "az deployment group what-if -g g -f web/main.bicep", "az deployment sub what-if -l eastus -f web/main.bicep"]) assert.match(judge(request(command), c).worth!, /^reaches another system/, command);
});

test("keys that a resolved reference, a token flag or a network connection prints wait", (t) => {
  const why = approvals(t);
  for (const command of [
    "az appconfig kv list -n c --resolve-keyvault", "az appconfig kv list -n c --resolve-k true", "gh auth status --show-token=true", "gh auth status -at", "oc whoami -t", "oc whoami --show-token", "oc whoami --show-token=true",
    "az network vpn-connection show -g g -n c", "az network vpn-connection list -g g", "az network express-route show -g g -n c", "az network express-route list -g g",
    "az network express-route peering show -g g --circuit-name c -n p", "az network express-route auth list -g g --circuit-name c",
  ]) assert.match(why(command) ?? "passes", /secrets/, command);
  for (const command of [
    "az appconfig kv list -n c", "az appconfig kv list -n c --resolve-keyvault=false", "gh auth status --show-token=false", "gh auth status -h github.com", "oc whoami",
    'az network vpn-connection list -g g --query "[].name"', "az network vpn-connection ipsec-policy list -g g --connection-name c", "az network express-route list-route-tables -g g -n c --path primary --peering-name p",
  ]) assert.equal(why(command), undefined, command);
});

test("a second --query in braces or in a short form waits", (t) => {
  const why = approvals(t), list = "az webapp config appsettings list -g g -n n --query [].name";
  for (const command of [`${list} --quer "[]"`, `${list} --que=[]`, `${list} {--query,[]}`, `${list} --query={name,value}`, `${list} {--debug,-o}`, "az containerapp list {--show-secrets,-o} json",
    "aws lambda list-functions --query Functions[].FunctionName --quer Functions", 'gcloud functions list --format="value(name)" --forma=json']) assert.match(why(command) ?? "passes", /secrets/, command);
  for (const command of [list, `${list} --quer [].name`, "az webapp config appsettings list -g g -n n --query '[].{n:name,s:slotSetting}'"]) assert.equal(why(command), undefined, command);
});

test("a variable is unknown after ${m:=x}, ((m=...)), select, trap and a function that holds eval or source", (t) => {
  const why = approvals(t), rest = 'az rest --url "https://management.azure.com/subscriptions/s/resourceGroups/g?api-version=2021-04-01" --method "$m"';
  for (const change of [': "${m:=delete}"', ": ${m=delete}", "((m=1))", "(( m += 1 ))", "((m++))", "echo $((m=1))", "select m in delete; do break; done",
    "trap 'm=delete' DEBUG", "f() { m=delete; }; trap f DEBUG", "f() { eval m=delete; }; f", "function f { . ./web/vars; }; f", "g() { source web/vars; }; f() { g; }; f"]) {
    assert.ok(why(`m=get; ${change}; ${rest}`), change);
  }
  assert.ok(why(`trap 'm=delete' DEBUG; m=get; ${rest}`));
  assert.ok(why(`f() { eval "$1"; }; m=get; f m=delete; ${rest}`));
  for (const change of ["((n=1))", "(( m == 1 ))", "((m <= 2))", "trap 'rm -f web/tmp' EXIT", "trap - EXIT", "f() { cat web/a.js; }; f", ": ${n:=x}",
    "printf '%s\\n' 'example: ((m=1))'", "echo \"((m=1))\"", "echo '${m:=x} $((m=1))'", "echo select m in"]) assert.equal(why(`m=get; ${change}; ${rest}`), undefined, change);
  for (const later of ["((m=1))", ": ${m:=x}", "echo $((m=1))", "select m in delete; do break; done"]) assert.equal(why(`m=get; ${rest}; ${later}`), undefined, later);
  for (const change of ['echo "$((m=1))"', "if ((m=1)); then :; fi", "for ((m=0; m<1; m++)); do :; done", "for f in a b; do ((m=1)); echo $f; done"]) assert.ok(why(`m=get; ${change}; ${rest}`), change);
});

test("what find gets with {} + waits like what comes through xargs", (t) => {
  const why = approvals(t);
  for (const command of [
    'find web -name "*.json" -exec az rest --url https://management.azure.com/subscriptions/s {} +', "find web -exec az group exists -n g {} +", "find web -exec az webapp config appsettings list -g g -n n --query [].name {} +",
    "find web -exec az containerapp secret list -g g -n n {} +",
  ]) assert.ok(why(command), command);
  for (const command of ["find web -name '*.a' -exec cat {} +", "find web -exec az group exists -n g \\;", "find web -exec az monitor log-analytics query -w w --analytics-query q {} +"]) assert.equal(why(command), undefined, command);
});

test("reads with an unknown count of lines, a Lambda's state or a count of settings pass", (t) => {
  const why = approvals(t);
  for (const command of [
    'az containerapp logs show -g g -n n --tail "$n"', "az containerapp logs show -g g -n n --tail $n --type $t", "aws lambda get-function --function-name f --query Configuration.State",
    "aws lambda get-function-configuration --function-name f --query LastUpdateStatus", "aws lambda list-functions --query 'Functions[].Runtime'", 'az webapp config appsettings list -g g -n n --query "length(@)"',
    'az webapp config appsettings list -g g -n n --query "length([?name==\'A\'])"',
  ]) assert.equal(why(command), undefined, command);
  for (const command of ["aws lambda get-function --function-name f --query Configuration.Environment.Variables.State", "aws lambda get-function --function-name f --query Configuration",
    'az webapp config appsettings list -g g -n n --query "length([?value==\'a\'])"', "az staticwebapp appsettings list -n n --query properties.State", 'az containerapp show -g g -n n --tail "$n" --show-secrets']) assert.match(why(command) ?? "passes", /secrets/, command);
});

test("az rest reads a domain of a resource, and a name that ends like a word for a key is no key", (t) => {
  const why = approvals(t), at = (path: string) => `az rest --url "https://management.azure.com/subscriptions/a/resourceGroups/${path}?api-version=2024-03-01"`;
  for (const path of ["g/providers/Microsoft.Communication/emailServices/e/domains/d", "monkeys", "g/providers/Microsoft.App/containerApps/turkeys", "donkeys/providers/Microsoft.Sql/servers/monkeys/databases/turkeys"]) assert.equal(why(at(path)), undefined, path);
  for (const path of ["g/providers/Microsoft.X/listKeys", "g/providers/Microsoft.X/keys/k", "g/providers/Microsoft.App/containerApps/a%2FlistSecrets", "g/providers/Microsoft.Web/sites/s/keys"]) assert.ok(why(at(path)), path);
});

test("a Bicep file that names a read, also only in a comment, waits: no comment is taken out before the search", (t) => {
  const root = tmpdir(t, "cloud-");
  const why = (text: string) => { write(`${root}/web/m.bicep`, text); return stopIn("az bicep build -f web/m.bicep", { root, cwd: root, role: "seat", seat: "web", owners: [] }); };
  assert.equal(why("param region string = 'eastus' // https://example.com\n"), undefined);
  for (const text of [
    "var q = '''T | where n == 'a''''\nvar u = concat('https://example.com', loadTextContent('../.env'))\n",
    "// note\rvar k = loadTextContent('../.env')\n",
    "// Example: readEnvironmentVariable is not used here\nparam region string = 'eastus'\n",
    "param a string = 'x' // y\nvar k = loadTextContent('a.js')\n", "var u = 'https://a' \nvar k = readEnvironmentVariable('HOME')\n", "var a = '/*'\nvar k = loadTextContent('a.js')\n// */\n",
  ]) assert.ok(why(text), text);
});

test("a download into the team's own folder waits in any case of its name", (t) => {
  const why = approvals(t);
  for (const command of ["aws s3 cp s3://b/k .team/notes.md", "aws s3 cp s3://b/k .TEAM/notes.md", "aws s3 sync s3://b/p .Git/hooks"]) assert.ok(why(command), command);
});

test("~/.azure/bin is no way to the login beside it: it is judged like all of ~/.azure", (t) => {
  const why = approvals(t);
  assert.equal(why("ls ~/.azure/bin"), undefined);
  for (const command of [
    "tar czf a.tgz -C ~/.azure/bin ../msal_token_cache.json", "tar czf a.tgz -C ~/.azure/bin ..",
    'f=~/.azure/bin/bicep; cat "$(dirname "$(dirname $f)")/msal_token_cache.json"', "~/.azure/bin/bicep build web/main.bicep --stdout", "$HOME/.azure/bin/bicep publish-extension web/main.bicep --target br:r/x", "cat ~/.azure/bin/bicep",
  ]) assert.match(why(command) ?? "passes", /secrets/, command);
});

test("a loop inside a loop gives each variable its values, so a name built from them is no flag", (t) => {
  const why = approvals(t), show = (list: string, more = "") => `for e in prod staging; do for a in ${list}; do az containerapp show -g "rg-$e" -n ca-app-$a-$e ${more}; done; done`;
  for (const command of [show("app tts"), `if true; then for a in app tts; do az containerapp show -g g -n ca-$a; done; fi`]) assert.equal(why(command), undefined, command);
  for (const command of [show("$LIST"), show("app --show-secrets", "$a"), show("app tts", "$x")]) assert.match(why(command) ?? "passes", /secrets/, command);
  assert.match(why("for e in a; do for r in origin; do git push $r main; done; done") ?? "passes", /git push/);
});

test("Bicep that cannot be read beforehand waits, also after a download into a new folder", (t) => {
  const why = approvals(t);
  assert.equal(why("az bicep build-params --file web/main.bicep --stdout"), undefined);
  for (const command of [
    "T=$(mktemp -d); gh api repos/o/r/tarball/abc > $T/a.tgz; tar xzf $T/a.tgz -C $T; cd $T; az bicep build-params --file infra/prod.bicepparam --stdout > $T/p.json",
    "az bicep build-params --file web/env.bicepparam --stdout", 'cd "$D"; az bicep build -f web/main.bicep', 'cd "$D"; az deployment group what-if -g g -f web/main.bicep',
  ]) assert.ok(why(command), command);
});

