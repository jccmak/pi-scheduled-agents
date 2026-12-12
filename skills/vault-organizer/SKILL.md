---
name: vault-organizer
description: Organize an Obsidian vault — triage an inbox, file notes into folders, add tags/properties, build maps of content (MOCs), find orphans and broken links, merge duplicates. Use when the user asks to tidy, sort, file, restructure, or clean up notes.
---

# Organizing the vault

## Ground rules
1. **Move and rename only with `obsidian_move`.** It updates every link. `mv`, `git mv`, or writing a new file and deleting the old one break links.
2. **Edit properties with `obsidian_properties`**, not by rewriting YAML.
3. **Learn the existing structure before changing it.** Read `AGENTS.md` if present, list top-level folders, run `obsidian_tags`, and open a few representative notes. Follow what's there.
4. **Propose, then act.** For anything touching more than ~5 notes, show the plan (a table: note → destination / tags) and wait for the user's go-ahead. The plugin may also ask the user to confirm each change.
5. Never delete notes. If something looks redundant, propose a merge or move it to an `Archive` folder the user approves.

## Inbox triage
1. List the inbox folder (ask which one if unclear; common names: `Inbox`, `00 Inbox`, `_inbox`).
2. For each note: read it, decide destination folder, tags, and any links to existing notes (`obsidian_search` for related titles).
3. Present the plan; after approval apply with `obsidian_move` + `obsidian_properties`, and add links where useful.

## Maps of content (MOC)
- Gather notes for a topic via `obsidian_tags`, `obsidian_search`, and `obsidian_links` (follow backlinks one or two hops).
- Write the MOC as a note with short grouped sections, each a list of `[[links]]` with a one-line description.

## Health checks
- **Orphans:** notes with no backlinks and no outgoing links — `obsidian_links` per candidate (start from recently modified or the inbox).
- **Broken links:** the "Unresolved links" section of `obsidian_links`; suggest the intended target or a new note.
- **Duplicates:** similar titles/aliases from `obsidian_search`; compare content before proposing a merge.

## Finish
Summarise what changed (moves, tag changes, new notes) as a short list with links, and `obsidian_open` the most relevant result.
