import type { SourceStatusSummary, TargetStatusSummary } from './summaries.mts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { lexmitConfig, requirePresentationLayout } from './config.mts'
import { buildStatusSummaries } from './summaries.mts'
import { inspectLocales } from './inspection.mts'

type Summary = SourceStatusSummary | TargetStatusSummary
type Palette = Record<'accepted' | 'review' | 'missing', string>

const SVG_WIDTH = 168
const SVG_HEIGHT = 10
const SVG_PRECISION = 3
const DEFAULT_PALETTE = Object.freeze({
    accepted: '#2DA44E',
    review: '#D4A72C',
    missing: '#C94A4A',
})
const STATES = Object.freeze(['accepted', 'review', 'missing'] as const)

function assertCount(name: string, value: number) {
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`Invalid SVG count '${name}': ${value}`)
    }
    return value
}

function summaryCounts(summary: Summary) {
    if (summary.kind === 'source') {
        assertCount('total', summary.total)
        if (summary.total <= 0) throw new Error('SVG source total must be positive')
        return { accepted: summary.total, review: 0, missing: 0, total: summary.total }
    }
    const pending = assertCount(
        'pending',
        summary.pendingCompatible + summary.pendingPlaceholderIncompatible
    )
    const counts = {
        accepted: assertCount('accepted', summary.accepted),
        review: pending,
        missing: assertCount('missing', summary.missing),
        total: assertCount('total', summary.total),
    }
    if (counts.total <= 0) throw new Error('SVG target total must be positive')
    if (counts.accepted + counts.review + counts.missing !== counts.total) {
        throw new Error(`SVG count invariant failed for '${summary.locale}'`)
    }
    return counts
}

function formatNumber(value: number) {
    if (!Number.isFinite(value)) throw new Error(`Invalid SVG number: ${value}`)
    const rounded = Number(value.toFixed(SVG_PRECISION))
    return Object.is(rounded, -0) ? '0' : String(rounded)
}

export function escapeXml(value: unknown) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;')
}

export function calculateSvgGeometry(summary: Summary, width = SVG_WIDTH) {
    assertCount('width', width)
    if (width <= 0) throw new Error(`SVG width must be positive: ${width}`)
    const counts = summaryCounts(summary)
    let start = 0
    const segments = STATES.map((state) => {
        const count = counts[state]
        const segment = { state, count, start, width: (width * count) / counts.total }
        start += segment.width
        return segment
    })
    const finalSegment = [...segments].reverse().find((segment) => segment.count > 0)
    if (finalSegment) finalSegment.width = width - finalSegment.start
    return { width, height: SVG_HEIGHT, counts, segments }
}

function paletteValues(palette?: Partial<Palette>) {
    const values = { ...DEFAULT_PALETTE, ...palette }
    for (const state of STATES) {
        if (typeof values[state] !== 'string' || values[state].length === 0) {
            throw new Error(`Invalid SVG palette value '${state}'`)
        }
    }
    return values
}

function segmentFill(state: (typeof STATES)[number], palette: Palette) {
    return palette[state]
}

function serializeSegment(
    segment: ReturnType<typeof calculateSvgGeometry>['segments'][number],
    palette: Palette,
    serializedStart: number,
    serializedWidth: number
) {
    if (segment.count === 0) return ''
    return `<rect x="${formatNumber(serializedStart)}" y="0" width="${formatNumber(serializedWidth)}" height="${SVG_HEIGHT}" fill="${escapeXml(segmentFill(segment.state, palette))}"/>`
}

export function renderStatusSvg(
    summary: Summary,
    options: { width?: number; palette?: Partial<Palette> } = {}
) {
    const geometry = calculateSvgGeometry(summary, options.width ?? SVG_WIDTH)
    const palette = paletteValues(options.palette)
    const visibleSegments = geometry.segments.filter((segment) => segment.count > 0)
    const segments = visibleSegments
        .map((segment, index) => {
            const serializedStart = Number(formatNumber(segment.start))
            const nextStart =
                index === visibleSegments.length - 1
                    ? geometry.width
                    : Number(formatNumber(visibleSegments[index + 1]!.start))
            return serializeSegment(segment, palette, serializedStart, nextStart - serializedStart)
        })
        .join('')
    const safeLocale = escapeXml(summary.locale)
    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${formatNumber(geometry.width)}" height="${SVG_HEIGHT}" viewBox="0 0 ${formatNumber(geometry.width)} ${SVG_HEIGHT}" role="img" aria-label="${safeLocale} translation status">`,
        segments,
        '</svg>',
        '',
    ].join('\n')
}

export const LEGEND_STATES = STATES
const LEGEND_SIZE = 12

// The README legend uses one solid swatch per state. They are generated from the same palette
// as the status bars, so the two can never disagree.
export function renderLegendSvg(state: (typeof STATES)[number], palette?: Partial<Palette>) {
    const fill = escapeXml(paletteValues(palette)[state])
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${LEGEND_SIZE}" height="${LEGEND_SIZE}" viewBox="0 0 ${LEGEND_SIZE} ${LEGEND_SIZE}"><rect width="${LEGEND_SIZE}" height="${LEGEND_SIZE}" fill="${fill}"/></svg>\n`
}

export function generateStatusAssets({
    i18nDir = lexmitConfig().i18nDir,
    outputDir = resolve(lexmitConfig().root, requirePresentationLayout().statusAssetDir),
}: { i18nDir?: string; outputDir?: string } = {}) {
    const inspection = inspectLocales(i18nDir)
    const summaries = buildStatusSummaries(inspection)
    const all = [summaries.source, ...summaries.targets]
    mkdirSync(outputDir, { recursive: true })
    const written = []
    for (const summary of all) {
        const filePath = resolve(outputDir, `${summary.locale}.svg`)
        const svg = renderStatusSvg(summary)
        if (!existsSync(filePath) || readFileSync(filePath, 'utf8') !== svg) {
            writeFileSync(filePath, svg, 'utf8')
            written.push(filePath)
        }
    }
    return { outputDir, written, summaries }
}
