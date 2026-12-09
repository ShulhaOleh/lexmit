import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs, {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
    type PathOrFileDescriptor,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { handleLine } from './serve.mts'

const CLI = fileURLToPath(new URL('./cli.mts', import.meta.url))
const CONFIG = { localeDir: 'locales', contributorsFile: 'contributors.json' }
const VERSION = String(
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
)

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function writeJson(path: string, value: unknown) {
    writeFileSync(path, `${JSON.stringify(value, null, 4)}\n`)
}

function writeLocale(cwd: string, id: string, value: unknown) {
    writeJson(join(cwd, 'locales', `${id}.json`), value)
}

function readLocale(cwd: string, id: string) {
    return readFileSync(join(cwd, 'locales', `${id}.json`), 'utf8')
}

function commit(cwd: string, message: string) {
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-q', '-m', message])
}

function withRepo(
    en: Record<string, string>,
    de: Record<string, string>,
    run: (cwd: string) => Promise<void>
) {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-serve-'))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.name', 'Serve Test'])
    git(cwd, ['config', 'user.email', 'serve@example.test'])
    git(cwd, ['config', 'commit.gpgsign', 'false'])
    git(cwd, ['config', 'core.autocrlf', 'false'])
    mkdirSync(join(cwd, 'locales'))
    writeLocale(cwd, 'en', en)
    writeLocale(cwd, 'de', de)
    writeJson(join(cwd, 'lexmit.config.json'), CONFIG)
    commit(cwd, 'adopt')
    return run(cwd).finally(() => {
        // A failed assertion skips close(), so any server still running is stopped here.
        for (const child of children) child.kill()
        children.clear()
        rmSync(cwd, { recursive: true, force: true })
    })
}

const children = new Set<ReturnType<typeof spawn>>()

// One server process for the whole test, so successive requests go to the same running process.
function startServer(cwd: string, command = [process.execPath, CLI]) {
    const child = spawn(command[0]!, [...command.slice(1), 'serve', '--stdio'], { cwd })
    children.add(child)
    const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let next = 0
    return {
        async send(method: string, params: Record<string, unknown> = {}) {
            const id = String((next += 1))
            child.stdin.write(`${JSON.stringify({ v: 1, id, method, params })}\n`)
            return this.receive(id)
        },
        async raw(line: string) {
            child.stdin.write(`${line}\n`)
            return this.receive(undefined)
        },
        async receive(id: string | undefined) {
            const { value, done } = await responses.next()
            assert.equal(done, false, 'the server closed stdout')
            const response = JSON.parse(value)
            if (id !== undefined) assert.equal(response.id, id)
            return response
        },
        async close() {
            child.stdin.end()
            const code = await new Promise((done) => child.on('close', done))
            assert.equal(code, 0)
        },
    }
}

test('serve without --stdio prints its usage and exits 2', () => {
    const result = spawnSync(process.execPath, [CLI, 'serve'], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'Usage: lexmit serve --stdio\n')
})

test('serve exits quietly with 141 when its reply pipe closes', { timeout: 30000 }, async () => {
    await withRepo({ title: 'Mods' }, {}, async (cwd) => {
        const child = spawn(process.execPath, [CLI, 'serve', '--stdio'], { cwd })
        children.add(child)
        let stderr = ''
        child.stderr.on('data', (chunk) => (stderr += chunk))
        child.stdout.destroy()
        child.stdin.write(`${JSON.stringify({ v: 1, id: '1', method: 'info', params: {} })}\n`)
        const [status] = await once(child, 'close')
        assert.deepEqual([status, stderr], [141, ''])
    })
})

