/** Example agents written by "Create example agents". Plain notes the user edits freely. */

export const EXAMPLE_AGENTS: Record<string, string> = {
	"Inbox organizer.md": `---
description: Files notes from Inbox into the right folders, following my filing rules.
# Any model in your pi config ("provider/model"). Leave it out to use the vault default.
# model: ollama/qwen3:8b
schedule: daily 18:00
exclude: [Journal]
budget: { tool_calls: 60, minutes: 15, retries: 0 }
---
Move each note in Inbox to the folder where it belongs, following [[Filing rules]].
Don't change the notes' content. If you're unsure where a note goes, leave it in Inbox and say why.
`,
	"Filing rules.md": `# Filing rules

The Inbox organizer reads this note. Edit it to match how you organize your vault.

- Shopping, household and errands go to Areas/.
- Notes about an existing project go to Projects/.
- Creative ideas go to Ideas/.
- Never delete anything.
`,
	"Daily summary.md": `---
description: Summarizes today's and this week's notes and makes a to-do list.
schedule: daily 21:00
tools: [search_notes, read_note, create_draft]
output: Reports/{{date}} Daily summary.md
exclude: [Journal, Reports]
budget: { tool_calls: 25, minutes: 10, retries: 1 }
---
Summarize what I wrote today and this week in a few bullet points: one section for today, one for the rest of the week.
To find open tasks, use search_notes with open_tasks: true and changed_since: "this week".
End with a "To do" section listing every open task you found as a Markdown checkbox (- [ ]).
`,
};
