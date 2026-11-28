import assert from 'node:assert/strict'
import test from 'node:test'
import {
    addStatusMarkers,
    detectPackageManager,
    installCommand,
    lineEndingRules,
    pinnedVersion,
    renderCallerWorkflow,
    renderConfigFile,
    type PackageManager,
} from './init-files.mts'

const START = '<!-- TRANSLATION_STATUS_START -->'
const END = '<!-- TRANSLATION_STATUS_END -->'
const SECTION = `## Translations\n\n${START}\n${END}\n`
const PACKAGE = '@shulha/lexmit'
const minimalConfig = { contributorsFile: 'contributors.json', localeDir: 'locales' }

test('renders config keys in order with four spaces and a final newline', () => {
    assert.equal(
        renderConfigFile({
            ...minimalConfig,
            translationGuide: 'docs/translating.md',
            statusAssetDir: 'assets/status',
            readme: 'README.md',
        }),
        '{\n' +
            '    "localeDir": "locales",\n' +
            '    "readme": "README.md",\n' +
            '    "statusAssetDir": "assets/status",\n' +
            '    "contributorsFile": "contributors.json",\n' +
            '    "translationGuide": "docs/translating.md"\n' +
            '}\n'
    )
    assert.equal(
        renderConfigFile({ ...minimalConfig, translationGuide: undefined }),
        '{\n    "localeDir": "locales",\n    "contributorsFile": "contributors.json"\n}\n'
    )
})

test('propagates config validation errors', () => {
    assert.throws(
        () => renderConfigFile({ ...minimalConfig, contributorsFile: 'locales/contributors.json' }),
        /contributorsFile must be outside localeDir/u
    )
    assert.throws(
        () => renderConfigFile({ ...minimalConfig, readme: 'README.md' }),
        /readme and statusAssetDir go together/u
    )
})

test('creates a README and leaves a README with valid markers unchanged', () => {
    assert.deepEqual(addStatusMarkers(null), { status: 'created', text: SECTION })
    const existing = `# Intro\r\n${START}\r\nExisting status\r\n${END}`
    assert.deepEqual(addStatusMarkers(existing), { status: 'present', text: existing })
})

test('adds the status section with one blank line and the README line ending', () => {
    for (const eol of ['\n', '\r\n']) {
        const content = ['# Project', '', 'Intro with a hard break  '].join(eol)
        const section = SECTION.replaceAll('\n', eol)
        for (const trailing of ['', eol, eol.repeat(3), `${eol}  ${eol}`]) {
            assert.deepEqual(addStatusMarkers(content + trailing), {
                status: 'added',
                text: `${content}${eol}${eol}${section}`,
            })
        }
    }
    assert.deepEqual(addStatusMarkers(''), { status: 'added', text: SECTION })
    assert.deepEqual(addStatusMarkers('\r\n'), {
        status: 'added',
        text: SECTION.replaceAll('\n', '\r\n'),
    })
})

test('reports the reason for every invalid shape of status markers', () => {
    const cases = [
        [START, /missing.*end/iu],
        [END, /missing.*start/iu],
        [`${START}\n${START}\n${END}`, /duplicate.*start/iu],
        [`${START}\n${END}\n${END}`, /duplicate.*end/iu],
        [`${END}\n${START}`, /end.*before.*start/iu],
    ] as const
    for (const [text, reason] of cases) {
        const result = addStatusMarkers(text)
        assert.equal(result.status, 'invalid', text)
        assert.match(result.reason, reason)
    }
})

test('classifies exact pins and ranges, preferring dependencies', () => {
    assert.deepEqual(pinnedVersion({ devDependencies: { [PACKAGE]: '0.3.0' } }), {
        kind: 'exact',
        version: '0.3.0',
        field: 'devDependencies',
    })
    assert.deepEqual(
        pinnedVersion({
            dependencies: { [PACKAGE]: '0.3.0' },
            devDependencies: { [PACKAGE]: '0.4.0' },
        }),
        { kind: 'exact', version: '0.3.0', field: 'dependencies' }
    )
    for (const spec of ['^0.3.0', '~0.3.0', '0.3.0-beta.1', '0.3.0+build', '0.3', 'latest', '']) {
        assert.deepEqual(
            pinnedVersion({
                dependencies: { [PACKAGE]: spec },
                devDependencies: { [PACKAGE]: '0.3.0' },
            }),
            { kind: 'range', spec, field: 'dependencies' }
        )
    }
    assert.deepEqual(pinnedVersion({ devDependencies: { [PACKAGE]: '~0.3.0' } }), {
        kind: 'range',
        spec: '~0.3.0',
        field: 'devDependencies',
    })
})

test('reports a missing pin for manifests without a lexmit dependency', () => {
    for (const manifest of [
        undefined,
        null,
        'package.json',
        [],
        {},
        { dependencies: { other: '1.0.0' } },
    ]) {
        assert.deepEqual(pinnedVersion(manifest), { kind: 'missing' })
    }
})

test('does not use a dev dependency to bypass a malformed dependency spec', () => {
    assert.deepEqual(
        pinnedVersion({
            dependencies: { [PACKAGE]: 3 },
            devDependencies: { [PACKAGE]: '0.3.0' },
        }),
        { kind: 'missing' }
    )
    assert.deepEqual(
        pinnedVersion({
            dependencies: { [PACKAGE]: null },
            devDependencies: { [PACKAGE]: '0.3.0' },
        }),
        { kind: 'exact', version: '0.3.0', field: 'devDependencies' }
    )
})

test('honors a declared package manager even with conflicting lockfiles', () => {
    const files = new Set(['bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'])
    for (const manager of ['npm', 'bun', 'pnpm', 'yarn']) {
        assert.equal(detectPackageManager({ packageManager: `${manager}@1.2.0` }, files), manager)
    }
})