test('review and translate report a broken locale file the same way', async () => {
    await withRepo({ title: 'Mods', other: 'O' }, { title: 'Mods', other: 'O2' }, async (cwd) => {
        const server = startServer(cwd)
        const key = 'title\\nNext: section'
        for (const [text, type] of [
            [`{"${key}":"X","${key}":"Y","title":"T","other":"O2"}`, 'duplicate-key'],
            ['{"title":"X",}', 'invalid-json'],
        ]) {
            writeFileSync(join(cwd, 'locales', 'de.json'), text!)
            for (const method of ['review.list', 'translate.list']) {
                const { error } = await server.send(method, { locale: 'de' })
                assert.equal(error.code, 'locale-invalid')
                assert.equal(error.details.issues[0].type, type)
                assert.doesNotMatch(error.message, /lexmit translate/u)
                if (type === 'duplicate-key') assert.match(error.message, /Next: section/u)
            }
        }
        await server.close()
    })
})

test('a linked locale file is refused, not read or replaced', async () => {
    await withRepo({ title: 'Mods' }, {}, async (cwd) => {
        const outside = mkdtempSync(join(tmpdir(), 'lexmit-serve-outside-'))
        try {
            const server = startServer(cwd)
            const listed = (await server.send('translate.list', { locale: 'de' })).result
            const path = join(cwd, 'locales', 'de.json')
            writeFileSync(join(outside, 'de.json'), '{"title":"OUTSIDE"}')
            rmSync(path)
            symlinkSync(join(outside, 'de.json'), path)
            const { error } = await server.send('translate.list', { locale: 'de' })
            assert.equal(error.code, 'locale-invalid')
            assert.match(error.message, /de\.json is a symbolic link/u)
            assert.doesNotMatch(error.message, /OUTSIDE/u)
            const drafts = [{ key: 'title', text: 'Titel' }]
            const saved = await server.send('translate.save', {
                locale: 'de',
                snapshot: listed.snapshot,
                drafts,
            })
            assert.equal(saved.error.code, 'snapshot-stale')
            rmSync(join(cwd, 'locales', 'en.json'))
            symlinkSync(join(outside, 'de.json'), join(cwd, 'locales', 'en.json'))
            const english = await server.send('translate.list', { locale: 'de' })
            assert.match(english.error.message, /en\.json is a symbolic link/u)
            await server.close()
            assert.equal(lstatSync(path).isSymbolicLink(), true)
            assert.equal(readFileSync(join(outside, 'de.json'), 'utf8'), '{"title":"OUTSIDE"}')
        } finally {
            rmSync(outside, { recursive: true, force: true })
        }
    })
})

test('bad requests get errors and the server keeps going', async () => {
    await withRepo({ title: 'Mods' }, {}, async (cwd) => {
        const server = startServer(cwd)
        const notJson = await server.raw('not json')
        assert.deepEqual([notJson.id, notJson.error.code], [null, 'invalid-request'])
        const version = await server.raw('{"v":2,"id":"x","method":"translate.list"}')
        assert.deepEqual([version.id, version.error.code], ['x', 'unsupported-version'])
        assert.equal((await server.send('nope')).error.code, 'unknown-method')
        assert.equal((await server.send('toString')).error.code, 'unknown-method')
        const method = await server.raw('{"v":1,"id":"m","method":5}')
        assert.deepEqual([method.id, method.error.code], ['m', 'invalid-request'])
        mkdirSync(join(cwd, 'locales', 'fr.json'))
        const folder = await server.send('translate.list', { locale: 'fr' })
        assert.equal(folder.error.code, 'locale-invalid')
        assert.equal(folder.error.details.issues[0].type, 'invalid-json')
        rmSync(join(cwd, 'locales', 'fr.json'), { recursive: true })
        const path = await server.send('translate.list', { locale: '../x' })
        assert.equal(path.error.code, 'invalid-locale-id')
        assert.equal((await server.send('translate.list', {})).error.code, 'invalid-request')
        assert.equal(
            (await server.send('translate.list', { locale: 'en' })).error.code,
            'source-locale'
        )
        const listed = await server.send('translate.list', { locale: 'de' })
        assert.deepEqual(
            listed.result.entries.map((entry: { keys: string[] }) => entry.keys),
            [['title']]
        )
        await server.close()
    })
})

