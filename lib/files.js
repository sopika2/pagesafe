import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

// Names that are valid on Windows, macOS and Linux.
export function safeName(name) {
  const s = String(name || "Untitled")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim();
  const out = (s || "Untitled").slice(0, 80);
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(out) ? `${out}_` : out;
}

// Hands out unique names per folder. Case-insensitive, because Windows and macOS are.
export function nameKeeper() {
  const taken = new Map();
  return (dir, name, ext = "") => {
    const used = taken.get(dir) || new Set();
    taken.set(dir, used);
    const base = safeName(name);
    let candidate = base + ext;
    for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

export function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toPosix = (p) => p.split("\\").join("/");

const pad = (n) => String(n).padStart(2, "0");
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export const STAMP_RE = /^\d{4}-\d{2}-\d{2}_\d{4}(-\d+)?$/;

// Backup folders inside `root`, oldest first. Only ones that finished (have a manifest).
export async function listBackups(root) {
  let names;
  try { names = await readdir(root); } catch { return []; }
  const out = [];
  for (const n of names.filter((n) => STAMP_RE.test(n)).sort()) {
    try {
      await stat(join(root, n, "manifest.json"));
      out.push(n);
    } catch {}
  }
  return out;
}

export async function printTree(dir, log, prefix = "") {
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const [i, e] of entries.entries()) {
    const last = i === entries.length - 1;
    const size = e.isFile() ? `  ${kb((await stat(join(dir, e.name))).size)}` : "/";
    log(`${prefix}${last ? "└── " : "├── "}${e.name}${size}`);
    if (e.isDirectory()) await printTree(join(dir, e.name), log, prefix + (last ? "    " : "│   "));
  }
}

export const kb = (bytes) => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
