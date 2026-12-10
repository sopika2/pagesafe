import { mkdir, writeFile, stat, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, relative, extname } from "node:path";
import { NotionToMarkdown } from "notion-to-md";
import { withRetry, listAll, plain, pageTitle, COMPUTED } from "./notion.js";
import { nameKeeper, csvCell, toPosix, stamp, listBackups, printTree, kb } from "./files.js";

export async function backup({ notion, root, keep, quiet = false, log = console.log }) {
  const started = Date.now();
  let name = stamp();
  for (let i = 2; await exists(join(root, name)); i++) name = `${stamp()}-${i}`;
  const OUT = join(root, name);
  const META = join(OUT, ".pagesafe");
  await mkdir(join(META, "blocks"), { recursive: true });

  const stats = { pages: 0, databases: 0, rows: 0, files: 0, bytes: 0, comments: 0 };
  const errors = [];
  const skipped = [];
  const index = [];
  const done = new Set();
  const fileMap = {}; // block id -> downloaded file, so restore can upload it again
  const unique = nameKeeper();
  const rel = (p) => toPosix(relative(OUT, p));

  // Every block list is fetched once. notion-to-md reads from this cache instead of asking
  // the API again, which halves the number of requests on big pages.
  const cache = new Map();
  const cachedClient = Object.create(notion);
  cachedClient.blocks = {
    ...notion.blocks,
    children: {
      ...notion.blocks.children,
      list: (args) => cache.has(args.block_id)
        ? Promise.resolve({ results: cache.get(args.block_id), has_more: false, next_cursor: null })
        : withRetry(() => notion.blocks.children.list(args), "blocks"),
    },
  };
  const n2m = new NotionToMarkdown({ notionClient: cachedClient, config: { parseChildPages: false } });

  async function blockTree(id) {
    const kids = await listAll((c) => notion.blocks.children.list({ block_id: id, start_cursor: c, page_size: 100 }), "blocks");
    cache.set(id, kids);
    for (const b of kids) {
      if (b.has_children && b.type !== "child_page" && b.type !== "child_database") b._children = await blockTree(b.id);
    }
    return kids;
  }
  function forgetTree(id, blocks) {
    cache.delete(id);
    for (const b of blocks) if (b._children) forgetTree(b.id, b._children);
  }
  // Child pages and databases can sit inside toggles and columns, not just at the top.
  function subItems(blocks, found = []) {
    for (const b of blocks) {
      if (b.type === "child_page" || b.type === "child_database") found.push(b);
      else if (b._children) subItems(b._children, found);
    }
    return found;
  }

  // Notion's own file links expire after an hour, so uploaded files are downloaded.
  // External links stay links.
  const where = { mdDir: OUT, filesDir: join(OUT, "files") };
  for (const type of ["image", "file", "pdf", "video", "audio"]) {
    n2m.setCustomTransformer(type, async (block) => {
      const obj = block[type];
      const caption = plain(obj.caption) || obj.name || type;
      const bang = type === "image" ? "!" : "";
      if (obj.type !== "file") return `${bang}[${caption}](${obj.external?.url || ""})`;
      try {
        const file = await download(obj.file.url, where.filesDir, obj.name || type);
        fileMap[block.id] = rel(join(where.filesDir, file));
        const link = toPosix(relative(where.mdDir, join(where.filesDir, file)));
        return `${bang}[${caption}](${encodeURI(link)})`;
      } catch (e) {
        errors.push(`file "${caption}": ${e.message}`);
        return `[${caption}] (download failed)`;
      }
    });
  }

  async function download(url, dir, hint) {
    const res = await withRetry(async () => {
      const r = await fetch(url);
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
      return r;
    }, "download");
    let fileName = hint;
    try { fileName = decodeURIComponent(new URL(url).pathname.split("/").pop()) || hint; } catch {}
    const ext = extname(fileName);
    const saved = unique(dir, fileName.slice(0, fileName.length - ext.length) || hint, ext);
    await mkdir(dir, { recursive: true });
    const path = join(dir, saved);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
    stats.files++;
    stats.bytes += (await stat(path)).size;
    return saved;
  }

  const titles = new Map();
  async function titleOf(id) {
    if (!titles.has(id)) {
      try { titles.set(id, pageTitle(await withRetry(() => notion.pages.retrieve({ page_id: id }), "title"))); }
      catch { titles.set(id, id); }
    }
    return titles.get(id);
  }

  async function cellText(p) {
    switch (p.type) {
      case "title": return plain(p.title);
      case "rich_text": return plain(p.rich_text);
      case "number": return p.number ?? "";
      case "select": return p.select?.name ?? "";
      case "status": return p.status?.name ?? "";
      case "multi_select": return p.multi_select.map((o) => o.name).join(", ");
      case "date": return p.date ? (p.date.end ? `${p.date.start} → ${p.date.end}` : p.date.start) : "";
      case "checkbox": return p.checkbox ? "Yes" : "No";
      case "url": return p.url ?? "";
      case "email": return p.email ?? "";
      case "phone_number": return p.phone_number ?? "";
      case "relation": return (await Promise.all(p.relation.map((r) => titleOf(r.id)))).join(", ");
      case "people": return p.people.map((u) => u.name || u.id).join(", ");
      case "files": return p.files.map((f) => f.name).join(", ");
      default: return "";
    }
  }

  // Converts the cached tree to Markdown and saves the raw blocks for restore.
  async function pageContent(id, label, mdDir, filesDir) {
    let blocks = [];
    try {
      blocks = await blockTree(id);
      await writeFile(join(META, "blocks", `${id}.json`), JSON.stringify(blocks));
      Object.assign(where, { mdDir, filesDir });
      const md = n2m.toMarkdownString(await n2m.pageToMarkdown(id)).parent || "";
      return { blocks, md: md.trim() };
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
      return { blocks, md: "" };
    } finally {
      forgetTree(id, blocks);
    }
  }

  async function children(blocks, dir, containerId) {
    for (const b of subItems(blocks)) {
      if (done.has(b.id)) continue;
      if (b.type === "child_page") {
        try { await exportPage(await withRetry(() => notion.pages.retrieve({ page_id: b.id }), "page"), dir, containerId); }
        catch (e) { errors.push(`page "${b.child_page.title}": ${e.message}`); }
      } else {
        try { await exportDatabase(await withRetry(() => notion.databases.retrieve({ database_id: b.id }), "database"), dir, containerId); }
        catch (e) {
          // Linked views of other databases can't be read through the API (400). A 404 means
          // the database wasn't shared with the integration.
          if (e.status === 400 || e.status === 404) skipped.push(`database "${b.child_database.title || "Untitled"}": ${e.status === 404 ? "not shared with the integration" : "linked view, not readable through the API"}`);
          else errors.push(`database "${b.child_database.title}": ${e.message}`);
        }
      }
    }
  }

  async function exportPage(page, dir, containerId) {
    done.add(page.id);
    const title = pageTitle(page);
    const file = unique(dir, title, ".md");
    const childDir = join(dir, file.slice(0, -3));
    await mkdir(dir, { recursive: true });
    const { blocks, md } = await pageContent(page.id, `page "${title}"`, dir, join(dir, "files"));
    // No "# Title" line: Notion names imported pages after the file.
    await writeFile(join(dir, file), md + "\n");
    stats.pages++;
    index.push({ kind: "page", id: page.id, title, top: page.parent?.type === "workspace", container: containerId, icon: page.icon, properties: page.properties, file: rel(join(dir, file)) });

    try {
      const comments = await listAll((c) => notion.comments.list({ block_id: page.id, start_cursor: c }), "comments");
      if (comments.length) {
        stats.comments += comments.length;
        await writeFile(join(dir, `${file.slice(0, -3)}.comments.json`), JSON.stringify(
          comments.map((c) => ({ created_time: c.created_time, author: c.created_by?.id, text: plain(c.rich_text) })), null, 2));
      }
    } catch {
      // Needs the "Read comments" capability. Without it there's simply nothing to save.
    }
    await children(blocks, childDir, page.id);
  }

  async function exportDatabase(db, dir, containerId) {
    done.add(db.id);
    const title = plain(db.title) || "Untitled database";
    const base = unique(dir, title);
    const rowDir = join(dir, base);
    const rows = await listAll((c) => notion.databases.query({ database_id: db.id, start_cursor: c, page_size: 100 }), "query");

    // Computed columns stay in the JSON but not the CSV. When you merge a CSV into Notion
    // it can't write to them and adds a duplicate column instead.
    const cols = Object.entries(db.properties)
      .filter(([, p]) => !COMPUTED.has(p.type))
      .sort(([, a], [, b]) => (a.type === "title" ? -1 : b.type === "title" ? 1 : 0))
      .map(([n]) => n);
    const lines = [cols.map(csvCell).join(",")];
    for (const row of rows) {
      const vals = [];
      for (const c of cols) {
        const p = row.properties[c];
        if (p?.type === "files") {
          for (const f of p.files) {
            if (f.type !== "file") continue;
            try { await download(f.file.url, join(rowDir, "files"), f.name); }
            catch (e) { errors.push(`file "${f.name}" in ${title}: ${e.message}`); }
          }
        }
        vals.push(p ? await cellText(p) : "");
      }
      lines.push(vals.map(csvCell).join(","));
    }
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${base}.csv`), lines.join("\n") + "\n");
    await writeFile(join(dir, `${base}.json`), JSON.stringify({
      database: { id: db.id, title, schema: db.properties },
      rows: rows.map((r) => ({ id: r.id, url: r.url, created_time: r.created_time, last_edited_time: r.last_edited_time, properties: r.properties })),
    }, null, 2));
    stats.databases++;
    stats.rows += rows.length;
    index.push({ kind: "database", id: db.id, title, top: db.parent?.type === "workspace", container: containerId, json: rel(join(dir, `${base}.json`)) });

    for (const row of rows) {
      done.add(row.id);
      const rowTitle = pageTitle(row);
      index.push({ kind: "row", id: row.id, title: rowTitle, database_id: db.id, icon: row.icon, properties: row.properties });
      const { blocks, md } = await pageContent(row.id, `row "${rowTitle}" in ${title}`, rowDir, join(rowDir, "files"));
      const file = unique(rowDir, rowTitle, ".md");
      if (md) {
        await mkdir(rowDir, { recursive: true });
        await writeFile(join(rowDir, file), md + "\n");
      }
      await children(blocks, join(rowDir, file.slice(0, -3)), row.id);
    }
  }

  log("Looking for pages and databases shared with the integration...");
  const all = await listAll((c) => notion.search({ start_cursor: c, page_size: 100 }), "search");
  const ids = new Set(all.map((o) => o.id));
  const parentId = (o) => o.parent?.page_id || o.parent?.database_id;
  // A root is anything whose parent wasn't shared. Pages inside blocks (columns, toggles)
  // are reached from their page, so they only count as roots if nothing else picked them up.
  const roots = all.filter((o) => o.parent?.type !== "block_id" && !ids.has(parentId(o)));
  const rest = all.filter((o) => !roots.includes(o));
  log(`Found ${all.length} items. Writing to ${name}/`);

  for (const o of [...roots, ...rest]) {
    if (done.has(o.id)) continue;
    if (o.object === "database") await exportDatabase(o, OUT, o.parent?.page_id || null);
    else if (o.parent?.type === "database_id") {
      if (!ids.has(o.parent.database_id)) skipped.push(`row "${pageTitle(o)}": its database isn't shared with the integration`);
    } else await exportPage(o, OUT, o.parent?.page_id || null);
  }

  const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  const manifest = {
    tool: "pagesafe", finished: new Date().toISOString(), seconds,
    complete: errors.length === 0, ...stats, errors, skipped,
  };
  await writeFile(join(META, "files.json"), JSON.stringify(fileMap, null, 2));
  await writeFile(join(META, "index.json"), JSON.stringify({ created: manifest.finished, objects: index }, null, 2));
  await writeFile(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));

  if (!quiet) {
    log(`\n${name}/`);
    await printTree(OUT, log);
  }
  log(`\n${manifest.complete ? "Done" : "Finished with errors"}: ${count(stats.pages, "page")}, ${count(stats.databases, "database")} (${count(stats.rows, "row")}), ` +
    `${count(stats.files, "file")} (${kb(stats.bytes)}), ${count(stats.comments, "comment")} in ${seconds}s.`);
  for (const s of skipped) log(`  skipped ${s}`);
  for (const e of errors) log(`  error: ${e}`);

  if (keep && manifest.complete) {
    const old = await listBackups(root);
    for (const n of old.slice(0, Math.max(0, old.length - keep))) {
      await rm(join(root, n), { recursive: true, force: true });
      log(`  removed old backup ${n}`);
    }
  }
  return { folder: OUT, manifest };
}

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
