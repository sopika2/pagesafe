import { readFile, writeFile } from "node:fs/promises";
import { join, basename, extname } from "node:path";
import { withRetry, COMPUTED } from "./notion.js";

// Restores only what's missing. Items still in Notion's Trash are taken back out (same ID,
// same links, history intact). Items deleted for good are re-created from the backup.
// Anything that still exists is left alone, even if it changed since the backup.
export async function restore({ notion, token, folder, apply = false, log = console.log }) {
  const META = join(folder, ".pagesafe");
  const { objects } = JSON.parse(await readFile(join(META, "index.json"), "utf8"));
  let fileMap = {};
  try { fileMap = JSON.parse(await readFile(join(META, "files.json"), "utf8")); } catch {}
  const byId = new Map(objects.map((o) => [o.id, o]));

  // Re-created items get new IDs. They're logged per backup so a second run doesn't make copies.
  const LOG = join(META, "restored.json");
  let restored = {};
  try { restored = JSON.parse(await readFile(LOG, "utf8")); } catch {}

  const states = new Map();
  const newId = new Map();
  const mapId = (id) => newId.get(id) || id;

  async function stateOf(o, id = o.id) {
    try {
      const live = o.kind === "database"
        ? await withRetry(() => notion.databases.retrieve({ database_id: id }), "check")
        : await withRetry(() => notion.pages.retrieve({ page_id: id }), "check");
      return live.archived || live.in_trash ? "trashed" : "ok";
    } catch (e) {
      if (e.code === "object_not_found" || e.status === 404) return "gone";
      throw e;
    }
  }

  log("Comparing the backup with your workspace...");
  for (const o of objects) {
    let st = await stateOf(o);
    if (st === "gone" && restored[o.id] && (await stateOf(o, restored[o.id])) === "ok") {
      st = "ok";
      newId.set(o.id, restored[o.id]);
    }
    states.set(o.id, st);
  }

  // The API can't take a top-level page out of Trash or create a new top-level page, and it
  // won't touch anything inside a trashed page. A missing top-level page blocks its subtree.
  const parentOf = (o) => (o.kind === "row" ? o.database_id : o.container);
  const blockerOf = (o) => {
    for (let p = byId.get(parentOf(o)); p; p = byId.get(parentOf(p))) {
      if (p.top && states.get(p.id) !== "ok") return p;
    }
    return null;
  };
  const blockers = objects.filter((o) => o.top && states.get(o.id) !== "ok");
  for (const b of blockers) {
    const under = objects.filter((o) => blockerOf(o) === b).length;
    log(states.get(b.id) === "trashed"
      ? `\n"${b.title}" is a top-level page and it's in Notion's Trash, with ${under} items inside.\n` +
        `Integrations can't restore top-level pages, so open Trash in Notion and restore it there.\n` +
        `Everything inside comes back with it. Then run this again for anything still missing.`
      : `\n"${b.title}" is a top-level page and it was deleted for good, with ${under} items inside.\n` +
        `Integrations can't create top-level pages. Everything is still in the backup folder as Markdown\n` +
        `and CSV, which you can import from Notion's sidebar (Import). Rebuilding it under another page\n` +
        `from here is planned.`);
  }
  const blocked = new Set(objects.filter((o) => blockers.includes(o) || blockerOf(o)).map((o) => o.id));
  const trashed = objects.filter((o) => states.get(o.id) === "trashed" && !blocked.has(o.id));
  const gone = objects.filter((o) => states.get(o.id) === "gone" && !blocked.has(o.id));
  const label = (o) => (o.kind === "row" ? `row "${o.title}" in ${byId.get(o.database_id)?.title || "a database"}` : `${o.kind} "${o.title}"`);

  const fine = objects.filter((o) => states.get(o.id) === "ok" && !blocked.has(o.id)).length;
  log(`\n${fine} of ${objects.length} items are still in Notion and will be left alone.`);
  for (const o of trashed) log(`  in Trash, will be taken out:      ${label(o)}`);
  for (const o of gone) log(`  deleted for good, will be rebuilt: ${label(o)}`);
  if (!trashed.length && !gone.length) {
    if (!blocked.size) log("Nothing is missing.");
    return { changed: 0, failed: 0 };
  }
  if (!apply) {
    log("\nThis was a dry run. Nothing was changed. Add --apply to restore.");
    return { changed: 0, failed: 0 };
  }

  const report = [];
  let failed = 0;
  for (const o of trashed) {
    try {
      await withRetry(() => o.kind === "database"
        ? notion.databases.update({ database_id: o.id, archived: false })
        : notion.pages.update({ page_id: o.id, archived: false }), "untrash");
      states.set(o.id, "ok");
      report.push(`taken out of Trash: ${label(o)}`);
    } catch (e) {
      failed++;
      report.push(`FAILED to take ${label(o)} out of Trash: ${e.message}`);
    }
  }

  const notes = new Set();
  const writable = (props) => writableProps(props, { states, newId, mapId });
  // The index lists parents before their children, so rebuilt parents have their new ID in time.
  for (const o of gone) {
    try {
      let created;
      if (o.kind === "database") {
        failed++;
        report.push(`not rebuilt, databases aren't supported yet: ${label(o)} (its CSV and JSON are in the backup)`);
        continue;
      }
      if (o.kind === "row") {
        if (states.get(o.database_id) === "gone" && !newId.has(o.database_id)) {
          failed++;
          report.push(`skipped, its database is gone too: ${label(o)}`);
          continue;
        }
        created = await withRetry(() => notion.pages.create({
          parent: { database_id: mapId(o.database_id) },
          properties: writable(o.properties),
          ...(o.icon?.type === "emoji" ? { icon: o.icon } : {}),
        }), "create row");
      } else {
        if (!o.container) {
          failed++;
          report.push(`skipped, its parent page isn't in the backup: ${label(o)}`);
          continue;
        }
        const titleProp = Object.values(o.properties || {}).find((p) => p.type === "title");
        created = await withRetry(() => notion.pages.create({
          parent: { page_id: mapId(o.container) },
          properties: { title: { title: richText(titleProp?.title || [{ type: "text", plain_text: o.title, text: { content: o.title } }]) } },
          ...(o.icon?.type === "emoji" ? { icon: o.icon } : {}),
        }), "create page");
      }
      let blocks = [];
      try { blocks = JSON.parse(await readFile(join(META, "blocks", `${o.id}.json`), "utf8")); } catch {}
      try {
        await uploadFiles(blocks, { token, folder, fileMap, notes });
        await appendTree(notion, created.id, blocks, { mapId, notes });
      } catch (e) {
        // Don't leave a half-built page behind. Trash it so the next run starts clean.
        await withRetry(() => notion.pages.update({ page_id: created.id, archived: true }), "undo").catch(() => {});
        throw e;
      }
      newId.set(o.id, created.id);
      states.set(o.id, "ok");
      restored[o.id] = created.id;
      await writeFile(LOG, JSON.stringify(restored, null, 2));
      report.push(`rebuilt: ${label(o)}`);
    } catch (e) {
      failed++;
      report.push(`FAILED to rebuild ${label(o)}: ${e.message}`);
    }
  }

  log("\nDone:");
  for (const r of report) log(`  ${r}`);
  for (const n of notes) log(`  note: ${n}`);
  return { changed: report.length - failed, failed };
}

