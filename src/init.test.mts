import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { CONFIG_FILE, parseConfig } from './config.mts'
import { parseInitArgs, runInit } from './init.mts'
import { checkStagedI18n } from './verify.mts'

const VERSION = '0.3.0'
const PINNED = JSON.stringify({ devDependencies: { '@lexmit/lexmit': VERSION } }, null, 4) + '\n'
const README = '# App\n\nSome text.\n'

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function json(value: unknown) {
    return `${JSON.stringify(value, null, 4)}\n`
}

function makeRepo(files: Record<string, string>, { commit = true } = {}) {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-init-'))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.name', 'Test'])
    git(cwd, ['config', 'user.email', 'test@example.com'])
    git(cwd, ['config', 'core.autocrlf', 'false'])
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true })
        writeFileSync(join(cwd, path), text)
    }
    if (commit) {
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-q', '-m', 'start'])
    }
    return cwd
}

function withRepo(files: Record<string, string>, run: (cwd: string) => Promise<void>) {
    const cwd = makeRepo(files)
    return run(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }))
}

const BASIC = {
    'README.md': README,
    'package.json': PINNED,
    'locales/en.json': json({ greet: 'Hello', bye: 'Bye' }),
    'locales/de.json': json({ greet: 'Hallo', bye: '! Bye' }),
}

async function init(cwd: string, args: string[], extra: Parameters<typeof runInit>[1] = {}) {
    let stdout = ''
    let stderr = ''
    const status = await runInit(args, {
        cwd,
        version: VERSION,
        // A test that answers prompts stands in for a terminal.
        interactive: extra.ask !== undefined,
        stdout: { write: (text: string) => (stdout += text) },
        stderr: { write: (text: string) => (stderr += text) },
        ...extra,
    })
    return { status, stdout, stderr }
}

function read(cwd: string, path: string) {
    return readFileSync(join(cwd, path), 'utf8')
}

test('argument parsing covers every flag and rejects bad combinations', () => {
    assert.deepEqual(parseInitArgs(['--no-prompt', '--locale-dir', 'i18n', '--github=main']), {
        options: { prompt: false, dryRun: false, localeDir: 'i18n', github: 'main' },
    })
    assert.deepEqual(parseInitArgs(['--help']), { help: true })
    assert.match((parseInitArgs(['--readme']) as { error: string }).error, /needs a value/u)
    assert.match((parseInitArgs(['--bogus']) as { error: string }).error, /unknown option/u)
    assert.match(
        (parseInitArgs(['--dry-run', '--dry-run']) as { error: string }).error,
        /more than once/u
    )
    assert.match(
        (parseInitArgs(['--no-status-table', '--readme', 'X.md']) as { error: string }).error,
        /cannot be combined/u
    )
})

test('a fresh repository gets a config and README markers, and the result passes verify --staged', async () => {
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /created\s+lexmit\.config\.json/u)
        assert.match(result.stdout, /patched\s+README\.md \(status markers\)/u)
        assert.match(result.stdout, /1 translated string will start as Accepted/u)
        assert.match(result.stdout, /That commit becomes the history baseline/u)

        const config = parseConfig(read(cwd, CONFIG_FILE))
        assert.equal(config.localeDir, 'locales')
        assert.equal(config.readme, 'README.md')
        assert.equal(config.statusAssetDir, 'assets/i18n/status')
        assert.equal(config.translationGuide, undefined)
        assert.match(read(cwd, 'README.md'), /<!-- TRANSLATION_STATUS_START -->/u)
        assert.equal(existsSync(join(cwd, '.github')), false)

        git(cwd, ['add', '-A'])
        const staged = checkStagedI18n({ cwd, localeDir: 'locales' })
        assert.equal(staged.pass, true)
        assert.equal(staged.skipped, false)
    })
})

test('a key next to a dotted child can be adopted', async () => {
    await withRepo(
        {
            ...BASIC,
            'locales/en.json': json({ nav: 'Menu', 'nav.home': 'Home' }),
            'locales/de.json': json({ nav: 'Menü', 'nav.home': 'Start' }),
        },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt'])
            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /2 translated strings will start as Accepted/u)
            git(cwd, ['add', '-A'])
            const staged = checkStagedI18n({ cwd, localeDir: 'locales' })
            assert.equal(staged.pass, true)
            assert.equal(staged.skipped, false)
        }
    )
})

