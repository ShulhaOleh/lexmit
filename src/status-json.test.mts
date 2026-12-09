import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { CliOutput } from './io.mts'
import { runI18nCli } from './translate.mts'

function output() {
    let value = ''
    const stream: CliOutput = { isTTY: true, columns: 100, write: (chunk) => (value += chunk) }
    return { stream, value: () => value }
}

async function withLocales(
    files: Record<string, unknown>,
    run: (directory: string) => Promise<void>
) {
    const directory = mkdtempSync(join(tmpdir(), 'lexmit-status-json-'))
    try {
        for (const [name, value] of Object.entries(files)) {
            writeFileSync(join(directory, name), JSON.stringify(value))
        }
        await run(directory)
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
}

test('JSON status reports stored marker counts, numeric coverage and review fallback', async () => {
    await withLocales(
        {
            'en.json': { first: 'First', second: 'Hello {name}', third: 'Third' },
            'uk.json': { first: 'Перше', second: '? Привіт', third: '! Third' },
            'de.json': { first: 'Erste', second: '? Hallo {name}' },
        },
        async (directory) => {
            const stdout = output()
            const stderr = output()
            const code = await runI18nCli(['--status', '--json'], {
                i18nDir: directory,
                stdout: stdout.stream,
                stderr: stderr.stream,
                env: {},
            })
            assert.equal(code, 0)
            assert.equal(stderr.value(), '')
            assert.deepEqual(JSON.parse(stdout.value()), {
                baseline: null,
                source: 'en',
                total: 3,
                locales: [
                    {
                        locale: 'de',
                        accepted: 1,
                        review: 1,
                        missing: 1,
                        reviewUsingEnglishFallback: 0,
                        coverage: 66.7,
                        acceptedCoverage: 33.3,
                    },
                    {
                        locale: 'uk',
                        accepted: 1,
                        review: 1,
                        missing: 1,
                        reviewUsingEnglishFallback: 1,
                        coverage: 66.7,
                        acceptedCoverage: 33.3,
                    },
                ],
            })
            assert.ok(stdout.value().endsWith('\n'))
        }
    )
})

test('JSON status writes no partial output if locale validation fails', async () => {
    await withLocales({ 'en.json': { key: 'English' }, 'de.json': { key: 42 } }, async (dir) => {
        const stdout = output()
        const stderr = output()
        assert.equal(
            await runI18nCli(['--status', '--json'], {
                i18nDir: dir,
                stdout: stdout.stream,
                stderr: stderr.stream,
            }),
            1
        )
        assert.equal(stdout.value(), '')
        assert.match(stderr.value(), /Target validation failed/u)
    })
})

test('status rejects extra arguments before loading a config', async () => {
    for (const args of [
        ['--status', '--unknown'],
        ['--status', '--json', '--json'],
    ]) {
        const stdout = output()
        const stderr = output()
        assert.equal(await runI18nCli(args, { stdout: stdout.stream, stderr: stderr.stream }), 2)
        assert.equal(stdout.value(), '')
        assert.match(stderr.value(), /lexmit status/u)
    }
})

test('public CLI emits a structured baseline or a nonfatal baseline error', async () => {
    await withLocales({}, async (directory) => {
        const localeDir = join(directory, 'locales')
        mkdirSync(localeDir)
        writeFileSync(join(localeDir, 'en.json'), JSON.stringify({ key: 'English' }))
        writeFileSync(join(localeDir, 'de.json'), JSON.stringify({ key: 'Deutsch' }))
        const git = (...args: string[]) => {
            const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' })
            assert.equal(result.status, 0, result.stderr)
            return result.stdout.trim()
        }
        git('init', '-q', '-b', 'main')
        git('config', 'user.name', 'Lexmit Test')
        git('config', 'user.email', 'lexmit@example.test')
        git('config', 'commit.gpgsign', 'false')
        git('config', 'core.autocrlf', 'false')
        writeFileSync(
            join(directory, 'lexmit.config.json'),
            JSON.stringify({ localeDir: 'locales', contributorsFile: 'contributors.json' })
        )
        const cli = fileURLToPath(new URL('./cli.mts', import.meta.url))
        const status = () => {
            const result = spawnSync(process.execPath, [cli, 'status', '--json'], {
                cwd: directory,
                encoding: 'utf8',
            })
            assert.equal(result.status, 0, result.stderr)
            assert.equal(result.stderr, '')
            return JSON.parse(result.stdout)
        }
        const before = status()
        assert.equal(typeof before.baseline.error, 'string')
        assert.equal(before.locales[0].coverage, 100)
        git('add', '-A')
        git('commit', '-q', '-m', 'adopt lexmit')
        const after = status()
        assert.deepEqual(after.baseline, { commit: git('rev-parse', 'HEAD'), origin: 'derived' })
        assert.equal(after.locales[0].acceptedCoverage, 100)
    })
})