test('info gives the version and every method, with no project around it', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-serve-info-'))
    try {
        const server = startServer(cwd)
        assert.deepEqual((await server.send('info')).result, {
            version: VERSION,
            methods: [
                'info',
                'translate.list',
                'translate.validate',
                'translate.save',
                'review.list',
                'review.validate',
                'review.save',
                'accepted.list',
                'accepted.validate',
                'accepted.save',
            ],
        })
        await server.close()
    } finally {
        for (const child of children) child.kill()
        children.clear()
        rmSync(cwd, { recursive: true, force: true })
    }
})

test('translate returns placeholder problems as data and saves a pair only with both forms', async () => {
    const en = { title: 'Mods for {game}', count: '{count} mods', countSingle: 'One mod' }
    await withRepo(en, {}, async (cwd) => {
        const server = startServer(cwd)
        const listed = (await server.send('translate.list', { locale: 'de' })).result
        assert.deepEqual(listed.entries[1], {
            kind: 'pair',
            keys: ['countSingle', 'count'],
            positions: { countSingle: 3, count: 2 },
            source: { countSingle: 'One mod', count: '{count} mods' },
            placeholders: { countSingle: [], count: ['count'] },
            placeholderTokens: { countSingle: [], count: ['{count}'] },
        })

        const invalid = await server.send('translate.validate', {
            locale: 'de',
            drafts: [{ key: 'title', text: 'Mods' }],
        })
        assert.deepEqual(invalid.result, {
            kind: 'invalid',
            problems: [
                {
                    key: 'title',
                    problem: { code: 'missing-placeholder', names: ['game'], tokens: ['{game}'] },
                },
            ],
        })
        const half = await server.send('translate.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            drafts: [{ key: 'count', text: '{count} Mods' }],
        })
        assert.deepEqual(
            [half.result.kind, half.result.missing],
            ['pair-incomplete', 'countSingle']
        )
        assert.equal(half.result.snapshot, listed.snapshot)
        const neither = await server.send('translate.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            drafts: [
                { key: 'count', text: '' },
                { key: 'countSingle', text: ' ' },
            ],
        })
        assert.deepEqual(neither.result, { kind: 'skip', snapshot: listed.snapshot })
        assert.equal(readLocale(cwd, 'de'), '{}\n')

        // Unicode positions are UTF-16 offsets into the draft: the emoji takes two.
        const unicode = await server.send('translate.validate', {
            locale: 'de',
            drafts: [{ key: 'title', text: '\u{1F600}\u0007 Mods für {game}' }],
        })
        assert.equal(unicode.result.problems[0].problem.finding.position, 2)

        const saved = await server.send('translate.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            drafts: [
                { key: 'count', text: '{count} Mods' },
                { key: 'countSingle', text: 'Ein Mod' },
            ],
        })
        assert.deepEqual(saved.result.kind, 'saved')
        assert.notEqual(saved.result.snapshot, listed.snapshot)
        assert.deepEqual(JSON.parse(readLocale(cwd, 'de')), {
            count: '{count} Mods',
            countSingle: 'Ein Mod',
        })
        const after = (await server.send('translate.list', { locale: 'de' })).result
        assert.deepEqual(
            after.entries.map((entry: { keys: string[] }) => entry.keys),
            [['title']]
        )
        await server.close()
    })
})

test('translate lists and saves past scaffolds left over from an English change', async () => {
    const en = { first: 'First', second: 'Second', gone: 'Gone' }
    const de = { first: '! First', second: '! Second', gone: '! Gone' }
    await withRepo(en, de, async (cwd) => {
        writeLocale(cwd, 'en', { first: 'New first', second: 'Second' })
        commit(cwd, 'english')
        const server = startServer(cwd)
        const listed = (await server.send('translate.list', { locale: 'de' })).result
        assert.deepEqual(
            listed.entries.map((entry: { source: object }) => entry.source),
            [{ first: 'New first' }, { second: 'Second' }]
        )

        const saved = await server.send('translate.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            drafts: [{ key: 'second', text: 'Zweite' }],
        })
        assert.equal(saved.result.kind, 'saved')
        assert.deepEqual(JSON.parse(readLocale(cwd, 'de')), { first: '! First', second: 'Zweite' })
        await server.close()

        commit(cwd, 'translate')
        const verify = spawnSync(process.execPath, [CLI, 'verify'], { cwd, encoding: 'utf8' })
        assert.equal(verify.status, 0, verify.stderr)
    })
})

