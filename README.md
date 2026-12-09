# lexmit

Translation status for JSON locale files, reconstructed from Git history.

lexmit uses your commits to track each English key in each target language.

| State    | Meaning                                          | How it is stored                       |
| -------- | ------------------------------------------------ | -------------------------------------- |
| Accepted | Translated, and accepted for the current English | the translation                        |
| Review   | A translation exists and needs review            | `? ` before the translation after sync |
| Missing  | Not translated yet                               | absent, or `! ` and the English        |

Developers can change English without editing the other locale files. A bot writes the `!` and
`?` markers, the translator credits, a status table in your README and one status image per
language. It checks that it changed only the files it owns and preserved translated text before
it commits.

## Used by

<p align="center">
  <a href="https://github.com/RefractMC/Refract_MC">
    <img src="https://raw.githubusercontent.com/RefractMC/Refract_MC/main/logo/refract-iris-256.png" alt="Refract" height="96" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/RefractMC/Refract_MC"><strong>Refract</strong></a>, a fast, open-source Minecraft launcher
</p>

<br/>

<p align="center">
  <a href="https://github.com/modrexio/modrex">
    <img src="https://raw.githubusercontent.com/modrexio/modrex/main/assets/icon.png" alt="Modrex" height="96" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/modrexio/modrex"><strong>Modrex</strong></a>, a mod manager that installs game mods without opening the game folder
</p>

## Requirements

- Node.js 22 or newer, or Bun
- A Git repository with full history in CI (`fetch-depth: 0`)
- Locale files as one JSON file per language, named by canonical language tag (`en.json`,
  `de.json`, `zh-CN.json`), with `en.json` as the source. Keys may nest. Every leaf value must
  be a non-empty string.
- LF line endings for the files lexmit writes, if anyone runs lexmit on Windows. `lexmit init`
  prints the `.gitattributes` lines when they are missing

## Install

```sh
npm install --save-dev --save-exact @lexmit/lexmit
```

Versions up to 0.4.0 were published as `@shulha/lexmit` from `ShulhaOleh/lexmit`. They stay
on npm, and the [changelog](CHANGELOG.md) says how to move to `@lexmit/lexmit`.

The command it installs is `lexmit`. Run it with `npx lexmit`, or as `lexmit` inside package.json
scripts.

## Set up

Run `lexmit init` in your repository:

```sh
npx lexmit init --github main
```

It finds the folder holding `en.json`, checks every locale file and writes `lexmit.config.json`,
the README markers and, with `--github <branch>`, a GitHub workflow. The workflow runs `lexmit
verify` on pull requests and the translation status bot on pushes to that branch. If any check
fails, init writes nothing and lists what to fix. It never installs, stages or commits.

The commit that adds the config becomes the history baseline, and every unmarked translation in
it counts as Accepted. Stage init's files together with any locale fixes, run
`lexmit verify --staged`, then commit.

| Option                       | What it does                                                   |
| ---------------------------- | -------------------------------------------------------------- |
| `--locale-dir <path>`        | The folder holding `en.json`, when there are several           |
| `--readme <path>`            | Put the status table in this file instead of `README.md`       |
| `--no-status-table`          | No status table and no images                                  |
| `--translation-guide <path>` | Link the status table to this guide                            |
| `--package-json <path>`      | The `package.json` that pins lexmit, in a monorepo             |
| `--github <branch>`          | Write `.github/workflows/translations.yml` for this branch     |
| `--no-prompt`                | Never ask. Required outside a terminal, and fails on ambiguity |
| `--dry-run`                  | Show what init would write, and write nothing                  |

Running init again only adds what is missing. It never rewrites an existing config.

## Configure

Add `lexmit.config.json` at the root of your repository. Every path is relative to the root
and uses forward slashes.

```json
{
    "localeDir": "locales",
    "readme": "README.md",
    "statusAssetDir": "assets/i18n/status",
    "contributorsFile": "translation-contributors.generated.json",
    "translationGuide": "locales/README.md"
}
```

