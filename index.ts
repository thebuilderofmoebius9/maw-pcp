/**
 * maw pcp: hand a task to an outside AI through your own PCP server (https://pcp.cx/try).
 * The AI only needs to open links. One workspace and one expiring grant per job.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HELP = `maw pcp setup [--origin https://pcp.example.com] [--port 8765]
maw pcp serve                                   run the server on 127.0.0.1 (foreground)
maw pcp new --task T [--rule R] [--name slug] [--ttl seconds]
maw pcp status <slug>
maw pcp watch <slug>                            report new notes, revoke when done or expired
maw pcp revoke <slug>
maw pcp selftest`;

const ROOT = process.env.MAW_PCP_HOME ?? join(homedir(), ".maw", "pcp");
const CONFIG = join(ROOT, "config.env");
const JOBS = join(ROOT, "jobs");
const WHEEL =
  "https://pcp.cx/try/pcp_server-0.5.8-py3-none-any.whl#sha256=6ed110b8063a138f023f2b35c38d1a5edf682056265df6d4706d94ff3365173d";

type Job = { entry: string; grant: string; expiry: number; task: string; seen: string[]; closed?: boolean };

/** KEY=VALUE lines from config.env; real environment variables win. */
function config(): Record<string, string> {
  const file: Record<string, string> = {};
  if (existsSync(CONFIG)) {
    for (const line of readFileSync(CONFIG, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) file[m[1]] = m[2];
    }
  }
  const c = { ...file, ...(process.env as Record<string, string>) };
  c.PCP_BIN ||= join(ROOT, "venv", "bin", "pcp");
  c.PCP_DB_PATH ||= join(ROOT, "pcp.db");
  c.PCP_PORT ||= "8765";
  c.PCP_PUBLIC_ORIGIN ||= `http://127.0.0.1:${c.PCP_PORT}`;
  c.PCP_MOUNT_PREFIX ||= "/pcp/0.4";
  c.PCP_MOUNT_PREFIX_V05 ||= "/pcp/0.5";
  return c;
}

function run(cmd: string, args: string[], env = config()): string {
  const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`${cmd.split("/").pop()} ${args[0]}: ${r.stderr?.trim() || r.error}`);
  return r.stdout;
}

/** Item lines from the <pre> block of a list page, keyed "note.1" / "task.1". */
export function parseRows(page: string, kind: "note" | "task"): Record<string, string> {
  const block = [...page.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => m[1]).join("\n");
  const text = block
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const rows: Record<string, string> = {};
  for (const part of text.split(new RegExp(`^(?=\\[${kind}\\.\\d+ )`, "m"))) {
    const m = part.match(new RegExp(`^\\[(${kind}\\.\\d+) `));
    if (m) rows[m[1]] = part.trim();
  }
  return rows;
}

/** New notes, and tasks that are no longer OPEN. */
export function events(seen: string[], notes: Record<string, string>, tasks: Record<string, string>) {
  const done = Object.entries(tasks).filter(([, v]) => !/^\[task\.\d+ OPEN /.test(v));
  return [...Object.entries(notes), ...done].filter(([k]) => !seen.includes(k));
}

/** Outside AI output is untrusted: keep it in a code block so nothing links or pings. */
export const quote = (s: string) => "```\n" + s.replaceAll("```", "ˋˋˋ").slice(0, 1700) + "\n```";

const nonce = () => randomBytes(12).toString("base64url"); // PCP wants exactly 16 characters
const jobFile = (slug: string) => join(JOBS, `${slug}.json`);
const load = (slug: string): Job => JSON.parse(readFileSync(jobFile(slug), "utf8"));
const save = (slug: string, job: Job) => writeFileSync(jobFile(slug), JSON.stringify(job), { mode: 0o600 });

/** Talk to the server over loopback, so reporting works even if the public tunnel is down. */
function local(entry: string): string {
  return `http://127.0.0.1:${config().PCP_PORT}${new URL(entry).pathname}`;
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`server answered HTTP ${res.status}`);
  return res.text();
}

async function write(entry: string, program: string, text: string): Promise<void> {
  const page = await get(`${local(entry)}/n/${nonce()}/b/${program}/${encodeURIComponent(text)}`);
  if (!page.includes("RESULT: OK")) throw new Error(`server rejected ${program}`);
}

