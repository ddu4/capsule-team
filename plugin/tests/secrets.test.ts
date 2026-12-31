// What the secret check finds, and what it must let through: a false alarm refuses a member's report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findLeaks } from "../server/core/kn.ts";

// Built from pieces, so that no scanner takes this file for one that holds secrets.
const random = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2w3X4y5Z6a7B8c9D0e1F2g3H4";
const found = (text: string) => findLeaks(text).map(([label]) => label);

test("keys, unquoted passwords and database addresses are found", () => {
  const cases: [string, string[]][] = [
    ["OpenAI or Anthropic key", [`sk-${random.slice(0, 48)}`, `sk-proj-Ab_1-${random.slice(0, 40)}`, `sk-svcacct-${random.slice(0, 40)}`, `key: sk-ant-api03-${random.slice(0, 30)}_${random.slice(30)}-AA`]],
    ["GitHub token", [`github_pat_${random.slice(0, 22)}_${random.slice(0, 59)}`]],
    ["GitLab token", [`glpat-${random.slice(0, 20)}`, `GITLAB_TOKEN=glpat-${random.slice(0, 24)}.01.abc`]],
    ["password assignment", ["password=" + "Tr0ub4dor&3xyz", "DB_PASSWORD=" + "s3cretPass123", "mysql --password=" + "Xk9#mQ2pLw7z -h db", "api_key=" + `${random.slice(0, 32)}`,
      "Server=db;Password=" + "p4ssW0rdLong;", "it logged passwd=" + "9fK2mQx7Lp."]],
    ["database address with a password", ["postgres://admin:" + "S3cretpw@db.example.com/app", "DATABASE_URL=postgresql+asyncpg://app:" + "hunter2hunter@10.0.0.5:5432/x",
      "mongodb+srv://u:" + "Qm7xkP2a@cluster0.mongodb.net", "redis://:" + "f00barbaz@cache:6379", "amqp://svc:" + "p%40ssw0rd@mq"]],
  ];
  for (const [label, texts] of cases) for (const text of texts) assert.ok(found(text).includes(label), `${label}: ${text}`);
});

test("sentences, placeholders and code pass", () => {
  const lines = [
    "The token expired, so the user signs in again and picks a new password.",
    "Never put a password or an API token in the repository; the sk- prefix marks an OpenAI key.",
    "The job reads password=... from the environment, and api_key= is left empty.",
    'password=os.environ["DB_PASSWORD"]', "password = os.environ[\"X\"]", "password: string", "password: Uint8Array", "secret_key: Sha256Hasher2",
    "password=$DB_PASSWORD", "password=${DB_PASSWORD2}", "password=$(cat file1)", "password=<your-password>", "password=********", "password=%PASSWORD1%",
    "password=args.password2", "password=getPassword2()", "connect(password=password2)", "password=newPassword2, user=user", "if password==storedPass1word:", "password=env2[name]",
    "password=config['password']", "secret_key=settings.SECRET_KEY", "const password = input2.value;",
    "const password=defaultV2Password;", "const password=sha256OfPassword;", "password=hashedInput2Value", "password=user_input_v2_final", "password=PLACEHOLDER_1234_VALUE",
    "password=YOUR_P4SS_H3RE", "api_key=example-k3y-h3re", "postgres://user:my_password@localhost", "postgres://app:db_password_here@db/app", "mysql://root:MySecretPw@host",
    "postgres://user:password@localhost", "postgres://postgres:postgres@localhost:5432/db", "postgresql://${USER}:${PASS}@host/db", "postgres://$USER:$DB_PASSWORD@host",
    "mysql://root:<password>@host", "mongodb+srv://user:{password}@cluster", "redis://localhost:6379", "postgres://app@db/app", "amqp://guest:guest@localhost",
    "postgres://USER:PASSWORD@HOST:PORT/DB", "postgres://user:your_password@host", 'f"postgres://{user}:{pw}@{host}"', "postgres://%s:%s@%s/db",
    "sk-ant-your-api-key-goes-here-please", "sk-proj-xxxxxxxxxxxxxxxxxxxxxxxx", "task-" + "a1".repeat(20), "github_pat_your_token_here", "glpat-xxxxxxxxxxxxxxxxxxxx",
  ];
  for (const text of lines) assert.deepEqual(found(text), [], text);
});
