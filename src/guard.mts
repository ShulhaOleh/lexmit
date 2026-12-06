import { errorMessage, type CliIO } from './io.mts'
import type { TargetValue } from './runtime.mts'
import { readUnlinkedFile } from './files.mts'
import { join } from 'node:path'
import { TARGET_VALUE_KIND } from './runtime.mts'
import { lexmitConfig, type ResolvedConfig } from './config.mts'
import { createGitAdapter } from './git.mts'
import { snapshotFromBundles } from './history.mts'
import { LEGEND_STATES } from './svg.mts'

type WriterLayout = Pick<
    ResolvedConfig,
    'localeDir' | 'readme' | 'contributorsFile' | 'statusAssetDir'
>
type WriterOptions = {
    base?: string
    cwd?: string
    layout?: WriterLayout
    git?: Pick<ReturnType<typeof createGitAdapter>, 'changedPathsSince' | 'treeBlobs' | 'readBlobs'>
}

// The writer can push to the protected branch, so its output must be checked against the
// starting commit.
// Machine identity cannot prove that only derived markers and presentation files changed.

const SOURCE_LOCALE = 'en'

const README_START = '<!-- TRANSLATION_STATUS_START -->'
const README_END = '<!-- TRANSLATION_STATUS_END -->'

function legendPaths(statusAssetDir: string) {
    return new Set(LEGEND_STATES.map((state) => `${statusAssetDir}/legend/${state}.svg`))
}

function normalizePath(path: string) {
    return path.replaceAll('\\', '/')
}

export function classifyWriterPath(path: string, layout: WriterLayout = lexmitConfig()) {
    const { localeDir, statusAssetDir } = layout
    const normalized = normalizePath(path)
    // With the status table off there is no README or asset folder for the writer to touch.
    if (layout.readme !== undefined && normalized === layout.readme) return 'readme'
    if (normalized === layout.contributorsFile) return 'contributors'
    // The swatch paths are exact, so they are checked before any folder rule can claim them.
    if (statusAssetDir !== undefined && legendPaths(statusAssetDir).has(normalized)) {
        return 'status-asset'
    }

    if (normalized.startsWith(`${localeDir}/`)) {
        const rest = normalized.slice(localeDir.length + 1)
        if (!rest.endsWith('.json') || rest.includes('/')) return undefined
        return rest === `${SOURCE_LOCALE}.json` ? undefined : 'locale'
    }

    // Direct children only. Apart from the swatches above, legend/ belongs to the project.
    if (statusAssetDir !== undefined && normalized.startsWith(`${statusAssetDir}/`)) {
        const rest = normalized.slice(statusAssetDir.length + 1)
        if (!rest.endsWith('.svg') || rest.includes('/')) return undefined
        return 'status-asset'
    }
    return undefined
}

export function checkChangedPaths(paths: string[], layout: WriterLayout = lexmitConfig()) {
    const errors = []
    const locales = []
    for (const path of paths) {
        const kind = classifyWriterPath(path, layout)
        if (!kind) {
            errors.push(`'${normalizePath(path)}' is not a path the writer may change`)
            continue
        }
        if (kind === 'locale') locales.push(normalizePath(path))
    }
    return { errors, locales }
}

function describe(value: TargetValue | undefined) {
    if (!value || value.kind === TARGET_VALUE_KIND.ABSENT) return 'absent'
    if (value.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) return 'scaffold'
    return value.kind
}

function translatedText(value: TargetValue | undefined) {
    if (value?.kind === TARGET_VALUE_KIND.ACCEPTED) return value.targetText
    if (value?.kind === TARGET_VALUE_KIND.PENDING) return value.targetText
    return undefined
}

// The bot may add or remove a '? ' marker and rewrite an English scaffold. It may never create,
// edit or delete translated text, and it may never turn an English scaffold into a translation:
// that would hand mechanical work the credit for a translation nobody wrote.
export function checkLocalePayloads(
    localeId: string,
    before: Map<string, TargetValue>,
    after: Map<string, TargetValue>
) {
    const errors = []
    const keys = new Set([...before.keys(), ...after.keys()])
    for (const key of [...keys].sort()) {
        const from = before.get(key)
        const to = after.get(key)
        const fromText = translatedText(from)
        const toText = translatedText(to)

        if (fromText !== undefined && toText === undefined) {
            errors.push(`'${localeId}' key '${key}': translated text removed`)
            continue
        }
        if (fromText === undefined && toText !== undefined) {
            errors.push(
                `'${localeId}' key '${key}': ${describe(from)} became a translation (${describe(to)})`
            )
            continue
        }
        if (fromText !== undefined && fromText !== toText) {
            errors.push(`'${localeId}' key '${key}': translated text rewritten`)
        }
    }
    return errors
}

