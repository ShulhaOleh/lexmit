import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CONFIG_FILE, loadConfig, parseConfig, presentationLayout } from './config.mts'

const VALID = {
    historyBaseline: 'da1040c9f04d7e004d5cd1fee3af15fabaa80b7e',
    localeDir: 'apps/desktop/src/renderer/src/i18n',
    readme: 'README.md',
    statusAssetDir: 'assets/i18n/status',
    contributorsFile: 'apps/desktop/translation-contributors.generated.json',
    translationGuide: 'docs/contributing/translating.md',
}

function parseWith(overrides: Record<string, unknown>) {
    return () => parseConfig(JSON.stringify({ ...VALID, ...overrides }))
}

test('the config is found from a directory below the repository root', (context) => {
    const root = mkdtempSync(join(tmpdir(), 'lexmit-config-'))
    context.after(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, CONFIG_FILE), JSON.stringify(VALID))
    const nested = join(root, 'apps', 'desktop')
    mkdirSync(nested, { recursive: true })

    const config = loadConfig(nested)
    assert.equal(config.root, root)
    assert.equal(config.i18nDir, join(root, VALID.localeDir))
    assert.equal(config.historyBaseline, VALID.historyBaseline)
})

test('a missing config names the directory the search started from', (context) => {
    const start = mkdtempSync(join(tmpdir(), 'lexmit-no-config-'))
    context.after(() => rmSync(start, { recursive: true, force: true }))
    assert.throws(() => loadConfig(start), new RegExp(`${CONFIG_FILE} was not found`, 'u'))
})

test('config accepts repository relative paths and a full commit id', () => {
    assert.deepEqual(parseConfig(JSON.stringify(VALID)), { ...VALID, maintainers: [] })
})

test('config accepts declared maintainer logins', () => {
    const maintainers = ['Ruslan4234', 'a', 'octo-cat', 'a'.repeat(39)]
    assert.deepEqual(parseWith({ maintainers })().maintainers, maintainers)
    assert.deepEqual(parseWith({ maintainers: [] })().maintainers, [])
})

test('config rejects maintainers that are not a list of distinct GitHub logins', () => {
    for (const maintainers of ['Ruslan4234', null, { login: 'Ruslan4234' }]) {
        assert.throws(
            parseWith({ maintainers }),
            /maintainers must be an array of GitHub logins/u,
            JSON.stringify(maintainers)
        )
    }
    for (const login of [
        '',
        '-leading',
        'trailing-',
        'double--hyphen',
        'under_score',
        'with space',
        '@octocat',
        'a'.repeat(40),
        42,
        null,
    ]) {
        assert.throws(
            parseWith({ maintainers: ['Valid', login] }),
            /maintainers must hold GitHub logins/u,
            JSON.stringify(login)
        )
    }
    assert.throws(
        parseWith({ maintainers: ['Ruslan4234', 'ruslan4234'] }),
        /maintainers lists ruslan4234 more than once/u
    )
})

test('config rejects unknown and missing keys', () => {
    assert.throws(parseWith({ localDir: 'i18n' }), /unknown key\(s\) localDir/u)
    assert.throws(parseWith({ localeDir: undefined }), /localeDir must be/u)
    assert.throws(() => parseConfig('[]'), /must hold a JSON object/u)
})

test('the status table is optional, but readme and statusAssetDir come as a pair', () => {
    const off = parseWith({
        readme: undefined,
        statusAssetDir: undefined,
        translationGuide: undefined,
    })()
    assert.equal(off.readme, undefined)
    assert.equal(off.statusAssetDir, undefined)
    assert.equal('readme' in off, false)
    assert.equal(presentationLayout(off), undefined)

    assert.throws(parseWith({ readme: undefined }), /readme and statusAssetDir go together/u)
    assert.throws(
        parseWith({ statusAssetDir: undefined }),
        /readme and statusAssetDir go together/u
    )
    assert.throws(
        parseWith({ readme: undefined, statusAssetDir: undefined }),
        /translationGuide is linked from the status table, so it needs readme/u
    )
    assert.throws(parseWith({ readme: '' }), /readme must be a non-empty string/u)

    const noGuide = parseWith({ translationGuide: undefined })()
    assert.deepEqual(presentationLayout(noGuide), {
        readme: VALID.readme,
        localeDir: VALID.localeDir,
        statusAssetDir: VALID.statusAssetDir,
    })
})

test('config rejects paths Git would never report', () => {
    for (const localeDir of [
        '',
        '/abs/i18n',
        'C:/i18n',
        'apps\\i18n',
        './i18n',
        'apps/../i18n',
        'apps/i18n/',
        'apps//i18n',
    ]) {
        assert.throws(parseWith({ localeDir }), /localeDir must be/u, JSON.stringify(localeDir))
    }
})

test('config rejects a contributors file that would be read as a language', () => {
    assert.throws(
        parseWith({ localeDir: 'locales', contributorsFile: 'locales/contributors.json' }),
        /contributorsFile must be outside localeDir/u
    )
    assert.doesNotThrow(
        parseWith({ localeDir: 'locales', contributorsFile: 'locales-contributors.json' })
    )
})

test('config rejects an abbreviated or symbolic history baseline', () => {
    for (const historyBaseline of [
        'da1040c9',
        'HEAD',
        'DA1040C9F04D7E004D5CD1FEE3AF15FABAA80B7E',
    ]) {
        assert.throws(parseWith({ historyBaseline }), /historyBaseline must be a full/u)
    }
})

test('config without historyBaseline leaves the baseline to be derived', () => {
    const { historyBaseline, ...layout } = VALID
    const config = parseConfig(JSON.stringify(layout))
    for (const [key, value] of Object.entries(layout)) {
        assert.equal(config[key as keyof typeof config], value, key)
    }
    assert.equal('historyBaseline' in config, false)
})

test('a present history baseline is still validated', () => {
    for (const historyBaseline of [null, '', 42]) {
        assert.throws(parseWith({ historyBaseline }), /historyBaseline must be a full/u)
    }
})

test('localeDir may not go through a symbolic link', (context) => {
    const root = mkdtempSync(join(tmpdir(), 'lexmit-config-'))
    const outside = mkdtempSync(join(tmpdir(), 'lexmit-config-outside-'))
    context.after(() => {
        rmSync(root, { recursive: true, force: true })
        rmSync(outside, { recursive: true, force: true })
    })
    const config = { localeDir: 'app/locales', contributorsFile: 'credits.json' }
    writeFileSync(join(root, CONFIG_FILE), JSON.stringify(config))
    symlinkSync(outside, join(root, 'app'))
    assert.throws(() => loadConfig(root), /localeDir goes through the symbolic link 'app'/u)
})