test('detects lockfiles, collapsing multiple names for the same manager', () => {
    const cases = {
        npm: ['package-lock.json', 'npm-shrinkwrap.json'],
        bun: ['bun.lock', 'bun.lockb'],
        pnpm: ['pnpm-lock.yaml'],
        yarn: ['yarn.lock'],
    }
    for (const [manager, lockfiles] of Object.entries(cases)) {
        for (const lockfile of lockfiles) {
            assert.equal(detectPackageManager({}, new Set([lockfile])), manager)
        }
        assert.equal(detectPackageManager({}, new Set(lockfiles)), manager)
    }
    assert.equal(detectPackageManager({}, new Set(['bun.lockb', 'yarn.lock'])), undefined)
    assert.equal(detectPackageManager(null, new Set()), 'npm')
    assert.equal(detectPackageManager({}, new Set(['nested/bun.lock'])), 'npm')
    assert.equal(
        detectPackageManager({ packageManager: 'other@1.0.0' }, new Set(['yarn.lock'])),
        'yarn'
    )
})

test('renders the exact dev dependency install command for each manager', () => {
    const cases: [PackageManager, string][] = [
        ['npm', 'npm install --save-dev --save-exact @shulha/lexmit@0.3.0'],
        ['bun', 'bun add --dev --exact @shulha/lexmit@0.3.0'],
        ['pnpm', 'pnpm add --save-dev --save-exact @shulha/lexmit@0.3.0'],
        ['yarn', 'yarn add --dev --exact @shulha/lexmit@0.3.0'],
    ]
    for (const [manager, command] of cases) assert.equal(installCommand(manager, '0.3.0'), command)
})

const workflowOptions = {
    version: '0.3.0',
    branch: 'main',
    localeDir: 'src/locales',
    packageJson: 'package.json',
}

test('renders the default workflow structure without reusable workflow inputs', () => {
    const workflow = renderCallerWorkflow(workflowOptions)
    assert.ok(!workflow.includes('${{ inputs'))
    assert.match(workflow, /^    # .*required check.*pending.*path filter.*\n    pull_request:$/mu)
    assert.equal(
        workflow.replace(/^    # .*\n/mu, ''),
        `name: Translations

on:
    pull_request:
    push:
        branches: ['main']
        paths: ['src/locales/*.json', 'lexmit.config.json']
    schedule:
        - cron: '17 4 * * 1'
    workflow_dispatch:

jobs:
    verify:
        if: github.event_name == 'pull_request'
        uses: ShulhaOleh/lexmit/.github/workflows/verify.yml@v0.3.0
        permissions:
            contents: read
    status:
        if: github.event_name != 'pull_request'
        uses: ShulhaOleh/lexmit/.github/workflows/translation-status.yml@v0.3.0
        permissions:
            contents: write
`
    )
})

test('quotes caller workflow values and places overrides in the jobs that accept them', () => {
    for (const branch of ['main', "release/o'hare"]) {
        for (const packageJson of ['package.json', "apps/o'hare/package.json"]) {
            const workflow = renderCallerWorkflow({
                ...workflowOptions,
                branch,
                packageJson,
                localeDir: "apps/o'hare/locales",
            })
            assert.ok(!workflow.includes('${{ inputs'))
            assert.ok(
                workflow.includes(
                    "        paths: ['apps/o''hare/locales/*.json', 'lexmit.config.json']\n"
                )
            )

            const branchInput = branch === 'main' ? '' : "            branch: 'release/o''hare'\n"
            const packageInput =
                packageJson === 'package.json'
                    ? ''
                    : "            package-json: 'apps/o''hare/package.json'\n"
            const quotedBranch = branch === 'main' ? "'main'" : "'release/o''hare'"
            assert.ok(workflow.includes(`        branches: [${quotedBranch}]\n`))
            assert.ok(
                workflow.includes(
                    `            contents: read\n${packageInput ? `        with:\n${packageInput}` : ''}    status:\n`
                )
            )
            const statusInputs = branchInput + packageInput
            assert.ok(
                workflow.endsWith(
                    `            contents: write\n${statusInputs ? `        with:\n${statusInputs}` : ''}`
                )
            )
        }
    }
})

test('rejects a non-exact workflow version or an empty branch', () => {
    for (const version of ['', '0.3', 'v0.3.0', '^0.3.0', '0.3.0-beta.1', '0.3.0\n']) {
        assert.throws(() => renderCallerWorkflow({ ...workflowOptions, version }), /exact x\.y\.z/u)
    }
    assert.throws(
        () => renderCallerWorkflow({ ...workflowOptions, branch: '' }),
        /branch.*non-empty/u
    )
})

test('suggests LF rules in locale, README, and status asset order', () => {
    assert.deepEqual(lineEndingRules({ localeDir: 'src/locales' }), [
        'src/locales/*.json text eol=lf',
    ])
    assert.deepEqual(
        lineEndingRules({
            localeDir: 'src/locales',
            readme: 'README.md',
            statusAssetDir: 'assets/status',
        }),
        [
            'src/locales/*.json text eol=lf',
            'README.md text eol=lf',
            'assets/status/**/*.svg text eol=lf',
        ]
    )
})

test('rejects whitespace in each path used for LF rules', () => {
    for (const config of [
        { localeDir: 'my locales' },
        { localeDir: 'locales', readme: 'My README.md' },
        { localeDir: 'locales', statusAssetDir: 'status assets' },
    ]) {
        assert.throws(() => lineEndingRules(config), /\.gitattributes.*whitespace/u)
    }
})