test('lists give placeholder tokens with the braces English uses', async () => {
    await withRepo(
        { a: 'Version {{version}} by {name}', b: 'Hi {x}' },
        { b: 'Hallo {x}' },
        async (cwd) => {
            const server = startServer(cwd)
            const missing = (await server.send('translate.list', { locale: 'de' })).result
            assert.deepEqual(missing.entries[0].placeholders, { a: ['name', 'version'] })
            assert.deepEqual(missing.entries[0].placeholderTokens, {
                a: ['{name}', '{{version}}'],
            })

            writeLocale(cwd, 'en', { a: 'Version {{version}} by {name}', b: 'Hi {{x}}' })
            commit(cwd, 'change braces')
            const review = (await server.send('review.list', { locale: 'de' })).result
            assert.equal(review.entries[0].key, 'b')
            assert.deepEqual(review.entries[0].placeholderTokens, ['{{x}}'])
            assert.deepEqual(review.entries[0].placeholders, {
                missing: ['x'],
                unexpected: ['x'],
                missingTokens: ['{{x}}'],
                unexpectedTokens: ['{x}'],
                compatible: false,
            })
            assert.deepEqual(review.entries[0].keep, {
                available: false,
                reason: 'placeholder-mismatch',
            })
            await server.close()
        }
    )
})

test('accepted translations can be edited, and the edit stays accepted once committed', async () => {
    await withRepo(
        { a: 'Hello', b: 'Bye {name}' },
        { a: 'Hallo', b: 'Tschüss {name}' },
        async (cwd) => {
            const server = startServer(cwd)
            const listed = (await server.send('accepted.list', { locale: 'de' })).result
            assert.deepEqual(listed.entries[1], {
                key: 'b',
                position: 2,
                source: 'Bye {name}',
                target: 'Tschüss {name}',
                placeholderTokens: ['{name}'],
                unicode: [],
            })

            const validate = async (key: string, text: string) =>
                (await server.send('accepted.validate', { locale: 'de', key, text })).result
            assert.deepEqual(await validate('a', 'Hallo'), { kind: 'skip' })
            assert.deepEqual(await validate('a', '  '), { kind: 'skip' })
            assert.deepEqual(await validate('a', 'Servus'), { kind: 'write' })
            assert.deepEqual((await validate('a', '? Servus')).problems, [
                { code: 'reserved-prefix' },
            ])
            assert.deepEqual((await validate('b', 'Tschüss {{name}}')).problems, [
                { code: 'missing-placeholder', names: ['name'], tokens: ['{name}'] },
                { code: 'unexpected-placeholder', names: ['name'], tokens: ['{{name}}'] },
            ])

            const saved = await server.send('accepted.save', {
                locale: 'de',
                snapshot: listed.snapshot,
                key: 'a',
                text: 'Servus',
            })
            assert.deepEqual(saved.result.kind, 'saved')
            assert.deepEqual(JSON.parse(readLocale(cwd, 'de')), {
                a: 'Servus',
                b: 'Tschüss {name}',
            })
            const stale = await server.send('accepted.save', {
                locale: 'de',
                snapshot: listed.snapshot,
                key: 'b',
                text: 'Ciao {name}',
            })
            assert.equal(stale.error.code, 'snapshot-stale')

            commit(cwd, 'edit accepted')
            const check = spawnSync(process.execPath, [CLI, 'check', 'de'], {
                cwd,
                encoding: 'utf8',
            })
            assert.equal(check.status, 0, check.stderr)
            assert.match(check.stdout, /2 accepted, 0 review/u)
            const verify = spawnSync(process.execPath, [CLI, 'verify'], { cwd, encoding: 'utf8' })
            assert.equal(verify.status, 0, verify.stderr)

            writeLocale(cwd, 'en', { a: 'Hello there', b: 'Bye {name}' })
            commit(cwd, 'change English')
            const after = (await server.send('accepted.list', { locale: 'de' })).result
            assert.deepEqual(
                after.entries.map((entry: { key: string }) => entry.key),
                ['b']
            )
            const moved = await server.send('accepted.save', {
                locale: 'de',
                snapshot: after.snapshot,
                key: 'a',
                text: 'Hallo da',
            })
            assert.equal(moved.error.code, 'entry-not-found')
            await server.close()
        }
    )
})

