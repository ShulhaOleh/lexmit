import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FIXTURE_LAYOUT } from './fixtures/layout.mts'
import { serializeLocale } from './files.mts'
import {
    checkChangedPaths,
    checkLocalePayloads,
    checkReadmeProse,
    checkWriterOutput,
    classifyWriterPath,
    runI18nWriterGuard,
} from './guard.mts'
import { snapshotFromBundles, workingTreeSnapshot } from './history.mts'
import { describeWorkingTree } from './tree-state.mts'

const LOCALE_DIR = FIXTURE_LAYOUT.localeDir
const README = (block: string) =>
    `# Fixture\n\nProse before.\n\n<!-- TRANSLATION_STATUS_START -->\n${block}\n<!-- TRANSLATION_STATUS_END -->\n\nProse after.\n`

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function targets(localeId: string, bundle: Record<string, string>) {
    return snapshotFromBundles('fixture', { [localeId]: bundle }).locales.get(localeId)!.targets
}

function createRepo() {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-writer-'))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.email', 'writer@example.test'])
    git(cwd, ['config', 'user.name', 'Writer Test'])
    git(cwd, ['config', 'commit.gpgsign', 'false'])
    git(cwd, ['config', 'core.autocrlf', 'false'])
    mkdirSync(join(cwd, LOCALE_DIR), { recursive: true })
    mkdirSync(join(cwd, 'assets/i18n/status/legend'), { recursive: true })
    writeFileSync(join(cwd, LOCALE_DIR, 'en.json'), serializeLocale({ greet: 'Hello' }))
    writeFileSync(join(cwd, LOCALE_DIR, 'de.json'), serializeLocale({ greet: 'Hallo' }))
    writeFileSync(join(cwd, 'README.md'), README('old table'))
    writeFileSync(join(cwd, 'assets/i18n/status/de.svg'), '<svg/>\n')
    writeFileSync(join(cwd, 'assets/i18n/status/legend/accepted.svg'), '<svg/>\n')
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-q', '-m', 'base'])
    return { cwd, base: git(cwd, ['rev-parse', 'HEAD']) }
}

type Fixture = ReturnType<typeof createRepo>

function withRepo(run: (fixture: Fixture) => void) {
    const fixture = createRepo()
    try {
        return run(fixture)
    } finally {
        rmSync(fixture.cwd, { recursive: true, force: true })
    }
}

function guard(fixture: Fixture) {
    return checkWriterOutput({ cwd: fixture.cwd, base: fixture.base, layout: FIXTURE_LAYOUT })
}

test('only derived paths are writer output', () => {
    assert.equal(classifyWriterPath('README.md', FIXTURE_LAYOUT), 'readme')
    assert.equal(classifyWriterPath(`${LOCALE_DIR}/de.json`, FIXTURE_LAYOUT), 'locale')
    assert.equal(classifyWriterPath('assets/i18n/status/de.svg', FIXTURE_LAYOUT), 'status-asset')
    assert.equal(
        classifyWriterPath('apps/desktop/translation-contributors.generated.json', FIXTURE_LAYOUT),
        'contributors'
    )

    // English is the contributors' file. The legend swatches are generated, and anything else
    // in legend/ belongs to the project.
    assert.equal(classifyWriterPath(`${LOCALE_DIR}/en.json`, FIXTURE_LAYOUT), undefined)
    assert.equal(
        classifyWriterPath('assets/i18n/status/legend/accepted.svg', FIXTURE_LAYOUT),
        'status-asset'
    )
    assert.equal(
        classifyWriterPath('assets/i18n/status/legend/extra.svg', FIXTURE_LAYOUT),
        undefined
    )
    assert.equal(classifyWriterPath('apps/desktop/src-tauri/src/lib.rs', FIXTURE_LAYOUT), undefined)
    assert.equal(classifyWriterPath('CHANGELOG.md', FIXTURE_LAYOUT), undefined)
})

test('changed-path checking names every path the writer may not touch', () => {
    const result = checkChangedPaths(
        [`${LOCALE_DIR}/de.json`, `${LOCALE_DIR}/en.json`, 'README.md', 'src/App.tsx'],
        FIXTURE_LAYOUT
    )
    assert.deepEqual(result.locales, [`${LOCALE_DIR}/de.json`])
    assert.equal(result.errors.length, 2)
    assert.match(result.errors.join('\n'), /en\.json/u)
    assert.match(result.errors.join('\n'), /src\/App\.tsx/u)
})

test('adding and clearing a review marker preserves the payload', () => {
    for (const [from, to] of [
        [{ greet: 'Hallo' }, { greet: '? Hallo' }],
        [{ greet: '? Hallo' }, { greet: 'Hallo' }],
    ] satisfies [Record<string, string>, Record<string, string>][]) {
        assert.deepEqual(checkLocalePayloads('de', targets('de', from), targets('de', to)), [])
    }
})

