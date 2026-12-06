import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
    checkI18nSnapshot,
    checkStagedI18n,
    formatWorkflowSummary,
    runI18nEnforcement,
    summarizeWorkflow,
} from './verify.mts'
import { createGitAdapter } from './git.mts'
import { HISTORY_EVENT } from './history-events.mts'
import { analyzeStaged, stagedSnapshot } from './history.mts'
import { synchronizeI18n } from './sync.mts'

// Whether the bot has caught up is asked of the staged index the same way the semantic gate
// reads it, so the two gates never disagree about which tree they are judging.
function stagedSynchronization(cwd: string, baseline: string) {
    const git = createGitAdapter({ cwd })
    return checkI18nSnapshot({
        cwd,
        baseline,
        localeDir: 'i18n',
        git,
        snapshot: stagedSnapshot(git, 'i18n'),
    })
}

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function fixture(initialSource = 'A', initialTarget = 'X') {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-enforcement-'))
    git(cwd, ['init', '-q'])
    git(cwd, ['config', 'user.name', 'Stage 10 Fixture'])
    git(cwd, ['config', 'user.email', 'stage10@example.test'])
    git(cwd, ['config', 'core.autocrlf', 'false'])
    const localeDir = join(cwd, 'i18n')
    mkdirSync(localeDir, { recursive: true })
    const write = (source: string, target: string, extra = {}) => {
        writeFileSync(join(localeDir, 'en.json'), JSON.stringify({ key: source }))
        writeFileSync(join(localeDir, 'de.json'), JSON.stringify({ key: target, ...extra }))
    }
    writeFileSync(join(localeDir, 'en.json'), JSON.stringify({ key: initialSource }))
    writeFileSync(join(localeDir, 'de.json'), JSON.stringify({ key: initialTarget }))
    git(cwd, ['add', '.'])
    git(cwd, ['commit', '-qm', 'baseline'])
    const baseline = git(cwd, ['rev-parse', 'HEAD'])
    return { cwd, baseline, write }
}

function multiFixture() {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-enforcement-multi-'))
    git(cwd, ['init', '-q'])
    git(cwd, ['config', 'user.name', 'Stage 10 Multi Fixture'])
    git(cwd, ['config', 'user.email', 'stage10-multi@example.test'])
    const localeDir = join(cwd, 'i18n')
    mkdirSync(localeDir, { recursive: true })
    const write = (source: string, values: Record<string, string>) => {
        writeFileSync(join(localeDir, 'en.json'), JSON.stringify({ key: source }))
        for (const locale of ['de', 'ru', 'uk']) {
            writeFileSync(
                join(localeDir, `${locale}.json`),
                JSON.stringify({ key: values[locale] })
            )
        }
    }
    write('A', { de: 'X', ru: 'X', uk: 'X' })
    git(cwd, ['add', '.'])
    git(cwd, ['commit', '-qm', 'baseline'])
    return { cwd, baseline: git(cwd, ['rev-parse', 'HEAD']), localeDir, write }
}

async function withFixture(callback: (value: ReturnType<typeof fixture>) => unknown) {
    const value = fixture()
    try {
        return await callback(value)
    } finally {
        rmSync(value.cwd, { recursive: true, force: true })
    }
}

test('unrelated staged paths skip history analysis', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'notes.txt'), 'unrelated')
        git(cwd, ['add', 'notes.txt'])
        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.skipped, true)
        assert.equal(result.pass, true)
    })
})

test('verify --staged ignores nested English and target files', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        const options = { cwd, baseline, localeDir: 'i18n' }
        const stdout: string[] = []
        const stderr: string[] = []
        const run = () =>
            runI18nEnforcement(['--staged'], {
                ...options,
                stdout: { write: (message) => stdout.push(message) },
                stderr: { write: (message) => stderr.push(message) },
            })

        mkdirSync(join(cwd, 'i18n', 'legacy'))
        writeFileSync(join(cwd, 'i18n', 'legacy', 'en.json'), '{')
        writeFileSync(join(cwd, 'i18n', 'legacy', 'de.json'), JSON.stringify({ key: 'Old' }))
        git(cwd, ['add', 'i18n/legacy'])
        assert.equal(run(), 0, stderr.join(''))
        assert.match(stdout.join(''), /skipped/u)

        write('B', '? X')
        git(cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        assert.equal(run(), 0, stderr.join(''))
        assert.match(stdout.join(''), /passed/u)
        assert.equal(stagedSynchronization(cwd, baseline).pass, true)

        writeFileSync(join(cwd, 'i18n', 'fr.json'), '{')
        git(cwd, ['add', 'i18n/fr.json'])
        const scoped = analyzeStaged({ ...options, localeId: 'de' })
        assert.deepEqual([...scoped.snapshot.locales.keys()], ['de'])
        assert.equal(scoped.snapshot.source.get('key'), 'B')
    })
})