test('review and accepted entries name the singular and plural pairs of their key', async () => {
    const en = { a: '{count} mods', aSingle: 'One mod', aSingleSingle: 'Just one', z: 'Zed' }
    const de = { a: '{count} Mods', aSingle: 'Ein Mod', aSingleSingle: 'Nur einer', z: 'Zett' }
    await withRepo(en, de, async (cwd) => {
        writeLocale(cwd, 'en', { ...en, a: '{count} mod packs' })
        commit(cwd, 'change English')
        const server = startServer(cwd)
        const outer = { single: 'aSingle', plural: 'a' }
        const inner = { single: 'aSingleSingle', plural: 'aSingle' }

        const review = (await server.send('review.list', { locale: 'de' })).result
        assert.deepEqual(
            review.entries.map((entry: { key: string; pairs?: object }) => [
                entry.key,
                entry.pairs,
            ]),
            [['a', [outer]]]
        )
        const accepted = (await server.send('accepted.list', { locale: 'de' })).result
        assert.deepEqual(
            accepted.entries.map((entry: { key: string; pairs?: object }) => [
                entry.key,
                entry.pairs,
            ]),
            [
                ['aSingle', [outer, inner]],
                ['aSingleSingle', [inner]],
                ['z', undefined],
            ]
        )
        assert.equal('pairs' in accepted.entries[2], false)
        await server.close()
    })
})

test('an accepted edit that would return the key to Review is refused', async () => {
    await withRepo({ a: 'Hello' }, { a: 'Hallo' }, async (cwd) => {
        writeLocale(cwd, 'en', { a: 'Hello again' })
        commit(cwd, 'change English')
        const server = startServer(cwd)
        const review = (await server.send('review.list', { locale: 'de' })).result
        const edited = await server.send('review.save', {
            locale: 'de',
            snapshot: review.snapshot,
            key: 'a',
            action: 'edit',
            text: 'Servus',
        })
        assert.equal(edited.result.kind, 'saved')
        const listed = (await server.send('accepted.list', { locale: 'de' })).result
        assert.deepEqual(
            listed.entries.map((entry: { key: string }) => entry.key),
            ['a']
        )
        const back = await server.send('accepted.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            key: 'a',
            text: 'Hallo',
        })
        assert.deepEqual(back.result.problems, [{ code: 'review-required' }])
        assert.deepEqual(JSON.parse(readLocale(cwd, 'de')), { a: 'Servus' })
        const fixed = await server.send('accepted.validate', {
            locale: 'de',
            key: 'a',
            text: 'Servus!',
        })
        assert.deepEqual(fixed.result, { kind: 'write' })
        await server.close()
    })
})