test('refreshing and removing a scaffold preserves the payload', () => {
    assert.deepEqual(
        checkLocalePayloads('de', targets('de', { a: '! Old' }), targets('de', { a: '! New' })),
        []
    )
    assert.deepEqual(
        checkLocalePayloads('de', targets('de', { a: '! Old' }), targets('de', {})),
        []
    )
})

test('translated text may not be created, rewritten or removed', () => {
    const cases: [Record<string, string>, Record<string, string>, RegExp][] = [
        [{ greet: 'Hallo' }, { greet: 'Willkommen' }, /rewritten/u],
        [{ greet: 'Hallo' }, { greet: '? Willkommen' }, /rewritten/u],
        [{ greet: 'Hallo' }, {}, /removed/u],
        [{ greet: 'Hallo' }, { greet: '! Hello' }, /removed/u],
        [{ greet: '! Hello' }, { greet: 'Hallo' }, /became a translation/u],
        [{}, { greet: 'Hallo' }, /became a translation/u],
        [{ greet: '! Hello' }, { greet: '? Hallo' }, /became a translation/u],
    ]
    for (const [from, to, pattern] of cases) {
        const errors = checkLocalePayloads('de', targets('de', from), targets('de', to))
        assert.equal(errors.length, 1)
        assert.match(errors[0]!, pattern)
    }
})

test('README prose outside the generated block must survive', () => {
    assert.deepEqual(checkReadmeProse(README('old'), README('new')), [])
    assert.deepEqual(
        checkReadmeProse(README('old'), README('new').replace('Prose before.', 'Rewritten.')),
        ['README prose before the generated block changed']
    )
    assert.deepEqual(
        checkReadmeProse(README('old'), README('new').replace('Prose after.', 'Rewritten.')),
        ['README prose after the generated block changed']
    )
    assert.throws(
        () => checkReadmeProse('# No markers\n', README('new')),
        /generated translation block/u
    )
})

test('an ordinary bot tree passes the guard end to end', () => {
    withRepo((fixture) => {
        writeFileSync(
            join(fixture.cwd, LOCALE_DIR, 'de.json'),
            serializeLocale({ greet: '? Hallo' })
        )
        writeFileSync(join(fixture.cwd, 'README.md'), README('new table'))
        writeFileSync(join(fixture.cwd, 'assets/i18n/status/de.svg'), '<svg data-new=""/>\n')

        const result = guard(fixture)
        assert.deepEqual(result.errors, [])
        assert.equal(result.pass, true)
        assert.equal(result.locales.length, 1)
    })
})

test('the guard refuses an edited English source, a new language and a rewritten translation', () => {
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, LOCALE_DIR, 'en.json'), serializeLocale({ greet: 'Hi' }))
        assert.match(guard(fixture).errors.join('\n'), /en\.json' is not a path/u)
    })
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, LOCALE_DIR, 'fr.json'), serializeLocale({ greet: 'Salut' }))
        git(fixture.cwd, ['add', '-A'])
        assert.match(guard(fixture).errors.join('\n'), /may not create languages/u)
    })
    withRepo((fixture) => {
        writeFileSync(
            join(fixture.cwd, LOCALE_DIR, 'de.json'),
            serializeLocale({ greet: 'Willkommen' })
        )
        assert.match(guard(fixture).errors.join('\n'), /translated text rewritten/u)
    })
    withRepo((fixture) => {
        unlinkSync(join(fixture.cwd, LOCALE_DIR, 'de.json'))
        assert.match(guard(fixture).errors.join('\n'), /locale file was deleted/u)
    })
})

test('the guard refuses unrelated files and allows the generated legend swatches', () => {
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, 'CHANGELOG.md'), 'edited\n')
        git(fixture.cwd, ['add', '-A'])
        assert.match(guard(fixture).errors.join('\n'), /CHANGELOG\.md' is not a path/u)
    })
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, 'assets/i18n/status/legend/accepted.svg'), '<svg x=""/>\n')
        writeFileSync(join(fixture.cwd, 'assets/i18n/status/legend/review.svg'), '<svg y=""/>\n')
        const result = guard(fixture)
        assert.deepEqual(result.errors, [])
        assert.equal(result.pass, true)
    })
})

test('an unchanged tree is allowed writer output and the CLI reports it', () => {
    withRepo((fixture) => {
        const stdout = {
            value: '',
            write(chunk: string) {
                this.value += chunk
            },
        }
        const stderr = {
            value: '',
            write(chunk: string) {
                this.value += chunk
            },
        }
        assert.equal(
            runI18nWriterGuard([fixture.base], {
                cwd: fixture.cwd,
                layout: FIXTURE_LAYOUT,
                stdout,
                stderr,
            }),
            0
        )
        assert.match(stdout.value, /Writer output verified \(0 changed path\(s\)/u)
        assert.equal(stderr.value, '')
    })
})

test('the CLI reports a usage error without a base revision', () => {
    const stderr = {
        value: '',
        write(chunk: string) {
            this.value += chunk
        },
    }
    assert.equal(runI18nWriterGuard([], { stderr, stdout: { write() {} } }), 2)
    assert.match(stderr.value, /Usage: lexmit guard/u)
})

test('an untracked file is writer output too, because staging a directory would commit it', () => {
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, LOCALE_DIR, 'fr.json'), serializeLocale({ greet: 'Salut' }))
        const result = guard(fixture)
        assert.equal(result.pass, false)
        assert.match(result.errors.join('\n'), /may not create languages/u)
        assert.deepEqual(result.changed, [`${LOCALE_DIR}/fr.json`])
    })
    withRepo((fixture) => {
        writeFileSync(join(fixture.cwd, 'assets/i18n/status/legend/new.svg'), '<svg/>\n')
        assert.match(guard(fixture).errors.join('\n'), /legend\/new\.svg' is not a path/u)
    })
})

