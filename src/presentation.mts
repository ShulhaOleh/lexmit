import { errorMessage, type CliIO } from './io.mts'
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
    lexmitConfig,
    PRESENTATION_OFF,
    presentationLayout,
    requirePresentationLayout,
} from './config.mts'
import { writeSerializedFileAtomically } from './files.mts'
import { inspectLocales } from './inspection.mts'
import { buildStatusSummaries } from './summaries.mts'
import { LEGEND_STATES, renderLegendSvg, renderStatusSvg } from './svg.mts'
import {
    buildTranslationTable,
    readTranslationContributors,
    replaceTranslationTable,
    type ReadmeLayout,
} from './readme.mts'

type PresentationOptions = {
    i18nDir?: string
    readmePath?: string
    statusAssetDir?: string
    contributorsPath?: string
    layout?: ReadmeLayout
}
type Operation =
    | { type: 'write-readme' | 'delete-asset' | 'write-legend'; path: string }
    | { type: 'write-asset'; path: string; locale: string }

function readIfExists(path: string) {
    try {
        return readFileSync(path, 'utf8')
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
        throw error
    }
}

function classify(current: string | null, expected: string): 'missing' | 'stale' | 'unchanged' {
    if (current === null) return 'missing'
    if (current !== expected) return 'stale'
    return 'unchanged'
}

// Direct-child SVG files in the status directory belong to the lifecycle. Nested directories,
// such as legend/, are outside locale asset discovery, so nothing in them is ever deleted.
function listOwnedSvgFilenames(statusAssetDir: string) {
    let entries
    try {
        entries = readdirSync(statusAssetDir, { withFileTypes: true })
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
        throw error
    }
    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.svg'))
        .map((entry) => entry.name)
}

function comparePaths(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0
}

/** Builds a read-only presentation plan from one shared summary snapshot. */
export function buildI18nPresentationPlan({
    // Listed first so the path defaults below come from the same layout.
    layout = requirePresentationLayout(),
    i18nDir = lexmitConfig().i18nDir,
    readmePath = resolve(lexmitConfig().root, layout.readme),
    statusAssetDir = resolve(lexmitConfig().root, layout.statusAssetDir),
    contributorsPath,
}: PresentationOptions = {}) {
    const inspection = inspectLocales(i18nDir)
    const summaries = buildStatusSummaries(inspection)
    const contributors = contributorsPath
        ? readTranslationContributors(contributorsPath)
        : readTranslationContributors()

    const currentReadme = readIfExists(readmePath)
    if (currentReadme === null) {
        throw new Error(`README not found at ${readmePath}`)
    }
    const table = buildTranslationTable(inspection, contributors, summaries, layout)
    const expectedReadme = replaceTranslationTable(currentReadme, table, layout)
    const readme = {
        path: readmePath,
        current: currentReadme,
        expected: expectedReadme,
        status: currentReadme === expectedReadme ? 'unchanged' : 'stale',
    }

    const expectedFilenames = new Set<string>()
    const assets = [summaries.source, ...summaries.targets].map((summary) => {
        const filename = `${summary.locale}.svg`
        expectedFilenames.add(filename)
        const path = resolve(statusAssetDir, filename)
        const expected = renderStatusSvg(summary)
        const current = readIfExists(path)
        return {
            path,
            filename,
            locale: summary.locale,
            kind: summary.kind,
            expected,
            current,
            status: classify(current, expected),
        }
    })

    // Only the three swatches are written. Anything else a project keeps in legend/ is left alone.
    const legend = LEGEND_STATES.map((state) => {
        const path = resolve(statusAssetDir, 'legend', `${state}.svg`)
        const expected = renderLegendSvg(state)
        const current = readIfExists(path)
        return { path, state, expected, current, status: classify(current, expected) }
    })

    const obsolete = listOwnedSvgFilenames(statusAssetDir)
        .filter((filename) => !expectedFilenames.has(filename))
        .map((filename) => ({ path: resolve(statusAssetDir, filename), filename }))
        .sort((a, b) => comparePaths(a.path, b.path))

    const operations = [
        ...(readme.status !== 'unchanged'
            ? [{ type: 'write-readme' as const, path: readme.path }]
            : []),
        ...assets
            .filter((asset) => asset.status !== 'unchanged')
            .map((asset) => ({
                type: 'write-asset' as const,
                path: asset.path,
                locale: asset.locale,
            })),
        ...legend
            .filter((swatch) => swatch.status !== 'unchanged')
            .map((swatch) => ({ type: 'write-legend' as const, path: swatch.path })),
        ...obsolete.map((item) => ({ type: 'delete-asset' as const, path: item.path })),
    ].sort((a, b) => comparePaths(a.path, b.path))

    return {
        summaries,
        readme,
        assets,
        legend,
        statusAssetDir,
        obsolete,
        operations,
        clean: operations.length === 0,
    }
}