test('moving a staged locale into a nested directory still counts as removing it', async () => {
    await withFixture(({ cwd, baseline }) => {
        mkdirSync(join(cwd, 'i18n', 'legacy'))
        renameSync(join(cwd, 'i18n', 'de.json'), join(cwd, 'i18n', 'legacy', 'de.json'))
        git(cwd, ['add', '-A'])
        assert.throws(
            () => checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }),
            /target locale is missing: de/u
        )
    })
})

test('staged English alone is valid, unsynchronized, and writes nothing', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('B', 'X')
        git(cwd, ['add', 'i18n/en.json'])
        write('B', '? X')
        const before = readFileSync(join(cwd, 'i18n', 'de.json'))

        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.ok(!result.skipped)
        assert.equal(result.pass, true)
        assert.equal(result.unsynchronized.length, 1)

        // Both gates judge the index. A synchronized worktree does not rescue it.
        assert.equal(stagedSynchronization(cwd, baseline).pass, false)
        assert.deepEqual(readFileSync(join(cwd, 'i18n', 'de.json')), before)
    })
})

test('canonical index passes despite a broken unstaged worktree file', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('B', '? X')
        git(cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        write('B', 'X')
        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, true)
    })
})

test('same-file staged blob purity reads the index, not the worktree', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: '! Old' }))
        git(cwd, ['add', 'i18n/de.json'])
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'X' }))

        // The indexed scaffold quotes superseded English: bot debt, so still valid data.
        assert.equal(checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }).pass, true)
        assert.equal(stagedSynchronization(cwd, baseline).pass, false)
    })
})

test('complete staged source and marker transition passes', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('B', '? X')
        git(cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, true)
    })
})

test('a staged new source key is valid alone and the scaffold settles synchronization', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'A', added: 'New' }))
        git(cwd, ['add', 'i18n/en.json'])
        assert.equal(checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }).pass, true)
        assert.equal(stagedSynchronization(cwd, baseline).pass, false)

        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'X', added: '! New' }))
        git(cwd, ['add', 'i18n/de.json'])
        assert.equal(checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }).pass, true)
        assert.equal(stagedSynchronization(cwd, baseline).pass, true)
    })
})

test('staged explicit review request remains canonical', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: '? X' }))
        git(cwd, ['add', 'i18n/de.json'])
        assert.equal(checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }).pass, true)
    })
})

test('partial multi-locale staging cannot be rescued by a synchronized worktree', async () => {
    const value = multiFixture()
    try {
        value.write('B', { de: '? X', ru: 'X', uk: 'X' })
        git(value.cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        value.write('B', { de: '? X', ru: '? X', uk: '? X' })
        assert.equal(stagedSynchronization(value.cwd, value.baseline).pass, false)
        git(value.cwd, ['add', 'i18n/ru.json', 'i18n/uk.json'])
        assert.equal(stagedSynchronization(value.cwd, value.baseline).pass, true)
    } finally {
        rmSync(value.cwd, { recursive: true, force: true })
    }
})

test('staged Edit and Pending Edit remain in their resulting states', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('A', '? X')
        git(cwd, ['add', 'i18n/de.json'])
        git(cwd, ['commit', '-qm', 'request review'])
        write('A', 'Y')
        git(cwd, ['add', 'i18n/de.json'])
        const edit = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.ok(!edit.skipped)
        assert.equal(edit.pass, true)
        assert.equal(edit.workflowSummary.targetContentEdits.length, 1)
        write('A', '? Y')
        git(cwd, ['add', 'i18n/de.json'])
        const pendingEdit = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.ok(!pendingEdit.skipped)
        assert.equal(pendingEdit.pass, true)
        assert.equal(pendingEdit.workflowSummary.targetContentEdits.length, 1)
    })
})