test('the tree description distinguishes rewritten untracked content', () => {
    withRepo((fixture) => {
        const path = join(fixture.cwd, 'assets/i18n/status/fr.svg')
        const describe = () => describeWorkingTree({ cwd: fixture.cwd })

        writeFileSync(path, '<svg id="first"/>\n')
        const first = describe()

        // git status lists this file by name only, so a description built from names alone
        // would call the two passes identical and prove a fixed point that does not exist.
        writeFileSync(path, '<svg id="second"/>\n')
        const second = describe()
        assert.notEqual(first, second)

        writeFileSync(path, '<svg id="first"/>\n')
        assert.equal(describe(), first)
    })
})

test('the tree description is stable, and covers new, tracked and deleted paths', () => {
    withRepo((fixture) => {
        const describe = () => describeWorkingTree({ cwd: fixture.cwd })
        const clean = describe()
        assert.equal(clean, '')
        assert.equal(describe(), clean)

        writeFileSync(join(fixture.cwd, 'assets/i18n/status/fr.svg'), '<svg/>\n')
        const added = describe()
        assert.notEqual(added, clean)
        assert.match(added, /assets\/i18n\/status\/fr\.svg/u)

        writeFileSync(
            join(fixture.cwd, LOCALE_DIR, 'de.json'),
            serializeLocale({ greet: '? Hallo' })
        )
        const modified = describe()
        assert.notEqual(modified, added)

        unlinkSync(join(fixture.cwd, 'assets/i18n/status/de.svg'))
        const deleted = describe()
        assert.notEqual(deleted, modified)
        assert.match(deleted, /absent assets\/i18n\/status\/de\.svg/u)
    })
})

test('with the status table off the writer owns no README and no status images', () => {
    const layout = {
        localeDir: FIXTURE_LAYOUT.localeDir,
        contributorsFile: FIXTURE_LAYOUT.contributorsFile,
    }
    assert.equal(classifyWriterPath('README.md', layout), undefined)
    assert.equal(classifyWriterPath('assets/i18n/status/de.svg', layout), undefined)
    assert.equal(classifyWriterPath('assets/i18n/status/legend/accepted.svg', layout), undefined)
    // An unset folder must not turn into the literal path 'undefined'.
    assert.equal(classifyWriterPath('undefined/de.svg', layout), undefined)
    assert.equal(classifyWriterPath('undefined/legend/accepted.svg', layout), undefined)
    assert.equal(classifyWriterPath(`${LOCALE_DIR}/de.json`, layout), 'locale')
    assert.equal(classifyWriterPath(FIXTURE_LAYOUT.contributorsFile, layout), 'contributors')
})

test('linked locale files are neither read by the guard nor hashed by the tree description', () => {
    withRepo((fixture) => {
        const outside = mkdtempSync(join(tmpdir(), 'lexmit-i18n-writer-outside-'))
        try {
            const path = join(fixture.cwd, LOCALE_DIR, 'de.json')
            writeFileSync(join(outside, 'de.json'), serializeLocale({ greet: 'OUTSIDE' }))
            unlinkSync(path)
            symlinkSync(join(outside, 'de.json'), path)
            assert.throws(() => guard(fixture), /de\.json is a symbolic link/u)
            assert.throws(() => workingTreeSnapshot(fixture.cwd, LOCALE_DIR), /symbolic link/u)
            const describe = () => describeWorkingTree({ cwd: fixture.cwd })
            const linked = describe()
            writeFileSync(join(outside, 'de.json'), serializeLocale({ greet: 'CHANGED' }))
            assert.equal(describe(), linked)

            rmSync(join(fixture.cwd, 'assets'), { recursive: true })
            mkdirSync(join(outside, 'i18n', 'status'), { recursive: true })
            writeFileSync(join(outside, 'i18n', 'status', 'de.svg'), 'OUTSIDE')
            symlinkSync(outside, join(fixture.cwd, 'assets'))
            const deleted = describe()
            writeFileSync(join(outside, 'i18n', 'status', 'de.svg'), 'CHANGED')
            assert.equal(describe(), deleted)
        } finally {
            rmSync(outside, { recursive: true, force: true })
        }
    })
})