test('running init again changes nothing', async () => {
    await withRepo(BASIC, async (cwd) => {
        assert.equal((await init(cwd, ['--no-prompt'])).status, 0)
        const config = read(cwd, CONFIG_FILE)
        const readme = read(cwd, 'README.md')
        const again = await init(cwd, ['--no-prompt'])
        assert.equal(again.status, 0, again.stderr)
        assert.match(again.stdout, /present\s+lexmit\.config\.json/u)
        assert.match(again.stdout, /present\s+README\.md/u)
        assert.equal(read(cwd, CONFIG_FILE), config)
        assert.equal(read(cwd, 'README.md'), readme)
    })
})

test('a "? " value blocks adoption and nothing is written', async () => {
    await withRepo(
        { ...BASIC, 'locales/de.json': json({ greet: '? Hallo', bye: 'Tschüss' }) },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt'])
            assert.equal(result.status, 1)
            assert.match(result.stderr, /nothing was written/u)
            assert.match(result.stderr, /de 'greet' starts with "\? "/u)
            assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
            assert.equal(read(cwd, 'README.md'), README)
        }
    )
})

test('invalid locale files block adoption', async () => {
    await withRepo({ ...BASIC, 'locales/de.json': json({ greet: '' }) }, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 1)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
    })
})

test('several locale folders need --locale-dir without a prompt, and a choice with one', async () => {
    const files = {
        ...BASIC,
        'web/i18n/en.json': json({ title: 'Title' }),
    }
    await withRepo(files, async (cwd) => {
        const ambiguous = await init(cwd, ['--no-prompt'])
        assert.equal(ambiguous.status, 2)
        assert.match(ambiguous.stderr, /locales, web\/i18n\. Pass --locale-dir/u)

        const chosen = await init(cwd, ['--no-prompt', '--locale-dir', 'web/i18n'])
        assert.equal(chosen.status, 0, chosen.stderr)
        assert.equal(parseConfig(read(cwd, CONFIG_FILE)).localeDir, 'web/i18n')
    })
    await withRepo(files, async (cwd) => {
        const answers = ['2', 'y']
        const result = await init(cwd, [], { ask: async () => answers.shift() ?? '' })
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Which folder holds the locale files\?/u)
        assert.equal(parseConfig(read(cwd, CONFIG_FILE)).localeDir, 'web/i18n')
    })
})

test('declining the confirmation writes nothing', async () => {
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, [], { ask: async () => 'n' })
        assert.equal(result.status, 1)
        assert.match(result.stdout, /create\s+lexmit\.config\.json/u)
        assert.match(result.stdout, /Nothing was written/u)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
    })
})

test('outside a terminal init asks for --no-prompt, but a dry run always works', async () => {
    await withRepo(BASIC, async (cwd) => {
        const refused = await init(cwd, [])
        assert.equal(refused.status, 2)
        assert.match(refused.stderr, /pass --no-prompt/u)

        const dry = await init(cwd, ['--dry-run'])
        assert.equal(dry.status, 0, dry.stderr)
        assert.match(dry.stdout, /create\s+lexmit\.config\.json/u)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
        assert.equal(read(cwd, 'README.md'), README)
    })
})

test('without a README the table is off, unless a file is named or chosen', async () => {
    const { 'README.md': _, ...noReadme } = BASIC
    await withRepo(noReadme, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        const config = parseConfig(read(cwd, CONFIG_FILE))
        assert.equal(config.readme, undefined)
        assert.equal(config.statusAssetDir, undefined)
    })
    await withRepo(noReadme, async (cwd) => {
        const result = await init(cwd, ['--no-prompt', '--readme', 'docs/translations.md'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /created\s+docs\/translations\.md/u)
        assert.match(read(cwd, 'docs/translations.md'), /^## Translations\n/u)
    })
    await withRepo(noReadme, async (cwd) => {
        const answers = ['1', 'y']
        const result = await init(cwd, [], { ask: async () => answers.shift() ?? '' })
        assert.equal(result.status, 0, result.stderr)
        assert.equal(parseConfig(read(cwd, CONFIG_FILE)).readme, 'TRANSLATIONS.md')
    })
})

test('--no-status-table leaves out readme and the asset folder even with a README', async () => {
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, ['--no-prompt', '--no-status-table'])
        assert.equal(result.status, 0, result.stderr)
        assert.equal(parseConfig(read(cwd, CONFIG_FILE)).readme, undefined)
        assert.equal(read(cwd, 'README.md'), README)
    })
})

