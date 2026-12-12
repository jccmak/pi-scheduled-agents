---
name: vault-navigator
description: Answer questions from the user's notes by navigating the Obsidian vault — find relevant notes, follow links and backlinks, and cite sources as wikilinks. Use for "what do my notes say about…", "where did I write…", "summarize my notes on…".
---

# Navigating the vault to answer questions

1. **Start from what the user is looking at.** `obsidian_context` gives the active note and selection.
2. **Locate candidates.**
   - `obsidian_search` for titles, aliases, headings, `#tags`, `key:value` properties.
   - `rg -i "<terms>" --type md` (or grep) for full-text matches inside notes.
3. **Expand through the graph.** `obsidian_links` on the best hits; follow backlinks and outgoing links one or two hops when they look relevant. Notes that link to many hits are often hubs/MOCs — read those.
4. **Read before answering.** Open the actual notes (read tool); don't answer from titles alone.
5. **Answer with citations.** Reference sources as `[[Note name]]` (or `[[Note#Heading]]`) so the user can click through. Distinguish what the notes say from your own additions.
6. If nothing relevant exists, say so plainly and suggest where a new note could go.

Keep reading proportional: on a local model with limited context, prefer a few well-chosen notes over dumping many files.