export function richText(arr = []) {
  return arr.map((t) => ({
    type: "text",
    text: { content: t.type === "text" ? t.text.content : t.plain_text, link: t.type === "text" ? t.text.link : null },
    ...(t.annotations ? { annotations: t.annotations } : {}),
  }));
}

export function writableProps(props, { states = new Map(), newId = new Map(), mapId = (id) => id } = {}) {
  const out = {};
  for (const [name, p] of Object.entries(props || {})) {
    if (COMPUTED.has(p.type)) continue;
    switch (p.type) {
      case "title": out[name] = { title: richText(p.title) }; break;
      case "rich_text": out[name] = { rich_text: richText(p.rich_text) }; break;
      case "number": out[name] = { number: p.number }; break;
      case "select": out[name] = { select: p.select ? { name: p.select.name } : null }; break;
      case "status": if (p.status) out[name] = { status: { name: p.status.name } }; break;
      case "multi_select": out[name] = { multi_select: p.multi_select.map((o) => ({ name: o.name })) }; break;
      case "date": out[name] = { date: p.date ? { start: p.date.start, end: p.date.end, time_zone: p.date.time_zone } : null }; break;
      case "checkbox": out[name] = { checkbox: p.checkbox }; break;
      case "url": out[name] = { url: p.url }; break;
      case "email": out[name] = { email: p.email }; break;
      case "phone_number": out[name] = { phone_number: p.phone_number }; break;
      case "people": out[name] = { people: p.people.map((u) => ({ id: u.id })) }; break;
      case "files":
        out[name] = { files: p.files.filter((f) => f.type === "external").map((f) => ({ name: f.name, type: "external", external: { url: f.external.url } })) };
        break;
      case "relation": {
        // Point at the related page's current ID and drop targets that no longer exist.
        const ids = p.relation.map((r) => r.id).filter((id) => states.get(id) !== "gone" || newId.has(id)).map(mapId);
        out[name] = { relation: ids.map((id) => ({ id })) };
        break;
      }
    }
  }
  return out;
}

