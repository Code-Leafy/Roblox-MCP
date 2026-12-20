# Attribution — saveinstance serializer (MIT reuse only)

This file lists every third-party component **actually used** by the built-in
pure-Luau saveinstance serializer in `roblox/loader.lua` (frozen design
`serializer-design.md` §8, decision D12). One entry per reuse. No other
external code or data is included in the serializer.

## 1. rojo-rbx/rbx-dom

- **Repository:** https://github.com/rojo-rbx/rbx-dom
- **Pinned commit:** `9b2a1d286a23f997e2f106b66132842b02408275`
  (short SHA `9b2a1d2` per design §8.2; full SHA resolved via the GitHub API
  at implementation time, 2026-12-20)
- **SPDX identifier:** `MIT`
- **Copyright notice (verbatim from `LICENSE.txt` at the pinned commit):**

  ```
  Copyright (c) 2018-2025 The Rojo Developers
  ```

- **Licence:** MIT licence text at
  https://github.com/rojo-rbx/rbx-dom/blob/9b2a1d286a23f997e2f106b66132842b02408275/LICENSE.txt
  (permission is hereby granted, free of charge, to any person obtaining a
  copy of this software and associated documentation files, to deal in the
  Software without restriction, subject to including the above copyright
  notice and this permission notice in all copies or substantial portions
  of the Software; the Software is provided "as is", without warranty of
  any kind).
- **Files used:**
  - `docs/binary.md` — normative binary format specification facts used to
    implement the writer clean-room in Luau: 32-byte header layout, chunk
    framing (name / compressed-length / uncompressed-length / reserved),
    `INST`/`PROP`/`PRNT`/`END` chunk layouts, the data-type table and type
    IDs, integer transformation, byte interleaving, the Roblox float
    format, accumulated-referent encoding, and depth-first post-order
    `PRNT` ordering. No text was copied; the Luau implementation is
    original code written against these facts.
  - `docs/xml.md` — XML format facts for the diagnostic `.rbxlx`/`.rbxmx`
    mode: `<roblox version="4">` root, `<Item>` nesting/referents,
    per-type property element names/shapes, shared-string encoding.
  - `rbx_dom_lua/src/database.json` — **generation input** for the compact
    property database subset embedded in `roblox/loader.lua` (the
    `SI_DB` generated chunk, 52,495 bytes measured at generation time:
    482 classes, 1,229 own-property rows, Tier 0/1 classes + services +
    their ancestors; serializable members selected by the DB's
    `Serializes`/`SerializesAs` serialization kinds, superclass chains
    merged at load, unsupported types omitted and counted at runtime).
  - `patches/*.yml` — generation overrides already incorporated into the
    pinned `database.json` (verified against `parts.yml`, `instance.yml`,
    and `object.yml` at the pinned commit, e.g. `BasePart.Color`
    serialization kinds, `Part.Shape` → `shape`, `Archivable` →
    `archivable`); used as generation input / fixture expectations only.
- **Functions/code taken:** none. No source code from rbx-dom is included;
  the database subset is generated data (names, type IDs, serial names,
  superclass/service flags) derived from the MIT data files above, and the
  serializer code is an independent clean-room implementation.

## Clean-room statement

No AGPL-3.0 code from the UniversalSynSaveInstance lineage is included in
this project; serializer ideas were implemented clean-room from the MIT
specifications above. The genuinely AGPL-3.0(-only) §7(b) saveinstance
implementations named in `github-survey.md` (the USSI family and its forks)
contributed no source text, comments, descriptor tables, or data files to
this implementation — only publicly documented format facts, re-derived
from the MIT specification (`docs/binary.md`) and the MIT database above.
Unlicensed sources (`MaximumADHD/Roblox-Client-Tracker` dumps,
`rbxlx/SomeHub`) were not vendored or fetched at runtime or generation
time. Other MIT projects listed in design §8.2 for possible reference
(`Dekkonot/rbx-binary-format`, `MaximumADHD/Roblox-File-Format`,
`tapple/pyrxbm`, `Anaminus/rbxmk`, `rojo-rbx/remodel`,
`Dekkonot/rbx-instance-serializer`, `twepro823-beep/D.E-save`) were **not
used** by this implementation and therefore have no entry here; if a future
change uses any of them, an entry with its pinned commit, SPDX identifier,
and verbatim copyright line must be added before the code lands.
