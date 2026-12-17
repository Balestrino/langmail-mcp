# [3.1.0](https://github.com/langmail/langmail-mcp/compare/v3.0.0...v3.1.0) (2026-12-17)

### Bug Fixes

* **booking:** ask before a public booking page at Everything too ([#225](https://github.com/langmail/langmail-mcp/issues/225)) ([fa45901](https://github.com/langmail/langmail-mcp/commit/fa4590161454b90f1ee4d5aa58ba68cb98d1ccde)), closes [#206](https://github.com/langmail/langmail-mcp/issues/206)

### Features

* **calendar:** answer single occurrences of a repeating invitation ([#226](https://github.com/langmail/langmail-mcp/issues/226)) ([ce020a9](https://github.com/langmail/langmail-mcp/commit/ce020a997fa800588801bd4c191cddf8fefc3888)), closes [#221](https://github.com/langmail/langmail-mcp/issues/221)

# [3.0.0](https://github.com/langmail/langmail-mcp/compare/v2.1.0...v3.0.0) (2026-12-16)

### Bug Fixes

* **auth:** name Better Auth's issuer as the authorization server ([#220](https://github.com/langmail/langmail-mcp/issues/220)) ([e17cdcb](https://github.com/langmail/langmail-mcp/commit/e17cdcbe3ee93a0d90c5e25b7fc00ebe6d7977ac)), closes [langmail/platform#1707](https://github.com/langmail/platform/issues/1707)

### BREAKING CHANGES

* **auth:** /.well-known/oauth-authorization-server on the MCP server
  answers 404. Clients find the authorization server through
  /.well-known/oauth-protected-resource (RFC 9728), as the MCP spec has
  required since 2025-06-18.

# [2.1.0](https://github.com/langmail/langmail-mcp/compare/v2.0.0...v2.1.0) (2026-12-16)

### Features

* **booking:** agents set where a booked meeting happens and what the page asks ([#218](https://github.com/langmail/langmail-mcp/issues/218)) ([6ffccba](https://github.com/langmail/langmail-mcp/commit/6ffccbaa565ca164e5e30b1411c6a7735e541877)), closes [#189](https://github.com/langmail/langmail-mcp/issues/189)

# [2.0.0](https://github.com/langmail/langmail-mcp/compare/v1.5.0...v2.0.0) (2026-12-16)

### Features

* **self-hosted:** send the app password only over TLS, with ML-KEM where the runtime has it ([#217](https://github.com/langmail/langmail-mcp/issues/217)) ([073444e](https://github.com/langmail/langmail-mcp/commit/073444efd6edbd3a2e3027a3de5eecff8b79561e)), closes [#186](https://github.com/langmail/langmail-mcp/issues/186)

### BREAKING CHANGES

* **self-hosted:** the package now needs Node 22.20 or later, or 24.5 or
  later (not 23), or Bun 1.4.1 or later; and an http:// STALWART_URL on a
  host other than loopback stops the start unless
  STALWART_ALLOW_INSECURE_HTTP=1 or --allow-insecure-http is set.

# [1.5.0](https://github.com/langmail/langmail-mcp/compare/v1.4.0...v1.5.0) (2026-12-16)

### Features

* **tasks:** move a repeating task's last occurrence, past its end, and between dates and times ([#214](https://github.com/langmail/langmail-mcp/issues/214)) ([a980912](https://github.com/langmail/langmail-mcp/commit/a980912efb57939587047f158398581621bcc54e)), closes [#202](https://github.com/langmail/langmail-mcp/issues/202) [#202](https://github.com/langmail/langmail-mcp/issues/202)

# [1.4.0](https://github.com/langmail/langmail-mcp/compare/v1.3.0...v1.4.0) (2026-12-16)

### Bug Fixes

* **tasks:** list tasks Stalwart stores without an .ics name ([#212](https://github.com/langmail/langmail-mcp/issues/212)) ([6b88d00](https://github.com/langmail/langmail-mcp/commit/6b88d0000256de3d37630ba354171c516f54d89b)), closes [#180](https://github.com/langmail/langmail-mcp/issues/180)

### Features

* **booking:** agents move bookings and ask bookers for another time ([#210](https://github.com/langmail/langmail-mcp/issues/210)) ([c6c9169](https://github.com/langmail/langmail-mcp/commit/c6c91694f441e3d1e6df63fd3deee81248c8d21c)), closes [#172](https://github.com/langmail/langmail-mcp/issues/172)
* **self-hosted:** previews without links show the email's images ([#211](https://github.com/langmail/langmail-mcp/issues/211)) ([c0ca17f](https://github.com/langmail/langmail-mcp/commit/c0ca17f1e743b1758a7482a458e63cd7cb41c0da)), closes [#196](https://github.com/langmail/langmail-mcp/issues/196)

# [1.3.0](https://github.com/langmail/langmail-mcp/compare/v1.2.0...v1.3.0) (2026-12-16)

### Features

* **booking:** agents change booking pages and the weekly hours behind them ([#208](https://github.com/langmail/langmail-mcp/issues/208)) ([6f5d764](https://github.com/langmail/langmail-mcp/commit/6f5d764e1f14258b1c569c8c06600bca88d8f4d4)), closes [#188](https://github.com/langmail/langmail-mcp/issues/188)

# [1.2.0](https://github.com/langmail/langmail-mcp/compare/v1.1.0...v1.2.0) (2026-12-15)

### Features

* **self-hosted:** save downloads into a folder shared with the server ([#205](https://github.com/langmail/langmail-mcp/issues/205)) ([b76df9b](https://github.com/langmail/langmail-mcp/commit/b76df9bf5ef8527e5c7446591a26ff28dea8a10b)), closes [#195](https://github.com/langmail/langmail-mcp/issues/195)

# [1.1.0](https://github.com/langmail/langmail-mcp/compare/v1.0.0...v1.1.0) (2026-12-15)

### Features

* **booking:** agents create and delete booking pages ([#204](https://github.com/langmail/langmail-mcp/issues/204)) ([2e67776](https://github.com/langmail/langmail-mcp/commit/2e677765c4d2f2482ab4ec4ab2ab761d7d987ad3)), closes [#187](https://github.com/langmail/langmail-mcp/issues/187)

# [1.0.0](https://github.com/langmail/langmail-mcp/compare/v0.22.1...v1.0.0) (2026-12-15)

### Bug Fixes

* load remote images in previews when the server runs under Node ([#201](https://github.com/langmail/langmail-mcp/issues/201)) ([f3d6972](https://github.com/langmail/langmail-mcp/commit/f3d6972fc758508d6953437f62ef27787341bf1e)), closes [#194](https://github.com/langmail/langmail-mcp/issues/194)

### Features

* **update_task:** move the due date of any repeating task ([#203](https://github.com/langmail/langmail-mcp/issues/203)) ([bda9f77](https://github.com/langmail/langmail-mcp/commit/bda9f77e7b356bf5e156e4fb8606543a8e3ae44a)), closes [#126](https://github.com/langmail/langmail-mcp/issues/126)

### BREAKING CHANGES

* **update_task:** changing the due date of a repeating task now needs
  occurrences ("this" or "this-and-following"), also for a plain series
  that moved as a whole before.

## [0.22.1](https://github.com/langmail/langmail-mcp/compare/v0.22.0...v0.22.1) (2026-12-15)

### Bug Fixes

* **deps:** bump langmail to 0.16.0 so the hosted image boots ([#178](https://github.com/langmail/langmail-mcp/issues/178)) ([d35dde1](https://github.com/langmail/langmail-mcp/commit/d35dde1cbadbfd1e82aefd8386a587399f5319cc)), closes [langmail/platform#1675](https://github.com/langmail/platform/issues/1675)

# [0.22.0](https://github.com/langmail/langmail-mcp/compare/v0.21.0...v0.22.0) (2026-12-15)

### Bug Fixes

* build the package bin in `bun run build` ([#193](https://github.com/langmail/langmail-mcp/issues/193)) ([09c63e3](https://github.com/langmail/langmail-mcp/commit/09c63e3b9f40a44b4a7661c53ecf3fedad61bf5d)), closes [#78](https://github.com/langmail/langmail-mcp/issues/78)

### Features

* **booking:** approve, decline or cancel bookings ([#183](https://github.com/langmail/langmail-mcp/issues/183)) ([a3a36f0](https://github.com/langmail/langmail-mcp/commit/a3a36f03870f8287ef865c04ed05c84701ee97a3)), closes [#171](https://github.com/langmail/langmail-mcp/issues/171)

# [0.21.0](https://github.com/langmail/langmail-mcp/compare/v0.20.2...v0.21.0) (2026-12-15)

### Features

* **booking:** list booking pages and bookings ([#181](https://github.com/langmail/langmail-mcp/issues/181)) ([b11e241](https://github.com/langmail/langmail-mcp/commit/b11e241eb435f2ce1d228681c5a631be8ece7e8b)), closes [#170](https://github.com/langmail/langmail-mcp/issues/170)

## [0.20.2](https://github.com/langmail/langmail-mcp/compare/v0.20.1...v0.20.2) (2026-12-14)


### Bug Fixes

* **attachments:** free a stalled upload's budget share after a deadline ([#165](https://github.com/langmail/langmail-mcp/issues/165)) ([469e7a2](https://github.com/langmail/langmail-mcp/commit/469e7a25b920b033f6154dc36cfd3257ffba6731)), closes [#155](https://github.com/langmail/langmail-mcp/issues/155)
* **deps:** bump the bun-minor-and-patch group with 6 updates ([#167](https://github.com/langmail/langmail-mcp/issues/167)) ([4f70f25](https://github.com/langmail/langmail-mcp/commit/4f70f2510661789ba2fb71190a79b2b3d5254803))

## [0.20.1](https://github.com/langmail/langmail-mcp/compare/v0.20.0...v0.20.1) (2026-12-10)


### Bug Fixes

* **drafts:** check the draft before replaying a create_draft idempotencyKey ([#158](https://github.com/langmail/langmail-mcp/issues/158)) ([b08e580](https://github.com/langmail/langmail-mcp/commit/b08e5804aededaf0c12a3be438454d198f7c453f))
* **files:** cap pending delete codes per user, not across users ([#154](https://github.com/langmail/langmail-mcp/issues/154)) ([e75fcf3](https://github.com/langmail/langmail-mcp/commit/e75fcf345baf9a97f5a9bcae26d6aa891886f51c)), closes [#144](https://github.com/langmail/langmail-mcp/issues/144)
* **uploads:** bound the memory upload bodies hold at once ([#156](https://github.com/langmail/langmail-mcp/issues/156)) ([eb8d83c](https://github.com/langmail/langmail-mcp/commit/eb8d83c62c68510550d349f3ea1512744c040d7c)), closes [#142](https://github.com/langmail/langmail-mcp/issues/142)

# [0.20.0](https://github.com/langmail/langmail-mcp/compare/v0.19.0...v0.20.0) (2026-12-09)


### Features

* **files:** save email attachments to the user's files and attach stored files to drafts ([#147](https://github.com/langmail/langmail-mcp/issues/147)) ([2ad0e49](https://github.com/langmail/langmail-mcp/commit/2ad0e498044c8c4e20c1482d6c313404f8b7f465)), closes [#124](https://github.com/langmail/langmail-mcp/issues/124)

# [0.19.0](https://github.com/langmail/langmail-mcp/compare/v0.18.0...v0.19.0) (2026-12-09)


### Features

* **files:** move, copy, rename and delete files in the user’s file storage ([#145](https://github.com/langmail/langmail-mcp/issues/145)) ([df02756](https://github.com/langmail/langmail-mcp/commit/df027565eaea0b8bd3f2e014e81e305e72553ce0)), closes [#123](https://github.com/langmail/langmail-mcp/issues/123)

# [0.18.0](https://github.com/langmail/langmail-mcp/compare/v0.17.1...v0.18.0) (2026-12-09)


### Features

* **files:** save, upload and replace files and create folders in the user's file storage ([#143](https://github.com/langmail/langmail-mcp/issues/143)) ([ae06557](https://github.com/langmail/langmail-mcp/commit/ae06557e7a7fb0fb5387bd758cef3799e500fc05)), closes [#122](https://github.com/langmail/langmail-mcp/issues/122)

## [0.17.1](https://github.com/langmail/langmail-mcp/compare/v0.17.0...v0.17.1) (2026-12-09)


### Bug Fixes

* **tools:** tell an agent removing addresses without a domain that there is nothing to remove ([#139](https://github.com/langmail/langmail-mcp/issues/139)) ([3c09125](https://github.com/langmail/langmail-mcp/commit/3c091250991f72c74947a99c030db83ae37989ef)), closes [#138](https://github.com/langmail/langmail-mcp/issues/138)

# [0.17.0](https://github.com/langmail/langmail-mcp/compare/v0.16.0...v0.17.0) (2026-12-09)


### Features

* **files:** find, list, read and download the files in the user's file storage ([#135](https://github.com/langmail/langmail-mcp/issues/135)) ([e205643](https://github.com/langmail/langmail-mcp/commit/e205643047267cc9f7e0d886d864478dc7288f40)), closes [#121](https://github.com/langmail/langmail-mcp/issues/121)

# [0.16.0](https://github.com/langmail/langmail-mcp/compare/v0.15.1...v0.16.0) (2026-12-09)


### Features

* **tools:** let an agent set up the user's own domain and send from it ([#137](https://github.com/langmail/langmail-mcp/issues/137)) ([d5f97ee](https://github.com/langmail/langmail-mcp/commit/d5f97ee8ace129ee13e9a26cc3258c58083ec0d8)), closes [langmail/platform#1622](https://github.com/langmail/platform/issues/1622)

## [0.15.1](https://github.com/langmail/langmail-mcp/compare/v0.15.0...v0.15.1) (2026-12-09)


### Bug Fixes

* **downloads:** replace typographic single quotes in suggested file names ([#133](https://github.com/langmail/langmail-mcp/issues/133)) ([dd9c24f](https://github.com/langmail/langmail-mcp/commit/dd9c24f1899f173ab6d31aede59fbf58a00fe6c2))
* **self-hosted:** name unset credentials in the example-URL stderr notice ([#131](https://github.com/langmail/langmail-mcp/issues/131)) ([c92e9c1](https://github.com/langmail/langmail-mcp/commit/c92e9c1c150ae48250603ba0ddbea06e69496ce1)), closes [#115](https://github.com/langmail/langmail-mcp/issues/115)


### Performance Improvements

* **caldav:** decide weekly week-number rules that never occur in milliseconds ([#136](https://github.com/langmail/langmail-mcp/issues/136)) ([42466af](https://github.com/langmail/langmail-mcp/commit/42466aff1280a9698ecf5d8501cb7692d05658aa)), closes [#118](https://github.com/langmail/langmail-mcp/issues/118)

# [0.15.0](https://github.com/langmail/langmail-mcp/compare/v0.14.0...v0.15.0) (2026-12-08)


### Features

* **tasks:** change a task's title, due date, notes, priority, alert or list with update_task ([#127](https://github.com/langmail/langmail-mcp/issues/127)) ([9ccb3cc](https://github.com/langmail/langmail-mcp/commit/9ccb3ccfc9fa8773e975f667ab31e55cdf6a5cff)), closes [#91](https://github.com/langmail/langmail-mcp/issues/91)

# [0.14.0](https://github.com/langmail/langmail-mcp/compare/v0.13.0...v0.14.0) (2026-12-08)


### Features

* **tasks:** tick off tasks or reopen them with complete_tasks ([#120](https://github.com/langmail/langmail-mcp/issues/120)) ([e4eda4a](https://github.com/langmail/langmail-mcp/commit/e4eda4a36ace6917d41cdbdcee3a192820aa5448)), closes [#90](https://github.com/langmail/langmail-mcp/issues/90)

# [0.13.0](https://github.com/langmail/langmail-mcp/compare/v0.12.0...v0.13.0) (2026-12-08)


### Bug Fixes

* **deps:** run on Bun 1.4.5 ([#111](https://github.com/langmail/langmail-mcp/issues/111)) ([dfb1349](https://github.com/langmail/langmail-mcp/commit/dfb134933796a13a47a22f81bb1d428bb27f804e))
* license langmail-mcp under MIT OR Apache-2.0 ([#112](https://github.com/langmail/langmail-mcp/issues/112)) ([c46d2c9](https://github.com/langmail/langmail-mcp/commit/c46d2c9631a53b3f406d946b6d73eb87ff24f04b))


### Features

* **tasks:** add a task, also from an email, with create_task ([#110](https://github.com/langmail/langmail-mcp/issues/110)) ([dae6ddd](https://github.com/langmail/langmail-mcp/commit/dae6ddd852420705854783f0af2b042cf453b20c))

# [0.12.0](https://github.com/langmail/langmail-mcp/compare/v0.11.0...v0.12.0) (2026-12-08)


### Bug Fixes

* **calendar:** list a series whose repeat rule never occurs at once ([#119](https://github.com/langmail/langmail-mcp/issues/119)) ([5c7c141](https://github.com/langmail/langmail-mcp/commit/5c7c14114d20fcb42ed4ce40e591570639d270c2)), closes [#105](https://github.com/langmail/langmail-mcp/issues/105)
* **self-hosted:** tell the agent to replace an example STALWART_URL ([#116](https://github.com/langmail/langmail-mcp/issues/116)) ([9d42e0e](https://github.com/langmail/langmail-mcp/commit/9d42e0e6a9c30c23283d7da5c4ce790976d0ab98)), closes [#101](https://github.com/langmail/langmail-mcp/issues/101)


### Features

* **tasks:** rename and recolor task lists with update_task_list ([#117](https://github.com/langmail/langmail-mcp/issues/117)) ([2c8b05d](https://github.com/langmail/langmail-mcp/commit/2c8b05d776bad3e108aa28a59ecc4f49c9d6ec03)), closes [#88](https://github.com/langmail/langmail-mcp/issues/88) [#106](https://github.com/langmail/langmail-mcp/issues/106)

# [0.11.0](https://github.com/langmail/langmail-mcp/compare/v0.10.2...v0.11.0) (2026-12-07)


### Features

* **tasks:** list the user's tasks from every task list with list_tasks ([#107](https://github.com/langmail/langmail-mcp/issues/107)) ([85a2f35](https://github.com/langmail/langmail-mcp/commit/85a2f35369ac17f70ca5026c1c1245746f0f32e9)), closes [#88](https://github.com/langmail/langmail-mcp/issues/88)

## [0.10.2](https://github.com/langmail/langmail-mcp/compare/v0.10.1...v0.10.2) (2026-12-07)


### Bug Fixes

* **self-hosted:** list tools when STALWART_URL is an example domain ([#102](https://github.com/langmail/langmail-mcp/issues/102)) ([ee8b261](https://github.com/langmail/langmail-mcp/commit/ee8b26112e2a7362e34c82014d4f21395337fe46)), closes [#99](https://github.com/langmail/langmail-mcp/issues/99)

## [0.10.1](https://github.com/langmail/langmail-mcp/compare/v0.10.0...v0.10.1) (2026-12-07)


### Bug Fixes

* **rules:** keep mail rules running next to Stalwart's managed script ([#98](https://github.com/langmail/langmail-mcp/issues/98)) ([76567ed](https://github.com/langmail/langmail-mcp/commit/76567ed436f528d92040cc4d0e54e6cf0addd1ca)), closes [langmail/platform#1519](https://github.com/langmail/platform/issues/1519)

# [0.10.0](https://github.com/langmail/langmail-mcp/compare/v0.9.2...v0.10.0) (2026-12-07)


### Features

* **self-hosted:** an image the Docker MCP Catalog builds ([#96](https://github.com/langmail/langmail-mcp/issues/96)) ([83aced9](https://github.com/langmail/langmail-mcp/commit/83aced9c697ff20329fe59622be686b0392a81d1)), closes [#77](https://github.com/langmail/langmail-mcp/issues/77)

## [0.9.2](https://github.com/langmail/langmail-mcp/compare/v0.9.1...v0.9.2) (2026-12-07)


### Bug Fixes

* **deps:** bump the bun-minor-and-patch group with 5 updates ([#93](https://github.com/langmail/langmail-mcp/issues/93)) ([5bd5bda](https://github.com/langmail/langmail-mcp/commit/5bd5bdab48aadaafd07bd89d283fcb3eca050521))

## [0.9.1](https://github.com/langmail/langmail-mcp/compare/v0.9.0...v0.9.1) (2026-12-07)


### Bug Fixes

* **tools:** tell agents what each tool returns, where ids come from, and that rules can trash mail ([#84](https://github.com/langmail/langmail-mcp/issues/84)) ([013bbdf](https://github.com/langmail/langmail-mcp/commit/013bbdf5e1df7290ba9e14cd10de1592aa64c2e7)), closes [#74](https://github.com/langmail/langmail-mcp/issues/74)

# [0.9.0](https://github.com/langmail/langmail-mcp/compare/v0.8.0...v0.9.0) (2026-12-04)


### Features

* **registry:** carry the MCP Registry entry in server.json ([#80](https://github.com/langmail/langmail-mcp/issues/80)) ([4ef6e7a](https://github.com/langmail/langmail-mcp/commit/4ef6e7ae4e8ba151cf3b4a86c26550b973b058b8)), closes [#72](https://github.com/langmail/langmail-mcp/issues/72) [#82](https://github.com/langmail/langmail-mcp/issues/82)

# [0.8.0](https://github.com/langmail/langmail-mcp/compare/v0.7.4...v0.8.0) (2026-12-04)


### Features

* **self-hosted:** list the tools when no account is configured ([#82](https://github.com/langmail/langmail-mcp/issues/82)) ([20cfc20](https://github.com/langmail/langmail-mcp/commit/20cfc2017e18a5c303cee1e68122affe2911c7f5)), closes [#73](https://github.com/langmail/langmail-mcp/issues/73)

## [0.7.4](https://github.com/langmail/langmail-mcp/compare/v0.7.3...v0.7.4) (2026-12-02)


### Bug Fixes

* **auth:** answer 503 when auth cannot check a token, and read auth's readiness ([#57](https://github.com/langmail/langmail-mcp/issues/57)) ([2d25872](https://github.com/langmail/langmail-mcp/commit/2d2587218c2c016ad86c67552a8aab7a5d6b8ac0)), closes [langmail/platform#1570](https://github.com/langmail/platform/issues/1570)

## [0.7.3](https://github.com/langmail/langmail-mcp/compare/v0.7.2...v0.7.3) (2026-12-02)


### Bug Fixes

* **calendar:** write Morocco's VTIMEZONE as +00 again ([#56](https://github.com/langmail/langmail-mcp/issues/56)) ([dba23be](https://github.com/langmail/langmail-mcp/commit/dba23be66d2b7edfadc377bb92d1356be01bd7d3))

## [0.7.2](https://github.com/langmail/langmail-mcp/compare/v0.7.1...v0.7.2) (2026-12-02)


### Bug Fixes

* **calendar:** keep Cuba on -04 through winter 2026/27 in written VTIMEZONEs ([#54](https://github.com/langmail/langmail-mcp/issues/54)) ([340be4c](https://github.com/langmail/langmail-mcp/commit/340be4ceecbaddf5ebe79616cbe48e47e209d6e3)), closes [langmail/platform#1376](https://github.com/langmail/platform/issues/1376)

## [0.7.1](https://github.com/langmail/langmail-mcp/compare/v0.7.0...v0.7.1) (2026-12-01)


### Bug Fixes

* **deps:** bump the bun-minor-and-patch group across 1 directory with 4 updates ([#46](https://github.com/langmail/langmail-mcp/issues/46)) ([65484a0](https://github.com/langmail/langmail-mcp/commit/65484a023cc741754dc83ff5c44d4697f4bf2f95))

# [0.7.0](https://github.com/langmail/langmail-mcp/compare/v0.6.0...v0.7.0) (2026-11-27)


### Features

* **auth:** run each hosted agent at the access level Langmail has for it ([#41](https://github.com/langmail/langmail-mcp/issues/41)) ([a34f910](https://github.com/langmail/langmail-mcp/commit/a34f910204294fdbb5b714a85357c518bb993da1)), closes [langmail/platform#1452](https://github.com/langmail/platform/issues/1452)

# [0.6.0](https://github.com/langmail/langmail-mcp/compare/v0.5.0...v0.6.0) (2026-11-26)


### Features

* **self-hosted:** start at Read only, Change never send or Everything with --access ([#34](https://github.com/langmail/langmail-mcp/issues/34)) ([64c4b0c](https://github.com/langmail/langmail-mcp/commit/64c4b0c35c6af4c8080c633131aceba9ce754122)), closes [langmail/platform#1450](https://github.com/langmail/platform/issues/1450)

# [0.5.0](https://github.com/langmail/langmail-mcp/compare/v0.4.0...v0.5.0) (2026-11-26)


### Features

* **access:** at Change, never send, manage personal events and mail rules without forwarding ([#32](https://github.com/langmail/langmail-mcp/issues/32)) ([e701096](https://github.com/langmail/langmail-mcp/commit/e70109684e5ba2628965ee38cd6d421733b7cd7d)), closes [langmail/platform#1449](https://github.com/langmail/platform/issues/1449)

# [0.4.0](https://github.com/langmail/langmail-mcp/compare/v0.3.0...v0.4.0) (2026-11-26)


### Features

* **share_calendar:** email the link to the person when given their address ([#12](https://github.com/langmail/langmail-mcp/issues/12)) ([37a5997](https://github.com/langmail/langmail-mcp/commit/37a5997458d4162be37c758f028531ebb2b248d4)), closes [langmail/platform#1405](https://github.com/langmail/platform/issues/1405)

# [0.3.0](https://github.com/langmail/langmail-mcp/compare/v0.2.2...v0.3.0) (2026-11-26)


### Features

* **access:** offer an agent only the tools its access level allows ([#28](https://github.com/langmail/langmail-mcp/issues/28)) ([9982348](https://github.com/langmail/langmail-mcp/commit/998234844d8c70281d7ed8db39d15c7a47d8e14c)), closes [langmail/platform#1448](https://github.com/langmail/platform/issues/1448)

## [0.2.2](https://github.com/langmail/langmail-mcp/compare/v0.2.1...v0.2.2) (2026-11-25)


### Bug Fixes

* report the released version in serverInfo ([#19](https://github.com/langmail/langmail-mcp/issues/19)) ([ab4eeb7](https://github.com/langmail/langmail-mcp/commit/ab4eeb7f8710720363a14b0c1672d01a561fcb48)), closes [langmail/platform#1442](https://github.com/langmail/platform/issues/1442)

## [0.2.1](https://github.com/langmail/langmail-mcp/compare/v0.2.0...v0.2.1) (2026-11-25)


### Bug Fixes

* **tools:** archive takes mail out of Junk and Trash, and every message names its folders ([#11](https://github.com/langmail/langmail-mcp/issues/11)) ([535e870](https://github.com/langmail/langmail-mcp/commit/535e87095c36c2c4f2aa9563235f76b645b35c9c)), closes [langmail/platform#1403](https://github.com/langmail/platform/issues/1403)

# [0.2.0](https://github.com/langmail/langmail-mcp/compare/v0.1.1...v0.2.0) (2026-11-19)


### Bug Fixes

* **logger:** write the dev log to LOG_DIR or this repository's logs/ ([138d377](https://github.com/langmail/langmail-mcp/commit/138d377c55483f46d7679fc6bfc8dc8920966a03))


### Features

* publish langmail-mcp to npm, released by semantic-release ([3a09b73](https://github.com/langmail/langmail-mcp/commit/3a09b73306fe6acb9e6988c2d56b17dc4b3800ea))
