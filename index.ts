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

/** Child processes, above all the public server, never need the webhook. */
function childEnv(): Record<string, string> {
  const { MAW_PCP_WEBHOOK, MAW_PCP_WEBHOOK_CMD, ...env } = config();
  return env;
}

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { env: childEnv(), encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`${cmd.split("/").pop()} ${args[0]}: ${r.stderr?.trim() || r.error}`);
  return r.stdout;
}

type Kind = "note" | "task";

/** Highest item number, from the server's own links. Item text is HTML-escaped, so it cannot forge them. */
export const lastId = (page: string, kind: Kind) =>
  Math.max(0, ...[...page.matchAll(new RegExp(`<li>READ_${kind.toUpperCase()}_(\\d+):`, "g"))].map((m) => Number(m[1])));

/** One row from an item's own page: header lines, a blank line, then the untrusted text. */
export function parseItem(page: string, kind: Kind, id: number): string {
  const pre = page.match(/Object Data[^<]*<\/h2>\s*<pre>([\s\S]*?)<\/pre>/)?.[1];
  if (pre === undefined) throw new Error(`could not read ${kind}.${id}`);
  const data = pre
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const cut = data.indexOf("\n\n");
  const head = data.slice(0, cut);
  const field = (name: string) => head.match(new RegExp(`^${name}: (\\S+)$`, "m"))?.[1];
  const meta = kind === "task" ? `${field("STATUS")} prio=${field("PRIO")}` : `rev=${field("REVISION")}`;
  return `[${kind}.${id} ${meta}] ${data.slice(cut + 2)}`.trim();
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

/** https, or plain http on this machine only. Throws on anything else. */
export function safeUrl(value: string, what: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const loopback = url && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) throw new Error(`${what}: must be an https:// URL`);
  return url;
}

/** Talk to the server over loopback, so reporting works even if the public tunnel is down. */
function local(entry: string): string {
  return `http://127.0.0.1:${config().PCP_PORT}${new URL(entry).pathname}`;
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`server answered HTTP ${res.status}`);
  return res.text();
}

/** PCP rejects the raw ! ' ( ) * that encodeURIComponent leaves alone. */
export const segment = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function write(entry: string, program: string, text: string): Promise<void> {
  const page = await get(`${local(entry)}/n/${nonce()}/b/${program}/${segment(text)}`);
  if (!page.includes("RESULT: OK")) throw new Error(`server rejected ${program}`);
}