test('source-return clear requires the staged marker to be removed', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'B' }))
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: '? X' }))
        git(cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        git(cwd, ['commit', '-qm', 'source changed'])
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'A' }, null, 2))
        git(cwd, ['add', 'i18n/en.json'])
        git(cwd, ['commit', '-qm', 'source returned'])
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'A' }))
        git(cwd, ['add', 'i18n/en.json'])
        assert.equal(stagedSynchronization(cwd, baseline).pass, false)
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'X' }))
        git(cwd, ['add', 'i18n/de.json'])
        const cleared = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.ok(!cleared.skipped)
        assert.equal(cleared.pass, true)
        assert.equal(stagedSynchronization(cwd, baseline).pass, true)
        assert.equal(cleared.workflowSummary.sourceReturnClears.length, 1)
        assert.equal(cleared.workflowSummary.keeps.length, 0)
    })
})

test('incompatible Keep fails while the incompatible Pending state remains valid', async () => {
    const value = fixture()
    try {
        writeFileSync(join(value.cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'Hello {name}' }))
        git(value.cwd, ['add', 'i18n/en.json'])
        git(value.cwd, ['commit', '-qm', 'source changed'])
        writeFileSync(join(value.cwd, 'i18n', 'de.json'), JSON.stringify({ key: '? Hallo {user}' }))
        git(value.cwd, ['add', 'i18n/de.json'])
        assert.equal(
            checkStagedI18n({ cwd: value.cwd, baseline: value.baseline, localeDir: 'i18n' }).pass,
            true
        )
        writeFileSync(join(value.cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'Hallo {user}' }))
        git(value.cwd, ['add', 'i18n/de.json'])
        assert.throws(
            () => checkStagedI18n({ cwd: value.cwd, baseline: value.baseline, localeDir: 'i18n' }),
            /interpolation vars/u
        )
    } finally {
        rmSync(value.cwd, { recursive: true, force: true })
    }
})

test('obsolete human target content blocks checked-out enforcement', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ other: 'A' }))
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'X', other: '! A' }))
        assert.throws(
            () => checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' }),
            /cannot delete target-language content/u
        )
    })
})

test('relevant shallow history fails while unrelated staged work skips', async () => {
    const source = fixture()
    const clone = mkdtempSync(join(tmpdir(), 'lexmit-i18n-enforcement-shallow-'))
    try {
        source.write('B', 'X')
        git(source.cwd, ['add', 'i18n/en.json'])
        git(source.cwd, ['commit', '-qm', 'after baseline'])
        git(source.cwd, [
            'clone',
            '--quiet',
            '--depth',
            '1',
            `file:///${source.cwd.replaceAll('\\', '/')}`,
            clone,
        ])
        assert.equal(git(clone, ['rev-parse', '--is-shallow-repository']), 'true')
        writeFileSync(join(clone, 'notes.txt'), 'unrelated')
        git(clone, ['add', 'notes.txt'])
        assert.equal(
            checkStagedI18n({ cwd: clone, baseline: source.baseline, localeDir: 'i18n' }).skipped,
            true
        )
        writeFileSync(join(clone, 'i18n', 'en.json'), JSON.stringify({ key: 'C' }))
        git(clone, ['add', 'i18n/en.json'])
        assert.throws(
            () =>
                checkStagedI18n({
                    cwd: clone,
                    baseline: '1111111111111111111111111111111111111111',
                    localeDir: 'i18n',
                }),
            /Full i18n history|baseline|history/u
        )
    } finally {
        rmSync(source.cwd, { recursive: true, force: true })
        rmSync(clone, { recursive: true, force: true })
    }
})

test('checked-out enforcement follows the observable merged final tree', async () => {
    await withFixture(({ cwd, baseline }) => {
        const baseBranch = git(cwd, ['branch', '--show-current'])
        git(cwd, ['switch', '-c', 'translation-side'])
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'Y' }))
        git(cwd, ['add', 'i18n/de.json'])
        git(cwd, ['commit', '-qm', 'side translation'])
        git(cwd, ['switch', baseBranch])
        git(cwd, ['merge', '--no-ff', '-qm', 'merge translation-side', 'translation-side'])

        const result = checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, true)
        const merged = result.history.snapshot.locales.get('de')?.targets.get('key')
        assert.ok(merged?.kind === 'accepted')
        assert.equal(merged.targetText, 'Y')
    })
})