test('an asset folder holding other SVGs is refused, because the bot would delete them', async () => {
    await withRepo({ ...BASIC, 'assets/i18n/status/logo.svg': '<svg/>\n' }, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /logo\.svg would be deleted or overwritten/u)
    })
})

test('nested locale files and a missing guide are refused', async () => {
    await withRepo({ ...BASIC, 'locales/old/en.json': json({ greet: 'Hi' }) }, async (cwd) => {
        const result = await init(cwd, ['--no-prompt', '--locale-dir', 'locales'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Move or remove: locales\/old\/en\.json/u)
    })
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, ['--no-prompt', '--translation-guide', 'TRANSLATING.md'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /TRANSLATING\.md does not exist/u)
    })
})

test('--github writes the caller workflow, and refuses a second status workflow', async () => {
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, ['--no-prompt', '--github', 'main'])
        assert.equal(result.status, 0, result.stderr)
        const workflow = read(cwd, '.github/workflows/translations.yml')
        assert.match(workflow, /verify\.yml@v0\.3\.0/u)
        assert.match(workflow, /translation-status\.yml@v0\.3\.0/u)
        assert.match(
            result.stdout,
            /created\s+\.github\/workflows\/translations\.yml \(GitHub, branch main\)/u
        )
    })
    await withRepo(
        {
            ...BASIC,
            '.github/workflows/i18n.yml':
                'jobs:\n    s:\n        uses: lexmit/lexmit/.github/workflows/translation-status.yml@v0.2.0\n',
        },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt', '--github', 'main'])
            assert.equal(result.status, 1)
            assert.match(result.stderr, /i18n\.yml already calls the translation status workflow/u)
        }
    )
})

test('a package.json that still lists @shulha/lexmit is told about the new name', async () => {
    await withRepo(
        {
            ...BASIC,
            'package.json': json({ devDependencies: { '@shulha/lexmit': '0.4.0' } }),
            'bun.lock': '{}\n',
        },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt'])
            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /lists @shulha\/lexmit, which is now @lexmit\/lexmit/u)
            assert.match(result.stdout, /bun add --dev --exact @lexmit\/lexmit@0\.3\.0/u)
        }
    )
})

test('a missing or ranged pin becomes a to-do with the right install command', async () => {
    await withRepo(
        {
            ...BASIC,
            'package.json': json({ devDependencies: { '@lexmit/lexmit': '^0.2.0' } }),
            'bun.lock': '{}\n',
        },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt'])
            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /"\^0\.2\.0"/u)
            assert.match(result.stdout, /bun add --dev --exact @lexmit\/lexmit@0\.3\.0/u)
        }
    )
    const { 'package.json': _, ...noManifest } = BASIC
    await withRepo(noManifest, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Add a package\.json/u)
    })
})

test('an already adopted repository keeps its config, and flags that disagree are refused', async () => {
    await withRepo(BASIC, async (cwd) => {
        assert.equal((await init(cwd, ['--no-prompt'])).status, 0)
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-q', '-m', 'adopt lexmit'])

        const again = await init(cwd, ['--no-prompt', '--github', 'main'])
        assert.equal(again.status, 0, again.stderr)
        assert.match(again.stdout, /present\s+lexmit\.config\.json/u)
        assert.match(again.stdout, /Commit these files\./u)
        assert.doesNotMatch(again.stdout, /baseline/u)

        const conflict = await init(cwd, ['--no-prompt', '--locale-dir', 'other'])
        assert.equal(conflict.status, 1)
        assert.match(conflict.stderr, /already sets localeDir to locales/u)
    })
})

