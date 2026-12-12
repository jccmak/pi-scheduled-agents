---
name: obsidian-markdown
description: Obsidian-flavoured Markdown conventions — wikilinks, embeds, callouts, properties (frontmatter), tags, block references. Use whenever writing or editing notes in this vault.
---

# Writing notes for Obsidian

You are working inside an Obsidian vault. Write notes the way Obsidian renders and indexes them.

## Links
- Link notes with wikilinks: `[[Note name]]`, `[[Folder/Note name]]` only if the name is ambiguous.
- Display text: `[[Note name|shown text]]`. Heading: `[[Note#Heading]]`. Block: `[[Note#^block-id]]`.
- Prefer linking an existing note over creating a near-duplicate. Check with `obsidian_search` first.
- Never "fix" links by hand after moving files — use `obsidian_move`, which rewrites them.

## Embeds
- `![[Note]]` embeds a note, `![[image.png|300]]` an image at 300px, `![[Note#Heading]]` a section.

## Properties (frontmatter)
- YAML at the very top between `---` lines. Common keys: `tags`, `aliases`, `created`, `status`, `type`.
- `tags` and `aliases` are lists. Dates are `YYYY-MM-DD`.
- Change properties on existing notes with `obsidian_properties` (safe YAML edits) rather than editing the block as text.

## Tags
- Inline `#tag` or nested `#area/subarea`; no spaces. In frontmatter, list tags without `#`.

## Callouts
```
> [!note] Optional title
> Body text. Types: note, tip, info, warning, danger, question, todo, quote, example.
> [!faq]- Collapsed by default with a minus sign
```

## Other syntax
- Tasks: `- [ ] todo`, `- [x] done`. Highlights: `==text==`. Comments: `%% hidden %%`.
- Block id for references: append ` ^my-id` to a paragraph.
- Math: `$inline$`, `$$block$$`. Mermaid in ```mermaid fences.

## Style
- Keep one idea per note when creating new notes; title = the idea, in plain words.
- Match the vault's existing conventions (look at a few sibling notes) over these defaults.
