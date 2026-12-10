import { readFileSync } from "node:fs";
import { Client, LogLevel } from "@notionhq/client";

export class UsageError extends Error {}

// NOTION_TOKEN from the environment wins; a .env file in the current folder is the fallback.
export function readToken() {
  if (process.env.NOTION_TOKEN) return process.env.NOTION_TOKEN.trim();
  try {
    const m = readFileSync(".env", "utf8").match(/^\s*NOTION_TOKEN\s*=\s*["']?([^"'\r\n]+)/m);
    if (m) return m[1].trim();
  } catch {}
  throw new UsageError(
    "No Notion token. Set NOTION_TOKEN, or put NOTION_TOKEN=... in a .env file in this folder.\n" +
    "You get one at https://www.notion.so/profile/integrations (see the README)."
  );
}

export function makeClient(token = readToken()) {
  // 2022-06-28 is the last API version with the classic databases endpoints.
  // Moving to data sources (2025-09-03) is on the list; see the README.
  return new Client({ auth: token, notionVersion: "2022-06-28", logLevel: LogLevel.ERROR });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withRetry(fn, label, log = console.warn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const s = e?.status;
      const retry = s === 429 || s === 500 || s === 502 || s === 503 || s === 504 || e?.code === "rate_limited"
        || e?.code === "ECONNRESET" || e?.code === "ETIMEDOUT";
      if (!retry || attempt >= 6) throw e;
      const wait = Number(e?.headers?.get?.("retry-after")) || Math.min(2 ** attempt, 30);
      log(`  ${label}: ${s || e.code}, trying again in ${wait}s`);
      await sleep(wait * 1000);
    }
  }
}

export async function listAll(call, label) {
  const out = [];
  let cursor;
  do {
    const res = await withRetry(() => call(cursor), label);
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return out;
}

export const plain = (rich = []) => rich.map((t) => t.plain_text).join("");

export function pageTitle(page) {
  const prop = Object.values(page.properties || {}).find((p) => p.type === "title");
  return (prop && plain(prop.title)) || "Untitled";
}

// Property types Notion computes itself. They can't be written back.
export const COMPUTED = new Set([
  "formula", "rollup", "created_time", "last_edited_time", "created_by",
  "last_edited_by", "unique_id", "button", "verification",
]);
