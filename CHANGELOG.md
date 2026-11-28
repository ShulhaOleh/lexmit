# Changelog

All notable changes to lexmit are documented in this file. Each version's section becomes its
GitHub Release notes, so entries are written for someone upgrading.

## Unreleased

### Added

- Added lexmit init, which checks a repository and writes the config, the README markers and, with --github, a workflow.
- Added a reusable verify workflow that checks pull requests with the pinned lexmit.

### Changed

- The status table is optional. Leave out readme and statusAssetDir, and the bot writes only markers and credits.
- translationGuide is optional, and without it the status table has no guide link.
- The bot writes the legend images, and the package no longer ships them. If you copied them by hand, nothing changes.

### Fixed

- Fixed history reading JSON files in folders below localeDir as languages.
- Fixed local presentation commands failing before the bot had written credits.
- Fixed the bot failing when the credits file's folder did not exist.

## 0.2.0

### Breaking

- The status workflow installs the exact version pinned in package.json instead of taking a lexmit-version input.

### Added

- Added localeNativeName and localeEnglishName to the runtime.
- Added a maintainers setting for a maintainer's other accounts.
- Added the baseline commit to verify and status output.

### Changed

- historyBaseline is now optional and defaults to the commit that added the config.
- Region tags are now named by script, so zh-CN reads Simplified Chinese.
- Translator credits no longer count values copied from English.

### Fixed

- Fixed missing coverage bars when the terminal reports no width.
- Fixed contributors failing on history from before adopting lexmit.

### Security

- The status workflow pins its actions to exact commits.

## 0.1.0

- First release, extracted from Modrex.
