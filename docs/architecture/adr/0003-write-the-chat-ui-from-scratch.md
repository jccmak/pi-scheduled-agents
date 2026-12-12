# ADR 0003: Write the chat UI from scratch

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** the author, with Claude

## Context

The plugin needs a chat and settings interface shaped around Pi's RPC flow,
local-model diagnostics, and Obsidian's vault context. Another Obsidian chat
plugin was used as interaction inspiration. Its AGPL-3.0 license made copying
its code unsuitable for this MIT-licensed project. The README acknowledges
that inspiration and states that no code was copied.

## Decision

Implement the chat view, composer, transcript, and settings in this repository.
Keep the interface native to Pi and Obsidian rather than depending on another
plugin's implementation or APIs.

## Consequences

Good:

- The interface can use Pi events and local-model diagnostics directly.
- The plugin has no dependency on another chat plugin.

Bad and follow-up obligations:

- An independent implementation requires its own UI testing. Continue
  exercising the views inside Obsidian, not only through helper tests.
- Keep the README acknowledgement and independence statement accurate.

## Alternatives considered

- **Reuse another plugin's source.** Rejected because the license and
  architecture do not fit this project.
- **Build only a basic message list.** Rejected because chat needs to expose
  model health, context, tool activity, and changes clearly.

## Evidence

- `src/ui/ChatView.ts`, `src/ui/Composer.ts`, `src/ui/Transcript.ts`,
  `src/ui/Setup.ts`.
- [README](../../../README.md), Chat and Acknowledgements sections.
- [LICENSE](../../../LICENSE).