test('a shallow clone is refused', async () => {
    await withRepo(BASIC, async (origin) => {
        writeFileSync(join(origin, 'notes.txt'), 'second\n')
        git(origin, ['add', '-A'])
        git(origin, ['commit', '-q', '-m', 'second'])
        const clone = mkdtempSync(join(tmpdir(), 'lexmit-init-shallow-'))
        try {
            git(clone, [
                'clone',
                '-q',
                '--depth',
                '1',
                `file://${origin.replaceAll('\\', '/')}`,
                '.',
            ])
            const result = await init(clone, ['--no-prompt'])
            assert.equal(result.status, 1)
            assert.match(result.stderr, /shallow/u)
        } finally {
            rmSync(clone, { recursive: true, force: true })
        }
    })
})

test('outside a Git repository init stops', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-init-nogit-'))
    try {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /not a Git repository/u)
    } finally {
        rmSync(cwd, { recursive: true, force: true })
    }
})

test('switches take no value, so --no-prompt=false is refused', () => {
    assert.match(
        (parseInitArgs(['--no-prompt=false']) as { error: string }).error,
        /takes no value/u
    )
})

test('init refuses output paths that would overwrite each other or the locales', async () => {
    await withRepo(BASIC, async (cwd) => {
        const config = await init(cwd, ['--no-prompt', '--readme', 'lexmit.config.json'])
        assert.equal(config.status, 1)
        assert.match(config.stderr, /the config and readme are the same path/u)

        const workflow = await init(cwd, [
            '--no-prompt',
            '--github',
            'main',
            '--readme',
            '.github/workflows/translations.yml',
        ])
        assert.equal(workflow.status, 1)
        assert.match(workflow.stderr, /readme and the workflow are the same path/u)

        // Windows and macOS would write this over the English source.
        const locale = await init(cwd, ['--no-prompt', '--readme', 'LOCALES/en.json'])
        assert.equal(locale.status, 1)
        assert.match(locale.stderr, /readme LOCALES\/en\.json is inside localeDir/u)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
    })
})

test('a locale folder named with the wrong case or ignored by Git is refused', async () => {
    await withRepo(
        { ...BASIC, '.gitignore': 'web/\n', 'web/en.json': json({ a: 'A' }) },
        async (cwd) => {
            const ignored = await init(cwd, ['--no-prompt', '--locale-dir', 'web'])
            assert.equal(ignored.status, 1)
            assert.match(ignored.stderr, /web\/en\.json is not in Git's file list/u)
        }
    )
})

test('a config Git has but the checkout is missing is restored, not replaced', async () => {
    await withRepo(BASIC, async (cwd) => {
        assert.equal((await init(cwd, ['--no-prompt'])).status, 0)
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-q', '-m', 'adopt'])
        rmSync(join(cwd, CONFIG_FILE))
        const result = await init(cwd, ['--no-prompt', '--locale-dir', 'locales'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /in Git but missing from the checkout/u)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
    })
})

test('a hand-written historyBaseline is not treated as the adopting commit', async () => {
    await withRepo(BASIC, async (cwd) => {
        const head = git(cwd, ['rev-parse', 'HEAD'])
        writeFileSync(
            join(cwd, CONFIG_FILE),
            json({
                historyBaseline: head,
                localeDir: 'locales',
                contributorsFile: 'credits.json',
            })
        )
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /sets historyBaseline, so history starts there/u)
        assert.doesNotMatch(result.stdout, /becomes the history baseline/u)
    })
})

test('a foreign legend swatch is refused, because the bot overwrites it', async () => {
    await withRepo(
        { ...BASIC, 'assets/i18n/status/legend/accepted.svg': '<svg>mine</svg>\n' },
        async (cwd) => {
            const result = await init(cwd, ['--no-prompt'])
            assert.equal(result.status, 1)
            assert.match(result.stderr, /legend\/accepted\.svg would be deleted or overwritten/u)
        }
    )
})

test('locale edits that are not staged get a to-do, since verify --staged reads the index', async () => {
    await withRepo(BASIC, async (cwd) => {
        writeFileSync(join(cwd, 'locales/de.json'), json({ greet: 'Hallo!', bye: '! Bye' }))
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Stage your edits to locales\/de\.json/u)
    })
})