test('review refuses a Keep that leaves Git no change, accepts it once the marker is committed, and Skip writes nothing', async () => {
    await withRepo(
        { a: 'Hello', b: 'Bye {name}' },
        { a: 'Hallo', b: 'Tschüss {name}' },
        async (cwd) => {
            writeLocale(cwd, 'en', { a: 'Hello there', b: 'See you {name}' })
            commit(cwd, 'change English')
            const server = startServer(cwd)
            const blocked = (await server.send('review.list', { locale: 'de' })).result
            assert.deepEqual(blocked.entries[0].keep, {
                available: false,
                reason: 'no-acceptance-diff',
                remediation: 'sync-and-commit',
            })
            assert.equal(blocked.entries[0].lastAcceptedSource, 'Hello')
            const untouched = readLocale(cwd, 'de')
            const refused = await server.send('review.save', {
                locale: 'de',
                snapshot: blocked.snapshot,
                key: 'a',
                action: 'keep',
            })
            assert.deepEqual(refused.result.problems, [
                { code: 'no-acceptance-diff', remediation: 'sync-and-commit' },
            ])
            assert.equal(readLocale(cwd, 'de'), untouched)

            execFileSync(process.execPath, [CLI, 'sync'], { cwd, stdio: 'pipe' })
            commit(cwd, 'review markers')
            const listed = (await server.send('review.list', { locale: 'de' })).result
            assert.deepEqual(listed.entries[0].keep, { available: true })

            const before = readLocale(cwd, 'de')
            const skipped = await server.send('review.save', {
                locale: 'de',
                snapshot: listed.snapshot,
                key: 'a',
                action: 'skip',
            })
            assert.equal(skipped.result.kind, 'skipped')
            assert.equal(skipped.result.snapshot, listed.snapshot)
            assert.equal(readLocale(cwd, 'de'), before)

            const kept = await server.send('review.save', {
                locale: 'de',
                snapshot: listed.snapshot,
                key: 'a',
                action: 'keep',
            })
            assert.equal(kept.result.kind, 'saved')
            const invalid = await server.send('review.validate', {
                locale: 'de',
                key: 'b',
                action: 'edit',
                text: 'Bis bald',
            })
            assert.deepEqual(invalid.result.problems, [
                { code: 'missing-placeholder', names: ['name'], tokens: ['{name}'] },
            ])
            const textless = { locale: 'de', key: 'b', action: 'edit' }
            const textError = {
                code: 'invalid-request',
                message: "Parameter 'text' must be a string",
            }
            assert.deepEqual((await server.send('review.validate', textless)).error, textError)
            const untouchedBeforeEdit = readLocale(cwd, 'de')
            assert.deepEqual(
                (await server.send('review.save', { ...textless, snapshot: kept.result.snapshot }))
                    .error,
                textError
            )
            assert.equal(readLocale(cwd, 'de'), untouchedBeforeEdit)
            const unknownKeep = { locale: 'de', key: 'nope', action: 'keep', text: 0 }
            assert.equal(
                (await server.send('review.validate', unknownKeep)).error.code,
                'entry-not-found'
            )
            const badKeepText = { locale: 'de', key: 'b', action: 'keep', text: 0 }
            assert.deepEqual((await server.send('review.validate', badKeepText)).error, textError)
            const edited = await server.send('review.save', {
                locale: 'de',
                snapshot: kept.result.snapshot,
                key: 'b',
                action: 'edit',
                text: 'Bis bald {name}',
            })
            assert.equal(edited.result.kind, 'saved')
            assert.deepEqual(JSON.parse(readLocale(cwd, 'de')), {
                a: 'Hallo',
                b: 'Bis bald {name}',
            })
            await server.close()
        }
    )
})

test('a stale save is refused after any change to English, the locale, the config or HEAD', async () => {
    await withRepo({ title: 'Mods', other: 'Other' }, {}, async (cwd) => {
        const server = startServer(cwd)
        const changes = [
            () => writeLocale(cwd, 'en', { title: 'Mods', other: 'Others' }),
            () => writeLocale(cwd, 'de', { other: 'Andere' }),
            () => writeJson(join(cwd, 'lexmit.config.json'), { ...CONFIG, maintainers: [] }),
            () => commit(cwd, 'move HEAD'),
            () => rmSync(join(cwd, 'lexmit.config.json')),
        ]
        for (const change of changes) {
            const { snapshot } = (await server.send('translate.list', { locale: 'de' })).result
            change()
            // The refused save keeps any edit made to the locale in between.
            const before = readLocale(cwd, 'de')
            const refused = await server.send('translate.save', {
                locale: 'de',
                snapshot,
                drafts: [{ key: 'title', text: 'Mods' }],
            })
            assert.equal(refused.error.code, 'snapshot-stale')
            assert.equal(readLocale(cwd, 'de'), before)
        }
        await server.close()
    })
})