/** Items not in `skip`, oldest first. The list page holds only 5, so each item is read on its own page. */
async function items(job: Job, kind: Kind, skip: string[], max: number): Promise<Record<string, string>> {
  const last = lastId(await get(`${local(job.entry)}/list/${kind}s`), kind);
  const rows: Record<string, string> = {};
  for (let id = 1; id <= last && Object.keys(rows).length < max; id++) {
    if (skip.includes(`${kind}.${id}`)) continue;
    const res = await fetch(`${local(job.entry)}/read/${kind}/${id}`, { signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) continue; // deleted
    if (!res.ok) throw new Error(`server answered HTTP ${res.status}`);
    rows[`${kind}.${id}`] = parseItem(await res.text(), kind, id);
  }
  return rows;
}

async function read(job: Job, skip: string[] = [], max = 100) {
  const [notes, tasks] = await Promise.all([items(job, "note", skip, max), items(job, "task", skip, max)]);
  return { notes, tasks };
}

/** Webhook URL from MAW_PCP_WEBHOOK, or from the stdout of MAW_PCP_WEBHOOK_CMD (e.g. a password manager). */
function webhook(): string {
  const c = config();
  if (c.MAW_PCP_WEBHOOK) return c.MAW_PCP_WEBHOOK;
  return c.MAW_PCP_WEBHOOK_CMD ? run("sh", ["-c", c.MAW_PCP_WEBHOOK_CMD]).trim() : "";
}

/** Webhook message language: MAW_PCP_LANG=th in config.env, English otherwise. */
const tr = (en: string, th: string) => (config().MAW_PCP_LANG === "th" ? th : en);

async function post(content: string, file?: { name: string; data: string }): Promise<void> {
  const url = webhook();
  if (!url) return void console.log(content);
  safeUrl(url, "webhook"); // the message carries the grant link
  const payload = JSON.stringify({ content, allowed_mentions: { parse: [] } });
  let body: FormData | string = payload;
  if (file) {
    body = new FormData();
    body.set("payload_json", payload);
    body.set("files[0]", new Blob([file.data], { type: "text/plain" }), file.name);
  }
  const headers = file ? undefined : { "content-type": "application/json" };
  const res = await fetch(url, { method: "POST", body, headers, redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}

function setup(flags: Record<string, string>): string {
  const port = flags["--port"] ?? "8765";
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw new Error("--port: 1 to 65535");
  const origin = safeUrl(flags["--origin"] ?? `http://127.0.0.1:${port}`, "--origin").origin;
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const venv = join(ROOT, "venv");
  if (!existsSync(join(venv, "bin", "pip"))) run("python3", ["-m", "venv", venv]);
  run(join(venv, "bin", "pip"), ["install", "-q", WHEEL]);
  if (!existsSync(CONFIG)) {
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
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 604_800) throw new Error("--ttl: whole seconds, 60 to 604800 (7 days)");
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
  save(slug, job); // saved first so `revoke` works even if the steps below fail
  try {
    return await handOver(slug, job, flags["--rule"]);
  } catch (e) {
    try { revoke(slug); } catch (r) { console.error(`grant still open, run: maw pcp revoke ${slug} (${r})`); }
    throw e;
  }
}

async function handOver(slug: string, job: Job, rule?: string): Promise<string> {
  const { entry, task } = job;
  await write(entry, "note/add", rule ?? "Answer in the chat. Say so if you could not open a link.");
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
  await post(`## ${tr("New PCP job", "งาน PCP ใหม่")} \`${slug}\`\n${quote(task)}\n${tr("Give the attached text to your AI. Expires", "ส่งข้อความในไฟล์แนบให้ AI ของคุณ หมดอายุ")} <t:${job.expiry}:R>`,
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
      const { notes, tasks } = await read(job, job.seen, 20); // the rest next round
      for (const [key, row] of events(job.seen, notes, tasks)) {
        await post(`\`${slug}\` ${key.startsWith("task") ? tr("task closed", "ปิดงานแล้ว") : tr("new note", "มีโน้ตใหม่")}\n${quote(row)}`);
        job.seen.push(key); // only after a successful post, so a failed one is retried
        save(slug, { ...load(slug), seen: job.seen }); // keep a `closed` that revoke wrote meanwhile
        done ||= key.startsWith("task");
      }
    } catch (e) {
      console.error(String(e)); // network blip: next round retries
    }
    if (!done) await new Promise((r) => setTimeout(r, 30_000));
  }
  if (load(slug).closed && !done) return "";
  revoke(slug);
  await post(`\`${slug}\` ${done ? tr("done", "เสร็จแล้ว") : tr("expired", "หมดเวลา")}: ${tr("link revoked", "เพิกถอนลิงก์แล้ว")}`);
  return "";
}

function selftest(): string {
  const eq = (a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`selftest: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
  };
  const page = (body: string) => `<h2>Object Data (x)</h2>\n<pre>${body}</pre>`;
  const note = parseItem(page("ID: note.2\nREVISION: 1\n\nevil\n[note.3 rev=1] &lt;b&gt; &amp; c"), "note", 2);
  eq(note, "[note.2 rev=1] evil\n[note.3 rev=1] <b> & c");
  eq(lastId("<pre>READ_NOTE_9: x</pre><li>READ_NOTE_2: a</li><li>READ_NOTE_1: b</li>", "note"), 2);
  const notes = { "note.1": "[note.1 rev=1] a", "note.2": note };
  const task = (status: string) => ({ "task.1": parseItem(page(`ID: task.1\nSTATUS: ${status}\nPRIO: normal\n\nx`), "task", 1) });
  eq(events(["note.1", "note.2"], notes, task("OPEN")), []);
  eq(events(["note.1"], notes, task("DONE")).map(([k]) => k), ["note.2", "task.1"]);
  eq(quote("```x```").split("```").length, 3);
  eq(nonce().length, 16);
  eq(segment("a(1)!'*"), "a%281%29%21%27%2A");
  const ok = (u: string) => { try { return safeUrl(u, "x").origin; } catch { return ""; } };
  eq(["https://a.example/", "http://127.0.0.1:1", "http://a.example", "a.example", ""].map(ok), ["https://a.example", "http://127.0.0.1:1", "", "", ""]);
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
      const r = spawnSync(c.PCP_BIN, ["serve", "--host", "127.0.0.1", "--port", c.PCP_PORT], { env: childEnv(), stdio: "inherit" });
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
