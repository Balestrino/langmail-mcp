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