test('review.list follows a replaced adopting commit without a restart', async () => {
    await withRepo({ a: 'Hello' }, { a: 'Hallo' }, async (cwd) => {
        const server = startServer(cwd)
        assert.deepEqual((await server.send('review.list', { locale: 'de' })).result.entries, [])

        // Replace the history: the config is now added by a different commit.
        git(cwd, ['checkout', '-q', '--orphan', 'other'])
        commit(cwd, 'adopt again')
        writeLocale(cwd, 'en', { a: 'Hello there' })
        commit(cwd, 'change English')
        const listed = (await server.send('review.list', { locale: 'de' })).result
        assert.deepEqual(
            listed.entries.map((entry: { key: string }) => entry.key),
            ['a']
        )
        await server.close()
    })
})

const bun = spawnSync('bun', ['--version'], { encoding: 'utf8' })
test(
    'the compiled binary serves JSON and runs one-shot commands',
    { skip: bun.status !== 0 },
    async () => {
        await withRepo({ title: 'Mods' }, {}, async (cwd) => {
            const binary = join(mkdtempSync(join(tmpdir(), 'lexmit-binary-')), 'lexmit')
            try {
                const flags = ['--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig']
                execFileSync('bun', ['build', '--compile', ...flags, CLI, '--outfile', binary], {
                    stdio: 'pipe',
                })
                // Without these flags, Bun 1.4.5 runs the repository's bunfig.toml preload
                // in the sidecar. The preload leaves a file so the test can detect it.
                writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
                writeFileSync(
                    join(cwd, 'preload.ts'),
                    'require("node:fs").writeFileSync("preloaded", "")\n'
                )
                const server = startServer(cwd, [binary])
                const listed = await server.send('translate.list', { locale: 'de' })
                assert.equal(listed.result.entries.length, 1)
                assert.equal((await server.send('info')).result.version, VERSION)
                await server.close()
                const version = execFileSync(binary, ['--version'], { cwd, encoding: 'utf8' })
                assert.equal(version, `${VERSION}\n`)
                const status = execFileSync(binary, ['status'], { cwd, encoding: 'utf8' })
                assert.match(status, /Deutsch \(de\)/u)
                const check = spawnSync(binary, ['check'], { cwd, encoding: 'utf8' })
                assert.equal(check.status, 0, check.stderr)
                assert.match(check.stdout, /de: 0\/1/u)
                const init = spawnSync(binary, ['init', '--no-prompt', '--dry-run'], {
                    cwd,
                    encoding: 'utf8',
                })
                assert.equal(init.status, 0, init.stderr)
                const versionLine = init.stdout
                    .split('\n')
                    .find((line) => line.startsWith('lexmit '))
                assert.equal(versionLine?.split(/\s+/u)[1], VERSION)
                assert.equal(readdirSync(cwd).includes('preloaded'), false)
            } finally {
                rmSync(join(binary, '..'), { recursive: true, force: true })
            }
        })
    }
)

// These run the server in this process, so a hook in fs can change a file at the exact moment
// between two steps of a save.
function sendInProcess(cwd: string, method: string, params: Record<string, unknown>) {
    return handleLine(cwd, JSON.stringify({ v: 1, id: '1', method, params })) as {
        result?: { snapshot: string; kind?: string }
        error?: { code: string }
    }
}

