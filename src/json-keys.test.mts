import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectLocales } from './inspection.mts'
import { findKeyConflict } from './json-keys.mts'
import { checkI18nSemantics, checkStagedI18n } from './verify.mts'

test('a name repeated in one object is a duplicate key, also when escaped or nested', () => {
    assert.deepEqual(findKeyConflict('{"title":"One","title":"Two"}'), {
        type: 'duplicate-key',
        key: 'title',
        message: "duplicate key 'title'",
    })
    assert.equal(findKeyConflict('{"g":{"t":"1","t":"2"}}')?.key, 'g.t')
    assert.equal(findKeyConflict('{"a":"x","\\u0061":"y"}')?.key, 'a')
})

test('a dotted key and a nested key with the same flattened name conflict', () => {
    for (const text of [
        '{"a.b":"D","a":{"b":"N"}}',
        '{"a":{"b":"N"},"a.b":"D"}',
        '{"x":{"a.b":"D","a":{"b":"N"}}}',
    ]) {
        assert.match(
            findKeyConflict(text)?.message ?? '',
            /two entries that flatten to key '(x\.)?a\.b'/u
        )
    }
    assert.equal(findKeyConflict('{"a.b":{"c":"1"},"a":{"b.c":"2"}}')?.key, 'a.b.c')
    assert.equal(findKeyConflict('{"":{"x":"X"},"x":"Y"}')?.key, 'x')
})

test('distinct keys, arrays, primitives and quotes inside strings are no conflict', () => {
    for (const text of [
        '{"a":"x","a.b":"y"}',
        '{"a":{"b":"1"},"c":{"b":"2"}}',
        '{"a":["x","x"],"b":[{"k":"1"},{"k":"2"}]}',
        '{"a":"he said \\"b\\": {","b":"1"}',
        '{"a":1,"b":null,"c":true}',
    ]) {
        assert.equal(findKeyConflict(text), undefined, text)
    }
})

function withLocales(en: string, de: string, run: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'lexmit-json-keys-'))
    try {
        writeFileSync(join(dir, 'en.json'), en)
        writeFileSync(join(dir, 'de.json'), de)
        run(dir)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

test('check rejects an English file with a key conflict and names the key', () => {
    withLocales('{"title":"One","title":"Two"}', '{}', (dir) => {
        assert.throws(() => inspectLocales(dir), /: duplicate key 'title'/u)
    })
    withLocales('{"a.b":"Dotted","a":{"b":"Nested"}}', '{}', (dir) => {
        assert.throws(() => inspectLocales(dir), /two entries that flatten to key 'a\.b'/u)
    })
})

test('check reports a translation with a key conflict as an issue of its kind', () => {
    withLocales('{"title":"T"}', '{"title":"Eins","title":"Zwei"}', (dir) => {
        const inspection = inspectLocales(dir)
        assert.match(inspection.errors.join('\n'), /de\.json: duplicate key 'title'/u)
        assert.deepEqual(inspection.locales[0]!.issues, [
            { type: 'duplicate-key', key: 'title', detail: "duplicate key 'title'" },
        ])
    })
    withLocales('{"a":{"b":"B"}}', '{"a.b":"X","a":{"b":"Y"}}', (dir) => {
        assert.deepEqual(inspectLocales(dir).locales[0]!.issues, [
            { type: 'key-collision', key: 'a.b', detail: "two entries that flatten to key 'a.b'" },
        ])
    })
})

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

test('verify rejects a staged key conflict but replays an old one that was fixed', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-json-keys-verify-'))
    try {
        git(cwd, ['init', '-q'])
        git(cwd, ['config', 'user.name', 'Json Keys'])
        git(cwd, ['config', 'user.email', 'json-keys@example.test'])
        git(cwd, ['config', 'commit.gpgsign', 'false'])
        git(cwd, ['config', 'core.autocrlf', 'false'])
        mkdirSync(join(cwd, 'i18n'))
        const write = (en: string, de: string) => {
            writeFileSync(join(cwd, 'i18n', 'en.json'), en)
            writeFileSync(join(cwd, 'i18n', 'de.json'), de)
        }
        write('{"title":"T","other":"O"}', '{"title":"Titel","other":"Andere"}')
        git(cwd, ['add', '.'])
        git(cwd, ['commit', '-qm', 'baseline'])
        const options = { cwd, baseline: git(cwd, ['rev-parse', 'HEAD']), localeDir: 'i18n' }

        write('{"title":"T","other":"O"}', '{"title":"Titel","title":"? ","other":"Andere"}')
        assert.throws(() => checkI18nSemantics(options), /de\.json: duplicate key 'title'/u)
        write('{"title":"T","other":"O"}', '{"title":"Titel","other":"X","other":"Andere"}')
        assert.throws(() => checkI18nSemantics(options), /de\.json: duplicate key 'other'/u)
        git(cwd, ['add', '.'])
        assert.throws(() => checkStagedI18n(options), /de\.json: duplicate key 'other'/u)

        git(cwd, ['commit', '-qm', 'duplicate', '--no-verify'])
        write('{"title":"T","other":"O"}', '{"title":"Titel","other":"Andere"}')
        git(cwd, ['commit', '-qam', 'fix the duplicate', '--no-verify'])
        assert.equal(checkI18nSemantics(options).pass, true)

        git(cwd, ['commit', '-qm', 'tip', '--allow-empty'])
        for (const [target, key] of [
            ['{"title":"Titel","title":"? ","other":"Andere"}', 'title'],
            ['{"title":"Titel","title":"Titel","other":"? "}', 'other'],
        ]) {
            write('{"title":"T","other":"O"}', target!)
            git(cwd, ['commit', '-qam', 'duplicate', '--no-verify', '--amend'])
            const tip = git(cwd, ['rev-parse', 'HEAD'])
            assert.throws(
                () => checkI18nSemantics(options),
                new RegExp(
                    `de\\.json@${tip}: duplicate key 'title'\nMalformed target de\\.json@${tip} key '${key}'`,
                    'u'
                )
            )
        }
    } finally {
        rmSync(cwd, { recursive: true, force: true })
    }
})
