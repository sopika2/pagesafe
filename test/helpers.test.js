import { test } from "node:test";
import assert from "node:assert/strict";
import { safeName, nameKeeper, csvCell, STAMP_RE, stamp } from "../lib/files.js";
import { writableProps, cleanBlock } from "../lib/restore.js";

test("safeName strips characters Windows rejects", () => {
  assert.equal(safeName('Q3: plan/draft?'), "Q3- plan-draft-");
  assert.equal(safeName("notes. "), "notes");
  assert.equal(safeName(""), "Untitled");
  assert.equal(safeName("CON"), "CON_");
  assert.equal(safeName("x".repeat(200)).length, 80);
});

test("nameKeeper numbers duplicates case-insensitively", () => {
  const unique = nameKeeper();
  assert.equal(unique("d", "Notes", ".md"), "Notes.md");
  assert.equal(unique("d", "notes", ".md"), "notes (2).md");
  assert.equal(unique("d", "Notes", ".md"), "Notes (3).md");
  assert.equal(unique("other", "Notes", ".md"), "Notes.md");
});

test("csvCell quotes only when needed", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell(null), "");
});

test("backup folder names match the pattern restore looks for", () => {
  assert.match(stamp(new Date(2026, 0, 5, 3, 7)), STAMP_RE);
  assert.equal(stamp(new Date(2026, 0, 5, 3, 7)), "2026-01-05_0307");
});

test("writableProps drops computed columns and remaps relations", () => {
  const props = {
    Name: { type: "title", title: [{ type: "text", plain_text: "Ship it", text: { content: "Ship it", link: null } }] },
    Hours: { type: "formula", formula: { type: "number", number: 3 } },
    Project: { type: "relation", relation: [{ id: "old" }, { id: "lost" }] },
    Done: { type: "checkbox", checkbox: true },
  };
  const out = writableProps(props, {
    states: new Map([["lost", "gone"]]),
    newId: new Map([["old", "new"]]),
    mapId: (id) => (id === "old" ? "new" : id),
  });
  assert.deepEqual(Object.keys(out).sort(), ["Done", "Name", "Project"]);
  assert.deepEqual(out.Project, { relation: [{ id: "new" }] });
  assert.equal(out.Name.title[0].text.content, "Ship it");
});

test("cleanBlock turns uploaded files into a placeholder and keeps external ones", () => {
  const notes = new Set();
  const up = cleanBlock({ type: "image", image: { type: "file", name: "chart.png", caption: [], file: { url: "x" } } }, { notes });
  assert.equal(up.type, "paragraph");
  assert.equal(notes.size, 1);
  const ext = cleanBlock({ type: "image", image: { type: "external", caption: [], external: { url: "https://example.com/a.png" } } });
  assert.equal(ext.image.external.url, "https://example.com/a.png");
  assert.equal(cleanBlock({ type: "child_page", child_page: { title: "x" } }), null);
});

test("cleanBlock sends table rows inline", () => {
  const table = cleanBlock({
    type: "table",
    table: { table_width: 2, has_column_header: true, has_row_header: false },
    _children: [{ type: "table_row", table_row: { cells: [[{ type: "text", plain_text: "a", text: { content: "a", link: null } }], []] } }],
  });
  assert.equal(table.table.children.length, 1);
  assert.equal(table.table.children[0].table_row.cells[0][0].text.content, "a");
});
