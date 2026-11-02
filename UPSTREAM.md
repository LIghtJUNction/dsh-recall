# Upstream provenance

Source: [packages/pi-recall](https://github.com/narumiruna/pi-extensions/tree/a0e0079303415a1eb0eb58f68538a593c58182e5/packages/pi-recall)
Reviewed commit: `a0e0079303415a1eb0eb58f68538a593c58182e5`
License: MIT; copyright (c) 2026 narumiruna.

Actual source files reviewed before implementing the DSH tools:

- [src/recall.ts](https://github.com/narumiruna/pi-extensions/blob/a0e0079303415a1eb0eb58f68538a593c58182e5/packages/pi-recall/src/recall.ts)
- [src/store.ts](https://github.com/narumiruna/pi-extensions/blob/a0e0079303415a1eb0eb58f68538a593c58182e5/packages/pi-recall/src/store.ts)

The source and license were retrieved using the GitHub contents API at the pinned commit. This is an independent implementation based on those behaviors, not a runtime adapter. See NOTICE for full upstream attribution and MIT terms.

## Migration differences

- Upstream selects user/assistant messages from a Pi session branch, stores them in a global JSONL store with locking, and exposes picker/menu flows.
- This first DSH version accepts explicit excerpt text and role through `recall_save`, performs literal project-local `recall_search`, and requires the record revision for `recall_delete`.
- It does not crawl sessions or duplicate DSH session-search. Optional session IDs are attribution supplied by the caller, not verified proof of origin. No automatic capture or prompt injection is installed.
- Storage is project-local JSON with private creation modes, exclusive fail-fast writer locks and atomic replacement. Busy writers must retry; crashed locks are not automatically stolen. The Pi JSONL format and global store are not compatible.

All filesystem access uses host-local Node APIs. Neither upstream Pi execution-world semantics nor DSH remote/sandbox filesystem support is claimed.