function generatedBlock(text: string, label: string) {
    const start = text.indexOf(README_START)
    const end = text.indexOf(README_END)
    if (start === -1 || end === -1 || end < start) {
        throw new Error(`${label} does not contain one generated translation block`)
    }
    return { before: text.slice(0, start), after: text.slice(end + README_END.length) }
}

export function checkReadmeProse(before: string, after: string) {
    const from = generatedBlock(before, 'the base README')
    const to = generatedBlock(after, 'the generated README')
    const errors = []
    if (from.before !== to.before) errors.push('README prose before the generated block changed')
    if (from.after !== to.after) errors.push('README prose after the generated block changed')
    return errors
}

function localeTargets(text: string, localeId: string, label: string) {
    const snapshot = snapshotFromBundles(label, { [localeId]: JSON.parse(text) })
    return snapshot.locales.get(localeId)!.targets
}

function readAt(git: NonNullable<WriterOptions['git']>, revision: string, path: string) {
    const blobs = git.treeBlobs(revision, path)
    const id = blobs.get(normalizePath(path))
    if (id === undefined) return undefined
    return git.readBlobs([id]).get(id)
}

function readWorking(cwd: string, path: string) {
    try {
        return readUnlinkedFile(join(cwd, path)).toString('utf8')
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
    }
}

export function checkWriterOutput({
    base,
    cwd = lexmitConfig().root,
    layout = lexmitConfig(),
    git = createGitAdapter({ cwd }),
}: WriterOptions = {}) {
    if (!base) throw new Error('A base revision is required')
    const { localeDir, readme } = layout
    const changed = git.changedPathsSince(base)
    const { errors, locales } = checkChangedPaths(changed, layout)

    for (const path of locales) {
        const localeId = normalizePath(path).slice(localeDir.length + 1, -'.json'.length)
        const baseText = readAt(git, base, path)
        const currentText = readWorking(cwd, path)
        if (currentText === undefined) {
            errors.push(`'${localeId}' locale file was deleted`)
            continue
        }
        if (baseText === undefined) {
            errors.push(`'${localeId}' is a new locale file; the writer may not create languages`)
            continue
        }
        errors.push(
            ...checkLocalePayloads(
                localeId,
                localeTargets(baseText, localeId, `${localeId}@${base}`),
                localeTargets(currentText, localeId, `${localeId}@working`)
            )
        )
    }

    if (readme !== undefined && changed.some((path) => normalizePath(path) === readme)) {
        const baseText = readAt(git, base, readme)
        const currentText = readWorking(cwd, readme)
        if (baseText === undefined || currentText === undefined) {
            errors.push(`${readme} is missing from the base revision or the working tree`)
        } else {
            errors.push(...checkReadmeProse(baseText, currentText))
        }
    }

    return { pass: errors.length === 0, errors, changed, locales }
}

export function runI18nWriterGuard(
    args: string[],
    { stdout = process.stdout, stderr = process.stderr, ...options }: CliIO & WriterOptions = {}
) {
    if (args.length !== 1) {
        stderr.write('Usage: lexmit guard <base-revision>\n')
        return 2
    }
    try {
        const result = checkWriterOutput({ ...options, base: args[0] })
        if (!result.pass) {
            stderr.write(
                ['lexmit guard: the generated tree is not allowed writer output:', ...result.errors]
                    .map((line, index) => (index === 0 ? line : `  ${line}`))
                    .join('\n') + '\n'
            )
            return 1
        }
        stdout.write(
            `Writer output verified (${result.changed.length} changed path(s), ` +
                `${result.locales.length} locale file(s), target payloads unchanged).\n`
        )
        return 0
    } catch (error) {
        stderr.write(`lexmit guard: ${errorMessage(error)}\n`)
        return 1
    }
}