| Field              | What it is                                                 |
| ------------------ | ---------------------------------------------------------- |
| `historyBaseline`  | Optional. Full 40-character commit ID to start replay from |
| `localeDir`        | The folder holding `en.json` and the other languages       |
| `readme`           | Optional. The file that gets the status table              |
| `statusAssetDir`   | Optional. Where the status images are written              |
| `contributorsFile` | Where translator credits are stored, outside `localeDir`   |
| `translationGuide` | Optional. The guide the status table links translators to  |
| `maintainers`      | Optional GitHub logins treated like repository admins      |

`readme` and `statusAssetDir` are set together, because the table shows the images. Without them
there is no status table, and the bot writes only the review markers and translator credits.

History replay starts at a baseline commit, where each valid, unmarked translation counts as
Accepted. Without `historyBaseline`, lexmit finds the most recent commit on the branch's
first-parent history that added `lexmit.config.json`. That works after a squash merge, a merge
commit or a rebase merge. If you set `historyBaseline`, use a commit on that first-parent history.
`lexmit verify` and `lexmit status` print the baseline when they can resolve it.

To adopt lexmit, fix any locale errors before or in the commit that adds the config. That commit
becomes the baseline, so later fixes do not change the starting snapshot.

`maintainers` lists GitHub logins treated as maintainers in addition to repository admins, for
example a maintainer's second account. Maintainers are credited only for languages they created.
GitHub does not show which accounts belong to the same person, so lexmit cannot find these by
itself. Leave the field out if there are none.

Mark where the status table goes in your README:

```md
<!-- TRANSLATION_STATUS_START -->
<!-- TRANSLATION_STATUS_END -->
```

The bot writes one status image per language into `statusAssetDir`, plus the three legend images
in its `legend` folder. Give it a folder of its own: lexmit removes any SVG directly inside it
that no longer corresponds to a locale. Other files in `legend` are left alone.

## Commands

| Command                       | What it does                                            |
| ----------------------------- | ------------------------------------------------------- |
| `lexmit init`                 | Set up lexmit in a repository                           |
| `lexmit help`                 | Show the translator workflow                            |
| `lexmit --version`            | Print the installed lexmit version                      |
| `lexmit status [--json]`      | Coverage for every language, from the stored markers    |
| `lexmit check [locale]`       | Validate all locales, or English and the named locale   |
| `lexmit missing <locale>`     | List missing keys with their English text               |
| `lexmit create <locale>`      | Start a new language filled with marked English         |
| `lexmit fill <locale>`        | Add, refresh or remove `! ` scaffolds for one locale    |
| `lexmit translate <locale>`   | Translate a language interactively                      |
| `lexmit review <locale>`      | Keep or edit translations that need review              |
| `lexmit sync [locale]`        | Reconcile markers and structure of one or all languages |
| `lexmit verify`               | Check translation data against Git history, for CI      |
| `lexmit verify --staged`      | The same check for staged files, for a pre-commit hook  |
| `lexmit presentation --check` | Check that the README table and images are current      |
| `lexmit presentation --write` | Write the README table and images                       |
| `lexmit serve --stdio`        | JSON interface on stdin/stdout for translator apps      |

## Terminal output

`lexmit status` prints a baseline line followed by coverage for each locale. Piped or redirected
output uses plain text. In a color terminal the bar uses up to 40 cells. If fewer than 32 cells
fit beside the longest row, lexmit omits the bars. When the terminal reports no width, lexmit uses
`COLUMNS` if it contains a positive integer with no leading zeroes. If the width is still unknown,
lexmit draws the 40-cell bar.

```sh
COLUMNS=120 lexmit status
```

`NO_COLOR`, `NODE_DISABLE_COLORS` (unless `0`), `CI` (unless empty or `0`) and `TERM=dumb`
each switch to plain output, even in a terminal.