/** Applies a validated presentation plan in deterministic path order without replanning. */
export function applyI18nPresentationPlan(plan: ReturnType<typeof buildI18nPresentationPlan>) {
    const written = []
    const deleted = []
    if (plan.operations.some((operation) => operation.type === 'write-asset')) {
        mkdirSync(plan.statusAssetDir, { recursive: true })
    }
    for (const operation of plan.operations) {
        if (operation.type === 'write-readme') {
            if (writeSerializedFileAtomically(plan.readme.path, plan.readme.expected)) {
                written.push(operation.path)
            }
            continue
        }
        if (operation.type === 'write-legend') {
            const swatch = plan.legend.find((item) => item.path === operation.path)!
            mkdirSync(dirname(swatch.path), { recursive: true })
            if (writeSerializedFileAtomically(swatch.path, swatch.expected)) {
                written.push(operation.path)
            }
            continue
        }
        if (operation.type === 'write-asset') {
            const asset = plan.assets.find((item) => item.path === operation.path)!
            if (writeSerializedFileAtomically(asset.path, asset.expected)) {
                written.push(operation.path)
            }
            continue
        }
        unlinkSync(operation.path)
        deleted.push(operation.path)
    }
    return { written, deleted }
}

function describeDrift(plan: ReturnType<typeof buildI18nPresentationPlan>, operation: Operation) {
    if (operation.type === 'write-readme') return 'stale'
    if (operation.type === 'delete-asset') return 'obsolete'
    if (operation.type === 'write-legend') {
        return plan.legend.find((swatch) => swatch.path === operation.path)?.status ?? 'stale'
    }
    return plan.assets.find((asset) => asset.path === operation.path)?.status ?? 'stale'
}

export function runI18nPresentationLifecycle(
    args: string[],
    {
        stdout = process.stdout,
        stderr = process.stderr,
        ...options
    }: CliIO & PresentationOptions & { config?: Parameters<typeof presentationLayout>[0] } = {}
) {
    const mode = args.length === 1 ? args[0] : undefined
    if (mode !== '--check' && mode !== '--write') {
        stderr.write('Usage: lexmit presentation --check|--write\n')
        return 2
    }

    let plan
    try {
        // The bot runs this on every project, so a config without a table is a no-op, not a
        // failure. The layout is resolved once, so the check and the plan never disagree.
        const { config, ...planOptions } = options
        const layout = planOptions.layout ?? presentationLayout(config ?? lexmitConfig())
        if (!layout) {
            stdout.write(`${PRESENTATION_OFF}\n`)
            return 0
        }
        plan = buildI18nPresentationPlan({ ...planOptions, layout })
    } catch (error) {
        stderr.write(`lexmit presentation: planning failed: ${errorMessage(error)}\n`)
        return 1
    }

    if (mode === '--check') {
        if (plan.clean) {
            stdout.write('README block and status images are current.\n')
            return 0
        }
        for (const operation of plan.operations) {
            stderr.write(
                `lexmit presentation: ${describeDrift(plan, operation)}: ${operation.path}\n`
            )
        }
        return 1
    }

    const result = applyI18nPresentationPlan(plan)
    if (result.written.length === 0 && result.deleted.length === 0) {
        stdout.write('README block and status images are current.\n')
        return 0
    }
    for (const path of result.written) stdout.write(`Wrote ${path}\n`)
    for (const path of result.deleted) stdout.write(`Removed ${path}\n`)
    return 0
}