async function read(job: Job) {
  const [notes, tasks] = await Promise.all([get(`${local(job.entry)}/list/notes`), get(`${local(job.entry)}/list/tasks`)]);
  return { notes: parseRows(notes, "note"), tasks: parseRows(tasks, "task") };
}

/** Webhook URL from MAW_PCP_WEBHOOK, or from the stdout of MAW_PCP_WEBHOOK_CMD (e.g. a password manager). */
function webhook(): string {
  const c = config();
  if (c.MAW_PCP_WEBHOOK) return c.MAW_PCP_WEBHOOK;
  return c.MAW_PCP_WEBHOOK_CMD ? run("sh", ["-c", c.MAW_PCP_WEBHOOK_CMD]).trim() : "";
}

async function post(content: string, file?: { name: string; data: string }): Promise<void> {
  const url = webhook();
  if (!url) return void console.log(content);
  const payload = JSON.stringify({ content, allowed_mentions: { parse: [] } });
  let body: FormData | string = payload;
  if (file) {
    body = new FormData();
    body.set("payload_json", payload);
    body.set("files[0]", new Blob([file.data], { type: "text/plain" }), file.name);
  }
  const headers = file ? undefined : { "content-type": "application/json" };
  const res = await fetch(url, { method: "POST", body, headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}

function setup(flags: Record<string, string>): string {
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const venv = join(ROOT, "venv");
  if (!existsSync(join(venv, "bin", "pip"))) run("python3", ["-m", "venv", venv]);
  run(join(venv, "bin", "pip"), ["install", "-q", WHEEL]);
  if (!existsSync(CONFIG)) {
    const port = flags["--port"] ?? "8765";
    const origin = (flags["--origin"] ?? `http://127.0.0.1:${port}`).replace(/\/$/, "");
    writeFileSync(CONFIG, `PCP_PORT=${port}\nPCP_PUBLIC_ORIGIN=${origin}\n`, { mode: 0o600 });
  }
  return `installed. config: ${CONFIG}\nnext: maw pcp serve`;
}

async function create(flags: Record<string, string>): Promise<string> {
  const task = flags["--task"];
  if (!task) throw new Error("--task is required");
  const slug = flags["--name"] ?? `job-${Date.now().toString(36)}`;
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(slug)) throw new Error("slug: a-z 0-9 - only");
  const ttl = Number(flags["--ttl"] ?? 3600);
  if (!Number.isInteger(ttl) || ttl < 60) throw new Error("--ttl: whole seconds, at least 60");
  mkdirSync(JOBS, { recursive: true, mode: 0o700 });
  if (existsSync(jobFile(slug))) throw new Error(`'${slug}' already exists, pick another --name`);
  const c = config();
  run(c.PCP_BIN, ["workspace", "create", "--slug", slug, "--name", slug]);
  const out = run(c.PCP_BIN, ["grant", "create", "--workspace", slug, "--profile", "rw", "--ttl", String(ttl),
    "--base-url", c.PCP_PUBLIC_ORIGIN + c.PCP_MOUNT_PREFIX]);
  const entry = out.match(/Entry URL:\s+(\S+)/)?.[1];
  const grant = out.match(/Grant ID:\s+(\d+)/)?.[1];
  if (!entry || !grant) throw new Error("could not read the grant from `pcp grant create`");
  const job: Job = { entry, grant, expiry: Math.floor(Date.now() / 1000) + ttl, task, seen: [] };
  save(slug, job); // saved first so `revoke` works even if the writes below fail
  await write(entry, "note/add", flags["--rule"] ?? "Answer in the chat. Say so if you could not open a link.");
  await write(entry, "task/add", task);
  const { notes, tasks } = await read(job);
  const taskKey = Object.keys(tasks)[0];
  if (!taskKey || !Object.keys(notes).length) throw new Error("note/task did not read back");
  job.seen = Object.keys(notes);
  save(slug, job);
  const handoff = join(JOBS, `${slug}-handoff.txt`);
  const text = [
    "Do these steps in order.",
    "1. Open these links to read the task and the rules:",
    `${entry}/list/tasks`,
    `${entry}/list/notes`,
    "2. Do the task and answer in the chat, following the rules.",
    "3. After answering, open this link once to close the task:",
    `${entry}/n/${nonce()}/b/task/done/${taskKey.split(".")[1]}`,
    "If any link does not open, say so. Never claim the task is closed unless you opened it.",
    "",
  ].join("\n");
  writeFileSync(handoff, text, { mode: 0o600 });
  await post(`## New PCP job \`${slug}\`\n${quote(task)}\nGive the attached text to your AI. Expires <t:${job.expiry}:R>`,
    { name: `${slug}-handoff.txt`, data: text });
  let watching = `run: maw pcp watch ${slug}`;
  if (webhook()) {
    const r = spawnSync("systemd-run", ["--user", `--unit=pcp-watch-${slug}`, "--collect",
      `--setenv=MAW_PCP_HOME=${ROOT}`, `--setenv=PATH=${process.env.PATH}`,
      process.execPath, import.meta.filename, "watch", slug], { encoding: "utf8" });
    if (r.status === 0) watching = `watching: systemd unit pcp-watch-${slug}`;
  }
  return `slug=${slug}\nhandoff=${handoff}\n${watching}`;
}

function revoke(slug: string): string {
  const job = load(slug);
  if (job.closed) return `${slug}: already revoked`;
  run(config().PCP_BIN, ["grant", "revoke", job.grant]);
  save(slug, { ...job, closed: true });
  return `${slug}: grant revoked`;
}

async function watch(slug: string): Promise<string> {
  const job = load(slug);
  let done = false;
  while (!done && !load(slug).closed && Date.now() / 1000 < job.expiry) {
    try {
      const { notes, tasks } = await read(job);
      for (const [key, row] of events(job.seen, notes, tasks)) {
        await post(`\`${slug}\` ${key.startsWith("task") ? "task closed" : "new note"}\n${quote(row)}`);
        job.seen.push(key); // only after a successful post, so a failed one is retried
        save(slug, job);
        done ||= key.startsWith("task");
      }
    } catch (e) {
      console.error(String(e)); // network blip: next round retries
    }
    if (!done) await new Promise((r) => setTimeout(r, 30_000));
  }
  if (load(slug).closed && !done) return "";
  revoke(slug);
  await post(`\`${slug}\` ${done ? "done" : "expired"}: link revoked`);
  return "";
}

function selftest(): string {
  const eq = (a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`selftest: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
  };
  const notes = parseRows("<pre>[note.1 rev=1] a\nsecond line\n[note.2 rev=1] &lt;b&gt; &amp; c</pre>", "note");
  eq(Object.keys(notes), ["note.1", "note.2"]);
  eq(notes["note.1"].endsWith("second line"), true);
  eq(notes["note.2"], "[note.2 rev=1] <b> & c");
  eq(parseRows("<pre>(empty)</pre>", "task"), {});
  const open = parseRows("<pre>[task.1 OPEN prio=normal] x</pre>", "task");
  const closed = parseRows("<pre>[task.1 DONE prio=normal] x</pre>", "task");
  eq(events(["note.1", "note.2"], notes, open), []);
  eq(events(["note.1"], notes, closed).map(([k]) => k), ["note.2", "task.1"]);
  eq(quote("```x```").split("```").length, 3);
  eq(nonce().length, 16);
  return "selftest ok";
}

export default async function handler(ctx: { args?: string[] }) {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  const args = ctx.args ?? [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) flags[args[i]] = args[++i] ?? "";
    else rest.push(args[i]);
  }
  const [cmd, slug] = rest;
  const needSlug = () => {
    if (!slug || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(slug)) throw new Error("need a job slug");
    return slug;
  };
  try {
    let output = HELP;
    if (cmd === "setup") output = setup(flags);
    else if (cmd === "serve") {
      const c = config();
      const r = spawnSync(c.PCP_BIN, ["serve", "--host", "127.0.0.1", "--port", c.PCP_PORT], { env: c, stdio: "inherit" });
      if (r.status !== 0) throw new Error("server stopped");
      output = "";
    } else if (cmd === "new") output = await create(flags);
    else if (cmd === "status") {
      const { notes, tasks } = await read(load(needSlug()));
      output = [...Object.values(tasks), ...Object.values(notes)].join("\n");
    } else if (cmd === "watch") output = await watch(needSlug());
    else if (cmd === "revoke") output = revoke(needSlug());
    else if (cmd === "selftest") output = selftest();
    return { ok: true, output };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), exitCode: 1 };
  }
}

if (import.meta.main) {
  const r = await handler({ args: process.argv.slice(2) });
  if (r.output) console.log(r.output);
  if (r.error) console.error(r.error);
  process.exit(r.ok ? 0 : 1);
}