For scripts and integrations, use `lexmit status --json`:

```sh
lexmit status --json > translation-status.json
```

The command writes one JSON object to stdout without terminal colors or a separate baseline line. It
includes `baseline`, `source` (the English locale ID), `total` (the English key count) and `locales`
(target locale summaries in locale-ID order). `baseline` contains `{ commit, origin }`, or
`{ error }` if lexmit cannot resolve the baseline. If `historyBaseline` supplies the commit,
`origin` is `config` and lexmit reports the commit as written without checking it against Git.
Otherwise, a resolved baseline has origin `derived` and uses the commit that added the config. Each
target summary contains `locale`, `accepted`, `review`, `missing`, `reviewUsingEnglishFallback`,
`coverage` and `acceptedCoverage`. As in terminal output, both coverage fields are numeric
percentages rounded to one decimal place. Either can round to 100 before a locale is complete. A
locale is complete when `accepted` equals `total`. Coverage counts accepted and review entries,
including review entries that fall back to English. Accepted coverage counts only unmarked
translations. Like plain `status`, the command reports stored markers without reconstructing their
effective state from Git history. If locale data is invalid, lexmit writes a diagnostic to stderr,
exits with a nonzero code and emits no JSON. lexmit still reports coverage if the baseline is
missing.

## In your app

Locale files keep the markers in the text, so resolve each string before showing it. The runtime
helper renders a `? ` translation without the marker if its placeholders match English. It falls
back to English for missing values, `! ` scaffolds or placeholder mismatches.

```ts
import { parseSourceValue, parseTargetValue, resolveTargetValue } from '@lexmit/lexmit/runtime'

const text = resolveTargetValue(parseSourceValue(englishText), parseTargetValue(translatedText))
```

`translatedText` may be `undefined` for a key the language does not have yet.

Use the same entry point for the labels in a language picker:

```ts
import { localeEnglishName, localeNativeName } from '@lexmit/lexmit/runtime'

localeNativeName('zh-CN') // '简体中文'
localeEnglishName('zh-CN') // 'Simplified Chinese'
```

Both return the tag unchanged when the platform has no name for it.

## In CI

On GitHub, `lexmit init --github <branch>` writes a workflow that calls the reusable `verify.yml`
on every pull request. It checks the pull request with the lexmit version pinned in your
`package.json`, with full history and read-only access.

In other CI, use these steps. Fetch full history so lexmit can find the baseline and replay
changes from it.

```yaml
- uses: actions/checkout@v7
  with:
      fetch-depth: 0
- uses: actions/setup-node@v7
  with:
      node-version: 22
- run: npm ci
- run: npx lexmit verify
```

## The translation status bot

`lexmit init --github <branch>` sets this up together with the pull request check, calling the
reusable workflow at the tag of your lexmit version. The workflow installs the exact
`@lexmit/lexmit` version pinned in `dependencies` or `devDependencies` in your `package.json`.

If your branch rules stop the workflow token from pushing, you can pass a write-enabled deploy
key as the `push-key` secret if your branch rules allow that key to push.

## How it works

[docs/ownership.md](docs/ownership.md) explains who may change what, which check answers which
question, and why acceptance has to be recorded in Git.

[docs/serve.md](docs/serve.md) describes `lexmit serve --stdio` for apps, including its requests,
methods, results, error codes, and snapshot rules.

## Changes

Each version's changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Contributing

Run `bun install` in your Lexmit checkout to install development dependencies and enable
`.githooks`. Hook setup skips checkouts that already use custom Git hooks.

Before each commit, the hook runs `bun run fmt --check` on the staged files. If the check
fails, run `bun run fmt` and stage the changes you want to commit.

## Origin

lexmit was extracted from [Modrex](https://github.com/modrexio/modrex), where it manages the app's
translations.

## License

lexmit is open source under the [MIT License](LICENSE).