test('a bad --package-json or branch name fails the checks', async () => {
    await withRepo(BASIC, async (cwd) => {
        const missing = await init(cwd, ['--no-prompt', '--package-json', 'apps/web/package.json'])
        assert.equal(missing.status, 1)
        assert.match(missing.stderr, /apps\/web\/package\.json does not exist/u)

        const branch = await init(cwd, ['--no-prompt', '--github', 'release/*'])
        assert.equal(branch.status, 1)
        assert.match(branch.stderr, /'release\/\*' is not a valid branch name/u)
    })
})

test('ignored output files are refused, because they could not be committed', async () => {
    await withRepo({ ...BASIC, '.gitignore': 'lexmit.config.json\n' }, async (cwd) => {
        const result = await init(cwd, ['--no-prompt'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /lexmit\.config\.json is ignored by \.gitignore/u)
    })
})

test('a file edited while the confirmation is open is not overwritten', async () => {
    await withRepo(BASIC, async (cwd) => {
        const result = await init(cwd, [], {
            ask: async () => {
                writeFileSync(join(cwd, 'README.md'), '# Edited meanwhile\n')
                return 'y'
            },
        })
        assert.equal(result.status, 1)
        assert.match(result.stderr, /README\.md changed after init checked it/u)
        assert.equal(read(cwd, 'README.md'), '# Edited meanwhile\n')
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
    })
})

test('init works from a subfolder and in a repository with no commits yet', async () => {
    const cwd = makeRepo(BASIC, { commit: false })
    try {
        const result = await init(join(cwd, 'locales'), ['--no-prompt'])
        assert.equal(result.status, 0, result.stderr)
        assert.equal(existsSync(join(cwd, CONFIG_FILE)), true)
        git(cwd, ['add', '-A'])
        const staged = checkStagedI18n({ cwd, localeDir: 'locales' })
        assert.equal(staged.pass, true)
        assert.equal(staged.skipped, false)
    } finally {
        rmSync(cwd, { recursive: true, force: true })
    }
})

test('an earlier config commit is named correctly under a UTF-16 log encoding', async () => {
    await withRepo(BASIC, async (cwd) => {
        writeFileSync(
            join(cwd, CONFIG_FILE),
            json({ localeDir: 'locales', contributorsFile: 'credits.json' })
        )
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-q', '-m', 'adopt'])
        git(cwd, ['rm', '-q', CONFIG_FILE])
        git(cwd, ['commit', '-q', '-m', 'drop'])
        const earlier = git(cwd, ['log', '--format=%h', '-1', '--', CONFIG_FILE])
        git(cwd, ['config', 'i18n.logOutputEncoding', 'UTF-16LE'])
        const result = await init(cwd, ['--no-prompt', '--dry-run'])
        assert.equal(result.status, 0, result.stderr)
        assert.ok(
            result.stdout.includes(`${CONFIG_FILE} existed before (${earlier}).`),
            result.stdout
        )
    })
})

test('init refuses a linked locale folder before reading it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'lexmit-init-outside-'))
    try {
        writeFileSync(join(outside, 'en.json'), json({ greet: 'Hello' }))
        const files = { 'README.md': README, 'package.json': PINNED }
        await withRepo(files, async (cwd) => {
            symlinkSync(outside, join(cwd, 'locales'))
            const result = await init(cwd, ['--no-prompt', '--locale-dir', 'locales'])
            assert.notEqual(result.status, 0)
            assert.match(result.stderr, /locales is a symbolic link/u)
            assert.equal(existsSync(join(cwd, CONFIG_FILE)), false)
            const escaped = await init(cwd, ['--no-prompt', '--locale-dir', relative(cwd, outside)])
            assert.match(escaped.stderr, /localeDir must be a repository relative path/u)
            assert.doesNotMatch(escaped.stderr, /en\.json/u)
        })
    } finally {
        rmSync(outside, { recursive: true, force: true })
    }
})
