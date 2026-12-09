# Changelog

All notable changes to lexmit are documented in this file. Each version's section becomes its
GitHub Release notes, so entries are written for someone upgrading.

## Unreleased

### Changed

- lexmit is now published as @lexmit/lexmit from lexmit/lexmit. Versions up to 0.4.0 stay on
  npm as @shulha/lexmit. To upgrade, replace the dependency with an exact @lexmit/lexmit pin,
  import from @lexmit/lexmit/runtime, and call the workflows as lexmit/lexmit/...@v0.5.0.
- lexmit init names @lexmit/lexmit and says when a package.json still lists @shulha/lexmit.

### Added

- Added lexmit status --json for translation coverage figures.

### Fixed

- Fixed a crash when the reader closes the output pipe early.

### Contributors

Thank you to everyone who contributed to this release: [@ShevRuslan1](https://github.com/ShevRuslan1), [@ShulhaOleh](https://github.com/ShulhaOleh)

## 0.4.0

### Added

- Added an optional locale argument to limit lexmit sync to one language.
- Added accepted.list, accepted.validate and accepted.save for edits in serve.
- Added verbatim placeholder tokens to translate.list and review.list.
- Added placeholderTokens to the runtime.
- Added lexmit --version and serve info for package version and methods.
- Added pairs to review.list and accepted.list for singular/plural keys.

### Changed

- Match English braces or check/verify now fail and runtime uses English.
- lexmit review shows lexmit sync \<locale> in its marker commit prompt.

### Fixed

- Fixed verify --synchronized accepting dotted/nested key mismatches.
- Fixed check and verify hiding duplicate keys on replay value errors.
- Fixed serve reviews to return locale-invalid for bad target JSON or duplicate keys.
- Fixed stale/orphaned scaffolds blocking missing/translate/translate.list.
- Fixed check suggesting translation for scaffolds on deleted English keys.

### Security

- lexmit rejects symlinked locale files and folders in the worktree.
- On Windows, lexmit runs git.exe from fully qualified PATH entries.

## 0.3.0

### Breaking

- The package no longer ships the legend images, because the bot now writes them.
- The bot now replaces custom legend images with its own.

### Added

- Added lexmit init to set up a repository.
- Added a reusable workflow that verifies pull requests.
- Added lexmit serve --stdio, a JSON interface for translator apps.

### Changed

- readme and statusAssetDir are now optional, so the status table can be turned off.
- translationGuide is now optional.
- check and verify reject locale files with duplicate keys or dotted/nested clashes.

### Fixed

- Fixed history reading JSON files in folders below localeDir.
- Fixed presentation commands failing before the bot wrote translator credits.
- Fixed the bot failing when the folder for contributorsFile did not exist.
- Fixed the baseline lookup failing under some Git log settings.
- Fixed translate and review losing \_\_proto\_\_ translations and sync failing on them.
- Fixed verify and verify --staged crashing on key pairs like nav and nav.home.
- Fixed verify --synchronized passing when some dotted keys lacked a review marker.
- Fixed review showing the locale path with backslashes on Windows.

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