const SKIP = new Set(["child_page", "child_database", "unsupported", "synced_block", "template", "link_preview", "breadcrumb", "ai_block", "transcription"]);
const MEDIA = new Set(["image", "file", "pdf", "video", "audio"]);

export function cleanBlock(b, { mapId = (id) => id, notes = new Set() } = {}) {
  const type = b.type;
  if (SKIP.has(type)) return null;
  const d = { ...b[type] };
  if (d.rich_text) d.rich_text = richText(d.rich_text);
  if (d.caption) d.caption = richText(d.caption);
  if (MEDIA.has(type)) {
    if (b._upload) return { object: "block", type, [type]: { type: "file_upload", file_upload: { id: b._upload }, caption: d.caption || [] } };
    if (d.type === "external") return { object: "block", type, [type]: { type: "external", external: { url: d.external.url }, caption: d.caption || [] } };
    notes.add("some uploaded files couldn't be put back (missing from the backup, or over 20 MB). Each has a placeholder line; look in the backup's files folders.");
    return { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: `[${type} from backup: ${d.name || "file"}]` }, annotations: { italic: true } }] } };
  }
  // Newer API versions send fields like `icon: null` that the API then refuses to take back.
  for (const k of Object.keys(d)) if (d[k] === null) delete d[k];
  if (type === "callout" && d.icon && d.icon.type !== "emoji") delete d.icon;
  if (type === "numbered_list_item") delete d.number;
  if (type === "link_to_page") {
    return { object: "block", type, [type]: d.type === "page_id" ? { type: "page_id", page_id: mapId(d.page_id) } : { type: "database_id", database_id: mapId(d.database_id) } };
  }
  // Tables and columns have to be sent with their children in one go.
  if (type === "table") {
    return { object: "block", type, table: {
      table_width: d.table_width, has_column_header: d.has_column_header, has_row_header: d.has_row_header,
      children: (b._children || []).map((r) => ({ object: "block", type: "table_row", table_row: { cells: r.table_row.cells.map(richText) } })),
    } };
  }
  if (type === "column_list") {
    return { object: "block", type, column_list: {
      children: (b._children || []).map((col) => ({ object: "block", type: "column", column: {
        children: (col._children || []).map((x) => cleanBlock(x, { mapId, notes })).filter(Boolean),
      } })),
    } };
  }
  return { object: "block", type, [type]: d };
}

async function appendTree(notion, parentId, blocks, ctx) {
  const pairs = blocks.map((b) => ({ src: b, payload: cleanBlock(b, ctx) })).filter((x) => x.payload);
  for (let i = 0; i < pairs.length; i += 100) {
    const batch = pairs.slice(i, i + 100);
    const res = await withRetry(() => notion.blocks.children.append({ block_id: parentId, children: batch.map((x) => x.payload) }), "append");
    for (const [j, x] of batch.entries()) {
      if (x.src.type === "table" || x.src.type === "column_list") continue;
      if (x.src._children?.length) await appendTree(notion, res.results[j].id, x.src._children, ctx);
    }
  }
}

const TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".pdf": "application/pdf", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".txt": "text/plain" };
const LIMIT = 20 * 1024 * 1024;

// Uploads the backed-up copy of each Notion-hosted file, so the rebuilt block points at a real file.
async function uploadFiles(blocks, { token, folder, fileMap, notes }) {
  for (const b of blocks) {
    if (MEDIA.has(b.type) && b[b.type].type === "file" && fileMap[b.id] && token) {
      const path = join(folder, fileMap[b.id]);
      let buf;
      try { buf = await readFile(path); } catch { continue; }
      if (buf.length > LIMIT) continue;
      b._upload = await upload(token, buf, basename(path));
    }
    if (b._children) await uploadFiles(b._children, { token, folder, fileMap, notes });
  }
}

async function upload(token, buf, name) {
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": "2022-06-28" };
  const type = TYPES[extname(name).toLowerCase()];
  const call = async (url, init) => {
    const r = await fetch(url, init);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(body.message || `HTTP ${r.status}`), { status: r.status, code: body.code });
    return body;
  };
  const created = await withRetry(() => call("https://api.notion.com/v1/file_uploads", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ filename: name, ...(type ? { content_type: type } : {}) }),
  }), "upload");
  await withRetry(() => {
    const form = new FormData();
    form.append("file", new Blob([buf], type ? { type } : {}), name);
    return call(`https://api.notion.com/v1/file_uploads/${created.id}/send`, { method: "POST", headers, body: form });
  }, "upload");
  return created.id;
}
