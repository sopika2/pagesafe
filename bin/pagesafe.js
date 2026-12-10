#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { makeClient, readToken, UsageError } from "../lib/notion.js";
import { listBackups } from "../lib/files.js";
import { backup } from "../lib/backup.js";
import { restore } from "../lib/restore.js";

const HELP = `pagesafe: back up a Notion workspace to plain files, and put back what goes missing.

Usage:
  pagesafe backup  [--out DIR] [--keep N] [--quiet]
  pagesafe restore [BACKUP] [--out DIR] [--apply]

backup     Saves every page and database shared with your integration into
           DIR/<date_time>/ as Markdown, CSV and JSON, with uploaded files.
           Never writes to Notion.
restore    Compares a backup with your workspace and lists what's missing.
           Changes nothing unless you add --apply. BACKUP is a folder name
           like 2026-12-10_0300 or a path; the newest backup is the default.

Options:
  --out DIR   where backups live (default: ./notion-backup)
  --keep N    after a successful backup, delete all but the newest N
  --quiet     don't print the file tree
  --apply     restore for real
  -h, --help
  -v, --version

The integration token is read from NOTION_TOKEN, or from a .env file in the
current folder. Exit codes: 0 ok, 1 failed, 2 finished with errors.
https://github.com/sopika2/pagesafe`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", default: "notion-backup" },
      keep: { type: "string" },
      quiet: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, target, ...extra] = positionals;

  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }

  const root = resolve(values.out);

  if (command === "backup") {
    if (target) throw new UsageError(`backup doesn't take a folder name. Use --out ${target} to choose where backups go.`);
    let keep;
    if (values.keep !== undefined) {
      keep = Number(values.keep);
      if (!Number.isInteger(keep) || keep < 1) throw new UsageError("--keep needs a whole number, 1 or more.");
    }
    const { manifest } = await backup({ notion: makeClient(), root, keep, quiet: values.quiet });
    return manifest.complete ? 0 : 2;
  }

  if (command === "restore") {
    if (extra.length) throw new UsageError(`Unexpected: ${extra.join(" ")}`);
    const folder = await pickBackup(root, target);
    const token = readToken();
    const { failed } = await restore({ notion: makeClient(token), token, folder, apply: values.apply });
    return failed ? 2 : 0;
  }

  throw new UsageError(`Unknown command "${command}". Try pagesafe --help.`);
}

async function pickBackup(root, target) {
  if (!target) {
    const all = await listBackups(root);
    if (!all.length) throw new UsageError(`No backups in ${root}. Run pagesafe backup first, or pass --out.`);
    return join(root, all[all.length - 1]);
  }
  for (const candidate of [resolve(target), join(root, target)]) {
    try {
      statSync(join(candidate, ".pagesafe", "index.json"));
      return candidate;
    } catch {}
  }
  throw new UsageError(`"${target}" isn't a pagesafe backup folder (looked for .pagesafe/index.json).`);
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => {
    if (e instanceof UsageError || e.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      console.error(e.message);
    } else if (e.code === "unauthorized") {
      console.error("Notion rejected the token. Check that NOTION_TOKEN is the integration's current secret.");
    } else {
      console.error(e.stack || e.message);
    }
    process.exitCode = 1;
  },
);
