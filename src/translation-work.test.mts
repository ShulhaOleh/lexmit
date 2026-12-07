import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectLocales } from './inspection.mts'
import {
    draftProblems,
    pairDecision,
    planTranslation,
    translationUnits,
    type TranslationUnit,
} from './translation-work.mts'

const ENGLISH = {
    title: 'Mods for {game}',
    count: '{count} mods',
    countSingle: 'One mod',
    files: '{count} files',
    filesSingle: 'One file',
}

function inspect(de: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'lexmit-translation-work-'))
    try {
        writeFileSync(join(dir, 'en.json'), JSON.stringify(ENGLISH))
        writeFileSync(join(dir, 'de.json'), JSON.stringify(de))
        const inspection = inspectLocales(dir, 'de')
        return { inspection, locale: inspection.locales[0]! }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

test('translation units pair both missing forms and give a lone form its counterpart', () => {
    const { inspection, locale } = inspect({ filesSingle: 'Eine Datei' })
    assert.deepEqual(translationUnits(locale.missingKeys, inspection.pairedKeys), [
        { kind: 'single', key: 'title', position: 1 },
        {
            kind: 'pair',
            plural: 'count',
            single: 'countSingle',
            positions: { count: 2, countSingle: 3 },
        },
        { kind: 'single', key: 'files', position: 4, counterpart: 'filesSingle' },
    ])
})

test('pair positions follow their keys, not numeric order', () => {
    const units = translationUnits(['a', 'other', 'aSingle'], [['a', 'aSingle']])
    assert.deepEqual(units, [
        { kind: 'pair', plural: 'a', single: 'aSingle', positions: { aSingle: 3, a: 1 } },
        { kind: 'single', key: 'other', position: 2 },
    ])
})

test('a placeholder with different delimiters is both missing and unexpected', () => {
    for (const draft of ['Passt {version}.', 'Passt {{{version}}}.', 'Passt {{version}.']) {
        const [missing, unexpected] = draftProblems('Matches {{version}}.', draft)
        assert.deepEqual(missing, {
            code: 'missing-placeholder',
            names: ['version'],
            tokens: ['{{version}}'],
        })
        assert.equal(unexpected!.code, 'unexpected-placeholder')
    }
    assert.deepEqual(draftProblems('Matches {{version}}.', 'Passt {{version}}.'), [])
})

test('draft problems are data, in the order the CLI reports them', () => {
    const all = draftProblems('Mods for {game}', 'Mods\u0007 für {spiel}')
    assert.deepEqual(
        all.map((problem) => problem.code),
        ['missing-placeholder', 'unexpected-placeholder', 'unsafe-unicode']
    )
    assert.deepEqual(all.slice(0, 2), [
        { code: 'missing-placeholder', names: ['game'], tokens: ['{game}'] },
        { code: 'unexpected-placeholder', names: ['spiel'], tokens: ['{spiel}'] },
    ])
    assert.deepEqual(draftProblems('Mods', '? Mods'), [{ code: 'reserved-prefix' }])
    assert.equal(draftProblems('Mods', '! ')[0]!.code, 'invalid-marker')
    // A bidi control is only a warning in a translation, so this uses a hard control character.
    const [unicode] = draftProblems('Mods', 'Mo\u0007ds')
    assert.equal(unicode!.code, 'unsafe-unicode')
    assert.deepEqual(draftProblems('Mods for {game}', 'Mods für {game}'), [])
})

test('a pair is saved with both forms or skipped with neither', () => {
    assert.equal(pairDecision('Mods', 'Ein Mod'), 'save')
    assert.equal(pairDecision(null, null), 'skip')
    assert.equal(pairDecision('Mods', null), 'incomplete')
    assert.equal(pairDecision(null, 'Ein Mod'), 'incomplete')
})

test('a pair plan writes both drafts, skips with no drafts, and refuses one draft', () => {
    const { inspection, locale } = inspect({})
    const pair = translationUnits(locale.missingKeys, inspection.pairedKeys)[1]!
    const before = JSON.stringify(locale)

    const both = planTranslation(inspection, locale, pair, {
        count: '{count} Mods',
        countSingle: 'Ein Mod',
    })
    assert.equal(both.kind, 'write')
    if (both.kind === 'write') {
        assert.equal(both.bundle.count, '{count} Mods')
        assert.equal(both.bundle.countSingle, 'Ein Mod')
        assert.ok(!both.next.missingKeys.includes('count'))
    }
    assert.deepEqual(planTranslation(inspection, locale, pair, { count: ' ', countSingle: '' }), {
        kind: 'skip',
    })
    assert.deepEqual(planTranslation(inspection, locale, pair, { count: '{count} Mods' }), {
        kind: 'pair-incomplete',
        missing: 'countSingle',
    })
    // An invalid draft is reported before the missing form, as the CLI does.
    assert.equal(planTranslation(inspection, locale, pair, { count: 'Mods' }).kind, 'invalid')
    assert.equal(JSON.stringify(locale), before)
})

test('a save leaves stale scaffolds to sync and reports only the problems that block it', () => {
    const files = { count: '{count} Mods', countSingle: 'Ein Mod' }
    const stale = inspect({ title: '! Mods for an old game', filesSingle: 'Eine Datei' })
    const pair = translationUnits(stale.locale.missingKeys, stale.inspection.pairedKeys).find(
        (unit) => unit.kind === 'pair'
    )!
    const saved = planTranslation(stale.inspection, stale.locale, pair, files)
    assert.equal(saved.kind, 'write')
    if (saved.kind === 'write') assert.equal(saved.bundle.title, '! Mods for an old game')

    const broken = inspect({ title: '! Mods for an old game', filesSingle: 'Eine {count} Datei' })
    assert.deepEqual(planTranslation(broken.inspection, broken.locale, pair, files), {
        kind: 'rejected',
        errors: [
            "'de' key 'filesSingle' has missing interpolation vars [] and unexpected interpolation vars [{count}]",
        ],
    })
})

test('planning reports invalid drafts per key and refuses keys outside the unit', () => {
    const { inspection, locale } = inspect({})
    const title: TranslationUnit = { kind: 'single', key: 'title', position: 1 }
    assert.deepEqual(planTranslation(inspection, locale, title, { title: 'Mods' }), {
        kind: 'invalid',
        problems: [
            {
                key: 'title',
                problem: { code: 'missing-placeholder', names: ['game'], tokens: ['{game}'] },
            },
        ],
    })
    assert.throws(
        () => planTranslation(inspection, locale, title, { count: 'x' }),
        /Draft key 'count' is not part of this unit/u
    )
    const constructorUnit: TranslationUnit = { kind: 'single', key: 'constructor', position: 1 }
    assert.deepEqual(planTranslation(inspection, locale, constructorUnit, {}), { kind: 'skip' })
})

test('a __proto__ key is translated and kept like any other key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexmit-translation-work-'))
    try {
        writeFileSync(join(dir, 'en.json'), '{"__proto__":"Proto","a":"Apple"}')
        const planned = (de: string, drafts: Record<string, string>) => {
            writeFileSync(join(dir, 'de.json'), de)
            const inspection = inspectLocales(dir, 'de')
            const locale = inspection.locales[0]!
            const unit = translationUnits(locale.missingKeys, inspection.pairedKeys)[0]!
            const plan = planTranslation(inspection, locale, unit, drafts)
            assert.equal(plan.kind, 'write')
            return plan.kind === 'write' ? JSON.stringify(plan.bundle) : ''
        }
        // A computed key creates the property, which a literal __proto__ key would not.
        assert.equal(
            planned('{"a":"Apfel"}', { ['__proto__']: 'Prototyp' }),
            '{"__proto__":"Prototyp","a":"Apfel"}'
        )
        assert.equal(
            planned('{"__proto__":"Prototyp"}', { a: 'Apfel' }),
            '{"__proto__":"Prototyp","a":"Apfel"}'
        )
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