test('staged Keep is evaluated from the index, not the worktree', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('A', 'X')
        git(cwd, ['add', 'i18n/de.json'])
        write('A', '? X')
        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, true)
    })
})

test('Pending placeholder mismatch remains nonblocking', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'Hello {name}' }))
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: '? Hallo {user}' }))
        git(cwd, ['add', 'i18n/en.json', 'i18n/de.json'])
        const result = checkStagedI18n({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, true)
    })
})

test('working-tree checker is read-only and reports canonical drift', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('B', 'X')
        const before = readFileSync(join(cwd, 'i18n', 'de.json'))
        const result = checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, false)
        assert.deepEqual(readFileSync(join(cwd, 'i18n', 'de.json')), before)
    })
})

test('ordering drift fails even when semantic operations are empty', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ first: 'A', second: 'B' }))
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ second: 'B', first: 'A' }))
        const result = checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, false)
        assert.equal(result.operations[0]!.kind, 'serialization-drift')
    })
})

test('ordering drift between dotted keys that look numeric fails', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), '{"a.2":"A","a.1":"B"}')
        writeFileSync(join(cwd, 'i18n', 'de.json'), '{"a.1":"Y","a.2":"X"}')
        const result = checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' })
        assert.equal(result.pass, false)
        assert.equal(result.operations[0]!.kind, 'serialization-drift')
    })
})

// Each English file is committed with a matching German file, then the English value for the
// key under test changes. The comparison uses flattened keys and must handle each shape
// without crashing, dropping a key, or accessing the objects named by a key's first segment.
const FLAT_KEY_SHAPES = [
    { name: 'a key and a dotted child', en: { a: 'Apple', 'a.b': 'Banana' }, key: 'a.b' },
    { name: 'a dotted child before its parent', en: { 'a.b': 'Banana', a: 'Apple' }, key: 'a.b' },
    { name: 'a key and a deeper child', en: { a: 'Apple', 'a.b.c': 'Banana' }, key: 'a.b.c' },
    { name: 'empty segments', en: { 'a..b': 'Banana', 'a.': 'Y', '.a': 'Z' }, key: 'a..b' },
    {
        name: 'inherited names',
        en: { 'constructor.x': 'Banana', 'toString.y': 'Y' },
        key: 'constructor.x',
    },
    {
        name: 'a read-only inherited name',
        en: { 'constructor.name': 'Banana' },
        key: 'constructor.name',
    },
    { name: 'a __proto__ path', en: { '__proto__.p': 'Banana', a: 'A' }, key: '__proto__.p' },
    // A JavaScript object literal would set the prototype, so this one comes from JSON.
    {
        name: 'a __proto__ leaf',
        en: JSON.parse('{"__proto__":"Banana","a":"A"}'),
        key: '__proto__',
    },
]

