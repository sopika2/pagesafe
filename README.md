# pagesafe

Backs up a Notion workspace to Markdown, CSV and JSON on your own disk, and puts back pages and database rows that got deleted.

I wrote it because Notion keeps page history for 7 days on the free plan (30 on Plus), the export link it emails you expires after a week, and restoring things by hand from Trash gets old fast. This gives you a dated copy you own, and a restore that only touches what's actually missing.

It only talks to Notion's API and Notion's file host. Nothing is sent anywhere else.

## Install

Needs Node.js 18.17 or newer.

```
npm install -g pagesafe
```

Or from a clone of this repo: `npm install`, then use `node bin/pagesafe.js` wherever this README says `pagesafe`.

## Connect it to Notion (once)

1. Go to https://www.notion.so/profile/integrations and create a new internal integration for your workspace.
2. Under Capabilities, "Read content" is all a backup needs. Restore also needs "Update content" and "Insert content". Tick "Read comments" if you want comments saved.
3. Copy the integration secret.
4. In Notion, open each top-level page you want backed up, then the `•••` menu, Connections, and add your integration. Everything under that page is included.

Then give pagesafe the secret, either as an environment variable:

```
export NOTION_TOKEN=ntn_...          # macOS, Linux
$env:NOTION_TOKEN = "ntn_..."        # Windows PowerShell
```

or as a line `NOTION_TOKEN=ntn_...` in a `.env` file in the folder you run it from.

## Back up

```
$ pagesafe backup
Looking for pages and databases shared with the integration...
Found 13 items. Writing to 2026-12-10_2100/

2026-12-10_2100/
├── Pagesafe test/
│   ├── Engineering wiki/
│   │   ├── files/
│   │   │   └── team-photo.png  0.1 KB
│   │   ├── Deploy checklist.md  0.3 KB
│   │   └── Onboarding.md  0.2 KB
│   ├── Tasks/
│   │   ├── Contact form.md  0.0 KB
│   │   ├── Homepage design.md  0.0 KB
│   │   └── Login screen.md  0.0 KB
│   ├── Engineering wiki.md  0.4 KB
│   ├── Projects.csv  0.1 KB
│   ├── Projects.json  3.4 KB
│   ├── Tasks.csv  0.3 KB
│   └── Tasks.json  14.1 KB
├── manifest.json  0.2 KB
└── Pagesafe test.md  0.0 KB

Done: 4 pages, 2 databases (7 rows), 1 file (0.1 KB), 0 comments in 12.2s.
```

Each run writes a new folder under `./notion-backup/` (change it with `--out`). Inside it:

- Every page is a Markdown file, with its sub-pages in a folder of the same name.
- Every database is a CSV and a JSON file. Rows that have their own content also get a Markdown file.
- Files uploaded to Notion are downloaded next to the page, because Notion's links to them expire after an hour. Files that were only linked stay links.
- Comments go in a `.comments.json` file next to their page.
- `manifest.json` says when the backup finished, what's in it and whether anything failed.
- `.pagesafe/` holds the raw blocks that `restore` uses.

The Markdown and CSV are shaped so Notion's own Import (in the sidebar) takes them back. The Markdown has no title line, because Notion names an imported page after its file. The CSV leaves out formula, rollup and other computed columns, because Notion's "Merge with CSV" can't write to those and adds duplicates instead. They're still in the JSON.

## Restore

`restore` compares a backup with what's in Notion now. On its own it only reports:

```
$ pagesafe restore
Comparing the backup with your workspace...

11 of 13 items are still in Notion and will be left alone.
  in Trash, will be taken out:      page "Onboarding"
  in Trash, will be taken out:      row "Contact form" in Tasks

This was a dry run. Nothing was changed. Add --apply to restore.
```

With `--apply`:

- Pages and rows still in Notion's Trash are taken out of it. They keep their ID, links and page history.
- Pages and rows deleted for good are rebuilt from the backup: properties, relations, content, tables, columns, and uploaded files (re-uploaded from the backup, up to 20 MB each).
- Anything still in Notion is left alone, even if it changed after the backup.

It uses the newest backup unless you name one: `pagesafe restore 2026-12-10_0300 --apply`. Running it twice is safe. It remembers what it rebuilt and won't make second copies.

One limit comes from Notion: an integration can't take a top-level page (one directly in the sidebar) out of Trash, can't create one, and can't touch anything inside a trashed one. If that's what's missing, restore tells you to bring the top-level page back from Trash yourself, which brings everything under it back too. Then run it again for anything still missing.

## Run it every night

With the token in a `.env` file in the backup folder, a cron line on macOS or Linux:

```
0 3 * * * cd ~/notion-backups && pagesafe backup --keep 30 --quiet >> backup.log 2>&1
```

On Windows, from a normal Command Prompt:

```
schtasks /Create /SC DAILY /ST 03:00 /TN "Notion backup" /TR "cmd /c cd /d C:\notion-backups && pagesafe backup --keep 30 --quiet >> backup.log 2>&1"
```

`--keep 30` deletes all but the newest 30 backups, and only after a backup that finished without errors. The exit code is 0 when everything worked, 2 when the backup finished but some items failed (they're listed at the end and in `manifest.json`), and 1 when it couldn't run at all.

A backup that lives on the same laptop as everything else won't help if the laptop dies. Point `--out` at a synced or external folder if you can.

## Not done yet

- Databases deleted for good aren't rebuilt. Their CSV and JSON are in the backup, and Notion's Import takes the CSV.
- Top-level pages can't be restored through the API (see above).
- Synced blocks, linked database views, buttons, link previews and AI blocks are skipped when rebuilding a page.
- Files in a database's Files column are downloaded, but restore only puts back the ones that were links.
- Comments are saved but not restored.
- Rebuilt pages get new IDs. Links between pages in the same restore are updated; links from anywhere else still point at the old page.
- It uses Notion API version 2022-06-28. Databases with more than one data source aren't supported yet.
- Notion allows about three API requests a second, so a big workspace takes a while.

Bug reports with the error line from the output are very welcome.

## Hosted version

If you'd rather not run this yourself, I'm building a hosted version that backs up every night to servers in the EU, with encrypted storage. There's a waitlist at https://pagesafe.app/?ref=github.

## Licence

MIT