test('an edit that lands after the temp file is written is not overwritten', async () => {
    await withRepo({ title: 'Mods', other: 'Other' }, {}, async (cwd) => {
        const de = join(cwd, 'locales', 'de.json')
        const { snapshot } = sendInProcess(cwd, 'translate.list', { locale: 'de' }).result!
        const write = fs.writeFileSync
        fs.writeFileSync = ((path: PathOrFileDescriptor, ...rest: unknown[]) => {
            ;(write as (...args: unknown[]) => void)(path, ...rest)
            if (String(path).endsWith('.tmp')) write(de, '{\n    "other": "Andere"\n}\n')
        }) as typeof fs.writeFileSync
        let response
        try {
            response = sendInProcess(cwd, 'translate.save', {
                locale: 'de',
                snapshot,
                drafts: [{ key: 'title', text: 'Mods' }],
            })
        } finally {
            fs.writeFileSync = write
        }
        assert.equal(response.error?.code, 'snapshot-stale')
        assert.equal(readLocale(cwd, 'de'), '{\n    "other": "Andere"\n}\n')
        assert.deepEqual(
            readdirSync(join(cwd, 'locales')).filter((name) => name.endsWith('.tmp')),
            []
        )
    })
})

// Bun does not rebind named node:fs imports after syncBuiltinESMExports, so the hook can't
// reach the config reads there. Node runs this test.
const rebindsBuiltins = process.versions.bun === undefined
test(
    'a config deleted after the save check is reported as stale',
    { skip: !rebindsBuiltins },
    async () => {
        await withRepo({ title: 'Mods' }, {}, async (cwd) => {
            const { snapshot } = sendInProcess(cwd, 'translate.list', { locale: 'de' }).result!
            // The save reads the config twice for its check, then again to plan.
            const config = join(cwd, 'lexmit.config.json')
            const read = fs.readFileSync
            let reads = 0
            fs.readFileSync = ((path: PathOrFileDescriptor, ...rest: unknown[]) => {
                if (String(path) === config && ++reads === 3) rmSync(config)
                return (read as (...args: unknown[]) => unknown)(path, ...rest)
            }) as typeof fs.readFileSync
            syncBuiltinESMExports()
            let response
            try {
                response = sendInProcess(cwd, 'translate.save', {
                    locale: 'de',
                    snapshot,
                    drafts: [{ key: 'title', text: 'Mods' }],
                })
            } finally {
                fs.readFileSync = read
                syncBuiltinESMExports()
            }
            assert.equal(reads, 3)
            assert.equal(response.error?.code, 'snapshot-stale')
        })
    }
)

test('listing never reads a linked locale file', { skip: !rebindsBuiltins }, async () => {
    await withRepo({ title: 'Mods' }, {}, async (cwd) => {
        const path = join(cwd, 'locales', 'de.json')
        rmSync(path)
        symlinkSync(join(cwd, 'lexmit.config.json'), path)
        const read = fs.readFileSync
        const paths: string[] = []
        fs.readFileSync = ((file: PathOrFileDescriptor, ...rest: unknown[]) => {
            paths.push(String(file))
            return (read as (...args: unknown[]) => unknown)(file, ...rest)
        }) as typeof fs.readFileSync
        syncBuiltinESMExports()
        let response
        try {
            response = sendInProcess(cwd, 'translate.list', { locale: 'de' })
        } finally {
            fs.readFileSync = read
            syncBuiltinESMExports()
        }
        assert.equal(response.error?.code, 'locale-invalid')
        assert.equal(paths.includes(path), false)
    })
})

test('a linked config still makes a listed snapshot stale when it changes', async () => {
    await withRepo({ title: 'Mods' }, {}, async (cwd) => {
        const config = join(cwd, 'lexmit.config.json')
        const target = join(cwd, 'config-target.json')
        fs.renameSync(config, target)
        symlinkSync(target, config)
        const server = startServer(cwd)
        const listed = (await server.send('translate.list', { locale: 'de' })).result
        writeFileSync(target, `${readFileSync(target, 'utf8')}\n`)
        const drafts = [{ key: 'title', text: 'Titel' }]
        const saved = await server.send('translate.save', {
            locale: 'de',
            snapshot: listed.snapshot,
            drafts,
        })
        assert.equal(saved.error.code, 'snapshot-stale')
        await server.close()
    })
})