for (const shape of FLAT_KEY_SHAPES) {
    test(`verify handles flattened keys with ${shape.name}`, () => {
        const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-flat-keys-'))
        try {
            git(cwd, ['init', '-q'])
            git(cwd, ['config', 'user.name', 'Flat Keys'])
            git(cwd, ['config', 'user.email', 'flat-keys@example.test'])
            git(cwd, ['config', 'commit.gpgsign', 'false'])
            git(cwd, ['config', 'core.autocrlf', 'false'])
            const localeDir = join(cwd, 'i18n')
            mkdirSync(localeDir)
            const english = JSON.stringify(shape.en)
            writeFileSync(join(localeDir, 'en.json'), english)
            writeFileSync(join(localeDir, 'de.json'), english.replace('"Banana"', '"Banane"'))
            git(cwd, ['add', '.'])
            git(cwd, ['commit', '-qm', 'baseline'])
            const baseline = git(cwd, ['rev-parse', 'HEAD'])
            const options = { cwd, baseline, localeDir: 'i18n' }
            const errors: string[] = []
            const run = (args: string[]) =>
                runI18nEnforcement(args, {
                    ...options,
                    stdout: { write() {} },
                    stderr: { write: (text: string) => errors.push(text) },
                })

            assert.equal(run([]), 0, errors.join(''))
            assert.equal(run(['--synchronized']), 0, errors.join(''))

            writeFileSync(join(localeDir, 'en.json'), english.replace('"Banana"', '"Bananas"'))
            git(cwd, ['add', 'i18n/en.json'])
            assert.equal(run(['--staged']), 0, errors.join(''))
            git(cwd, ['commit', '-qm', 'change English'])
            assert.equal(run([]), 0, errors.join(''))
            const stale = checkI18nSnapshot(options)
            assert.equal(stale.pass, false)
            assert.deepEqual(stale.operations, [
                { locale: 'de', key: shape.key, kind: 'review-requested' },
            ])

            synchronizeI18n({ ...options, i18nDir: localeDir })
            git(cwd, ['commit', '-qam', 'sync'])
            assert.equal(run(['--synchronized']), 0, errors.join(''))
            assert.equal(Object.hasOwn(Object.prototype, 'p'), false)
            assert.equal(Object.hasOwn(Object, 'x'), false)
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    })
}

test('malformed markers fail before producing a pass result', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: '? ' }))
        git(cwd, ['add', 'i18n/de.json'])
        assert.throws(
            () => checkStagedI18n({ cwd, baseline, localeDir: 'i18n' }),
            /marker|Pending|workflow/i
        )
    })
})

test('workflow summary classifies base-to-prospective events independently of validity', () => {
    const events = [
        ...Array.from({ length: 10 }, () => HISTORY_EVENT.KEEP),
        HISTORY_EVENT.SOURCE_TRIGGERED_PENDING,
        HISTORY_EVENT.PENDING_EDIT,
        HISTORY_EVENT.ACCEPTED_EDIT,
        HISTORY_EVENT.SCAFFOLD_CREATED,
        HISTORY_EVENT.SCAFFOLD_REFRESHED,
        HISTORY_EVENT.SOURCE_RETURN_CLEARED,
    ].map((kind, index) => ({ kind, locale: 'de', key: `key${index}` }))
    const summary = summarizeWorkflow({
        history: { prospectiveEvents: events },
        baseSnapshot: { locales: new Map() },
        currentSnapshot: { locales: new Map() },
    })
    assert.equal(summary.keeps.length, 10)
    assert.equal(summary.newlyPending.length, 1)
    assert.equal(summary.targetContentEdits.length, 2)
    assert.equal(summary.scaffoldsAdded.length, 1)
    assert.equal(summary.scaffoldsRefreshed.length, 1)
    assert.equal(summary.sourceReturnClears.length, 1)
    assert.match(formatWorkflowSummary(summary), /accepted unchanged \/ Keeps: 10/u)
})

test('an English-only change passes both contributor gates and fails only the writer gate', async () => {
    await withFixture(({ cwd, baseline, write }) => {
        write('B', 'X')
        const stdout = { write() {} }
        const stderr = { write() {} }
        const run = (args: string[]) =>
            runI18nEnforcement(args, { cwd, baseline, localeDir: 'i18n', stdout, stderr })

        assert.equal(run([]), 0)
        assert.equal(run(['--synchronized']), 1)
        git(cwd, ['add', 'i18n/en.json'])
        assert.equal(run(['--staged']), 0)
    })
})

test('synchronization checks the layout English uses', async () => {
    await withFixture(({ cwd, baseline }) => {
        writeFileSync(join(cwd, 'i18n', 'en.json'), JSON.stringify({ key: 'A', a: { b: 'B' } }))
        writeFileSync(join(cwd, 'i18n', 'de.json'), JSON.stringify({ key: 'X', 'a.b': 'Y' }))
        git(cwd, ['add', '.'])
        assert.deepEqual(stagedSynchronization(cwd, baseline).operations, [
            { locale: 'de', key: '<locale>', kind: 'serialization-drift' },
        ])
        synchronizeI18n({ cwd, baseline, localeDir: 'i18n', i18nDir: join(cwd, 'i18n') })
        assert.equal(checkI18nSnapshot({ cwd, baseline, localeDir: 'i18n' }).pass, true)
        assert.equal(stagedSynchronization(cwd, baseline).pass, false)
    })
})
