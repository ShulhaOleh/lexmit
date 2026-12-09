import { errorMessage, withPrompt, type Ask, type CliIO, type CliOutput } from './io.mts'
import type { LocaleIssue, LocaleInspection } from './current.mts'
import type { Inspection } from './inspection.mts'
import type { BaselineReport, HistoryOptions, HistorySummary } from './history.mts'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseTargetValue, TARGET_VALUE_KIND, UNTRANSLATED_PREFIX } from './runtime.mts'
import { inspectTranslationBundle, isMechanicalSyncDebt, planFilledLocale } from './current.mts'
import {
    draftProblems,
    pairDecision,
    planTranslation,
    translationUnits,
    type DraftProblem,
    type TranslationUnit,
} from './translation-work.mts'
import { displayPath, writeLocaleAtomically } from './files.mts'
import { buildStatusSummaries, deriveTargetStatus, presentationPercentage } from './summaries.mts'
import {
    createSemanticStyles,
    detectCliCapabilities,
    renderPlaceholderText,
    renderStatus,
} from './terminal.mts'
import { lexmitConfig } from './config.mts'
import {
    inspectLocales,
    localeEnglishName,
    localeNativeName,
    SOURCE_LOCALE,
    validateLocaleId,
} from './inspection.mts'

type Styles = ReturnType<typeof createSemanticStyles>
type CliOptions = CliIO &
    HistoryOptions & { i18nDir?: string; ask?: Ask; stdin?: NodeJS.ReadableStream }
type TranslationContext = {
    ask: Ask
    englishName: string
    inspection: Inspection
    stdout: CliOutput
    styles: Styles
    locale: LocaleInspection
    totalMissing: number
}
type TranslationSession = {
    inspection: Inspection
    locale: LocaleInspection
    localePath: string
    stdout: CliOutput
    env?: NodeJS.ProcessEnv
}
type HistoryCandidate = {
    locale: string
    issue: Extract<LocaleIssue, { type: 'placeholder' | 'pending-placeholder' }>
}

export { inspectLocales, localeNativeName } from './inspection.mts'

export function isUntranslatedValue(value: string) {
    return parseTargetValue(value).kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD
}

export function formatPercentage(translated: number, total: number) {
    const percentage = Math.round((translated / total) * 1000) / 10
    return Number.isInteger(percentage) ? `${percentage}%` : `${percentage.toFixed(1)}%`
}

function validationErrors(inspection: { errors: string[] }) {
    return ['Found problems:', ...inspection.errors.map((error) => `  ${error}`)].join('\n')
}

// Effective counts include review debt whose marker is not written yet. The fallback count
// also includes those unmarked targets when their placeholders require English at runtime.
function localeCounts(
    locale: LocaleInspection,
    summary: HistorySummary | undefined,
    unwrittenFallback: Map<string, number>
) {
    const fallback =
        locale.pendingPlaceholderIncompatibleCount + (unwrittenFallback.get(locale.id) ?? 0)
    const effective = summary?.locales.get(locale.id)?.effective
    if (!effective) {
        return {
            accepted: locale.acceptedCount,
            review: locale.pendingCount,
            missing: locale.missingCount,
            translated: locale.translatedCount,
            fallback,
        }
    }
    return {
        accepted: effective.accepted,
        review: effective.review,
        missing: effective.missing,
        translated: effective.accepted + effective.review,
        fallback,
    }
}

export function formatInspection(
    inspection: Inspection,
    summary?: HistorySummary,
    unwrittenFallback: Map<string, number> = new Map()
) {
    const lines = [`${inspection.totalCount} source keys`]
    if (inspection.sourceWarnings.length > 0) {
        lines.push(`  en: ${inspection.sourceWarnings.length} warning(s)`)
    }
    for (const locale of inspection.locales) {
        const counts = localeCounts(locale, summary, unwrittenFallback)
        const percentage = formatPercentage(counts.translated, locale.totalCount)
        lines.push(
            `  ${locale.id}: ${counts.translated}/${locale.totalCount} (${percentage}), ${counts.accepted} ${summary ? 'accepted' : 'unmarked'}, ${counts.review} review, ${counts.missing} missing`
        )
        const uncertain = [...(summary?.locales.get(locale.id)?.entries.values() ?? [])].filter(
            (entry) => entry.gapIds.length > 0
        )
        if (uncertain.length > 0) {
            lines.push(
                '    ' +
                    uncertain.length +
                    ' translation(s) have incomplete historical evidence. Automatic decisions are blocked.'
            )
            const ids = new Set(uncertain.flatMap((entry) => entry.gapIds))
            for (const gap of summary!.gaps.filter((gap) => ids.has(gap.id)))
                lines.push('    ' + gap.locale + '.json@' + gap.revision + ': ' + gap.kind)
        }
        if (counts.fallback > 0) {
            lines.push(
                `    ${counts.fallback} review-pending ${counts.fallback === 1 ? 'translation uses' : 'translations use'} English fallback`
            )
        }
        if (locale.warnings.length > 0) lines.push(`    ${locale.warnings.length} warning(s)`)
        if (counts.missing > 0) lines.push(`    Next: lexmit translate ${locale.id}`)
        if (counts.review > 0) lines.push(`    Next: lexmit review ${locale.id}`)
    }

    const diagnostics = [
        ...inspection.sourceWarnings.map((issue) => ({
            issue,
            localeName: 'English',
        })),
        ...inspection.locales.flatMap((locale) => [
            ...locale.reviewNotices.map((issue) => ({
                issue,
                localeName: localeNativeName(locale.id),
            })),
            ...locale.warnings.map((issue) => ({
                issue,
                localeName: localeNativeName(locale.id),
            })),
        ]),
    ]
    for (const { issue, localeName } of diagnostics) {
        lines.push('', ...formatLocaleIssue(issue, localeName))
    }
    return lines.join('\n')
}

function translationLocale(inspection: Inspection, localeId: string) {
    const locale = inspection.locales.find(({ id }) => id === localeId)
    if (!locale) {
        const available = inspection.locales.map(({ id }) => id).join(', ')
        throw new Error(`Unknown translation locale '${localeId}'. Available locales: ${available}`)
    }
    return locale
}

function isStatusCommand(args: string[]) {
    return (
        args[0] === '--status' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))
    )
}

export function runI18nStatus({
    i18nDir = lexmitConfig().i18nDir,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    baselineLine,
    json = false,
    statusBaseline = null,
}: CliOptions & {
    baselineLine?: string
    json?: boolean
    statusBaseline?: BaselineReport | null
} = {}) {
    let inspection
    try {
        inspection = inspectLocales(i18nDir)
        const summaries = buildStatusSummaries(inspection)
        if (json) {
            const report = {
                baseline: statusBaseline,
                source: summaries.source.locale,
                total: summaries.source.total,
                locales: summaries.targets.map((summary) => {
                    const status = deriveTargetStatus(summary)
                    return {
                        locale: status.locale,
                        accepted: status.accepted,
                        review: status.pending,
                        missing: status.missing,
                        reviewUsingEnglishFallback: status.usesEnglishFallback,
                        coverage: presentationPercentage(status.translated, status.total),
                        acceptedCoverage: presentationPercentage(status.accepted, status.total),
                    }
                }),
            }
            stdout.write(`${JSON.stringify(report, null, 4)}\n`)
            return 0
        }
        if (baselineLine) stdout.write(`${baselineLine}\n`)
        renderStatus({
            summaries,
            capabilities: detectCliCapabilities({ stdout, env }),
            nativeName: localeNativeName,
            stdout,
        })
        return 0
    } catch (error) {
        stderr.write(`lexmit status: ${errorMessage(error)}\n`)
        return 1
    }
}

function formatPlaceholderNames(tokens: string[]) {
    return tokens.join(', ')
}

function formatLocaleIssue(issue: LocaleIssue, localeName: string) {
    switch (issue.type) {
        case 'invalid-json':
            return ['File:', '  invalid JSON', `  ${issue.detail ?? 'Could not parse the file'}`]
        case 'duplicate-key':
        case 'key-collision':
            return ['File:', `  ${issue.detail}`]
        case 'invalid-root':
            return ['File:', '  expected a JSON object']
        case 'empty-source':
            return ['File:', '  source locale has no strings']
        case 'empty':
            return [`${issue.key}:`, '  empty translation']
        case 'invalid-value':
            return [`${issue.key}:`, '  expected a string or nested object']
        case 'unknown-key':
            return [
                `${issue.key}:`,
                '  key does not exist in en.json',
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
            ]
        case 'obsolete-target':
            return [
                `${issue.key}:`,
                '  obsolete key contains target-language content',
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
                '  Remove or relocate it manually. lexmit fill does not delete target text.',
            ]
        case 'invalid-marker':
            return [
                `${issue.key}:`,
                '  invalid workflow marker syntax',
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
                `  ${issue.detail}`,
            ]
        case 'empty-marker':
            return [
                `${issue.key}:`,
                '  workflow marker payload must contain non-whitespace text',
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
            ]
        case 'stale-scaffold':
            return [
                `${issue.key}:`,
                '  stale untranslated scaffold',
                `  English: ${JSON.stringify(issue.sourceValue)}`,
                `  Scaffold: ${JSON.stringify(issue.localeValue)}`,
                '  Run lexmit fill to refresh it.',
            ]
        case 'placeholder': {
            const lines = [
                `${issue.key}:`,
                '  placeholder mismatch',
                `  English: ${JSON.stringify(issue.sourceValue)}`,
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
            ]
            if (issue.missing.length > 0) {
                lines.push(`  Missing placeholder: ${formatPlaceholderNames(issue.missing)}`)
            }
            if (issue.unexpected.length > 0) {
                lines.push(`  Unexpected placeholder: ${formatPlaceholderNames(issue.unexpected)}`)
            }
            return lines
        }
        case 'pending-placeholder': {
            const lines = [
                `${issue.key}:`,
                '  review pending has incompatible placeholders; runtime uses English',
                `  English: ${JSON.stringify(issue.sourceValue)}`,
                `  ${localeName}: ${JSON.stringify(issue.localeValue)}`,
            ]
            if (issue.missing.length > 0) {
                lines.push(`  Missing placeholder: ${formatPlaceholderNames(issue.missing)}`)
            }
            if (issue.unexpected.length > 0) {
                lines.push(`  Unexpected placeholder: ${formatPlaceholderNames(issue.unexpected)}`)
            }
            return lines
        }
        case 'unicode': {
            const codePoint = issue.codePoint ? ` ${issue.codePoint}` : ''
            const name = issue.name ? ` (${issue.name})` : ''
            const position = Number.isInteger(issue.position)
                ? ` at position ${issue.position}`
                : ''
            return [
                `${issue.key}:`,
                `  ${issue.severity}${codePoint}${name}${position}: ${issue.description}`,
            ]
        }
        default:
            throw new Error(`Unknown locale validation issue '${(issue as LocaleIssue).type}'`)
    }
}

export function formatLocaleReport(inspection: Inspection, localeId: string, includeNext = true) {
    const locale = translationLocale(inspection, localeId)
    const localeName = localeNativeName(locale.id)
    const percentage = formatPercentage(locale.translatedCount, locale.totalCount)
    const coverage = `Coverage: ${locale.translatedCount}/${locale.totalCount} translated (${percentage})`
    const missing = `Missing: ${locale.missingKeys.length} ${locale.missingKeys.length === 1 ? 'key' : 'keys'}`

    const lines = [`${locale.id}.json`]
    if (locale.issues.length === 0) {
        lines.push('Valid')
    } else {
        const problemLabel =
            locale.issues.length === 1 ? 'validation problem' : 'validation problems'
        lines.push(`${locale.issues.length} ${problemLabel}`)
    }
    for (const issue of locale.issues) {
        lines.push('', ...formatLocaleIssue(issue, localeName))
    }
    for (const notice of locale.reviewNotices) {
        lines.push('', ...formatLocaleIssue(notice, localeName))
    }
    for (const warning of locale.warnings) {
        lines.push('', ...formatLocaleIssue(warning, localeName))
    }
    for (const warning of inspection.sourceWarnings) {
        lines.push('', 'English source warning', ...formatLocaleIssue(warning, 'English'))
    }
    lines.push('', coverage, missing)
    if (includeNext && locale.missingKeys.length > 0)
        lines.push(`Next: lexmit translate ${locale.id}`)
    if (locale.pendingCount > 0) lines.push(`Review pending: ${locale.pendingCount}`)
    if (includeNext && locale.pendingCount > 0) lines.push(`Next: lexmit review ${locale.id}`)
    if (locale.pendingPlaceholderIncompatibleCount > 0) {
        lines.push(
            `English fallback: ${locale.pendingPlaceholderIncompatibleCount} pending translation(s)`
        )
    }
    return lines.join('\n')
}

function formatSourceReport(inspection: Inspection) {
    const lines = [`${inspection.sourceLocale}.json`]
    if (inspection.sourceIssues.length === 0) {
        lines.push('Valid')
    } else {
        const problemLabel =
            inspection.sourceIssues.length === 1 ? 'validation problem' : 'validation problems'
        lines.push(`${inspection.sourceIssues.length} ${problemLabel}`)
    }
    for (const issue of inspection.sourceIssues) {
        lines.push('', ...formatLocaleIssue(issue, 'English'))
    }
    for (const warning of inspection.sourceWarnings) {
        lines.push('', ...formatLocaleIssue(warning, 'English'))
    }
    lines.push('', `Source strings: ${inspection.totalCount}`)
    return lines.join('\n')
}

export function formatMissingReport(inspection: Inspection, localeId: string, styles?: Styles) {
    const locale = translationLocale(inspection, localeId)

    const percentage = formatPercentage(locale.translatedCount, locale.totalCount)
    const missingLabel = locale.missingKeys.length === 1 ? 'missing key' : 'missing keys'
    const lines = [
        `${localeNativeName(locale.id)} (${locale.id}): ${locale.translatedCount}/${locale.totalCount} translated, ${percentage}`,
        `${locale.missingKeys.length} ${missingLabel}`,
    ]

    for (const [index, key] of locale.missingKeys.entries()) {
        lines.push(
            '',
            `${index + 1}. ${key}`,
            `  English: ${renderPlaceholderText(JSON.stringify(inspection.sourceStrings[key]), styles)}`
        )
    }
    if (locale.missingKeys.length > 0) lines.push('', `Next: lexmit translate ${locale.id}`)
    return lines.join('\n')
}

function formatSourceText(value: string, styles: Styles) {
    return value
        .split('\n')
        .map((line) => `  ${renderPlaceholderText(line, styles)}`)
        .join('\n')
}

function formatDraftProblem(problem: DraftProblem) {
    switch (problem.code) {
        case 'invalid-marker':
            return `  Invalid workflow marker syntax: ${problem.detail}`
        case 'reserved-prefix':
            return '  A translation must not begin with the reserved "! " or "? " prefix.'
        case 'missing-placeholder':
            return `  Missing placeholder: ${formatPlaceholderNames(problem.tokens)}`
        case 'unexpected-placeholder':
            return `  Unexpected placeholder: ${formatPlaceholderNames(problem.tokens)}`
        case 'unsafe-unicode': {
            const { finding } = problem
            return `  Unsafe Unicode: ${finding.codePoint ?? finding.description}${finding.name ? ` (${finding.name})` : ''}`
        }
    }
}

function formatTranslationProblems(sourceValue: string, localeValue: string) {
    return draftProblems(sourceValue, localeValue).map(formatDraftProblem)
}

async function promptTranslation({
    ask,
    stdout,
    sourceLabel,
    sourceValue,
    translationLabel,
    styles,
}: {
    ask: Ask
    stdout: CliOutput
    sourceLabel: string
    sourceValue: string
    translationLabel: string
    styles: Styles
}) {
    stdout.write(
        `${sourceLabel}:\n${formatSourceText(sourceValue, styles)}\n\n${translationLabel} (Enter to skip):\n`
    )

    while (true) {
        const answer = await ask('> ')
        if (answer.trim().length === 0) return null

        const problems = formatTranslationProblems(sourceValue, answer)
        if (problems.length === 0) return answer

        stdout.write(
            `\nInvalid translation:\n${problems.join('\n')}\n\nEnter the translation again, or press Enter to skip:\n`
        )
    }
}

async function promptPair(
    unit: Extract<TranslationUnit, { kind: 'pair' }>,
    context: TranslationContext
): Promise<[string, string][] | null> {
    const { ask, englishName, inspection, stdout, styles } = context
    while (true) {
        const singular = await promptTranslation({
            ask,
            stdout,
            sourceLabel: 'Singular English source',
            sourceValue: inspection.sourceStrings[unit.single]!,
            translationLabel: `${englishName} singular translation`,
            styles,
        })
        stdout.write('\n')
        const plural = await promptTranslation({
            ask,
            stdout,
            sourceLabel: 'Plural English source',
            sourceValue: inspection.sourceStrings[unit.plural]!,
            translationLabel: `${englishName} plural translation`,
            styles,
        })

        const decision = pairDecision(singular, plural)
        if (decision === 'skip') return null
        if (decision === 'save') {
            return [
                [unit.single, singular!],
                [unit.plural, plural!],
            ]
        }

        stdout.write(
            '\nSingular/plural translations must be completed together.\n\nRe-enter both translations or skip both.\n\n'
        )
    }
}

async function promptUnit(
    unit: TranslationUnit,
    context: TranslationContext
): Promise<[string, string][] | null> {
    const { ask, englishName, inspection, stdout, styles } = context
    if (unit.kind === 'pair') {
        const [first, second] = Object.values(unit.positions).sort((a, b) => a - b)
        stdout.write(
            `[${first}-${second}/${context.totalMissing}] ${unit.single} / ${unit.plural}\n\n`
        )
        return promptPair(unit, context)
    }

    stdout.write(`[${unit.position}/${context.totalMissing}] ${unit.key}\n\n`)
    if (unit.counterpart) {
        const counterpart = context.locale.targetValues[unit.counterpart]
        stdout.write(
            `Existing counterpart (${unit.counterpart}):\n${formatSourceText((counterpart as Extract<typeof counterpart, { kind: 'accepted' | 'pending' }>).targetText, styles)}\n\n`
        )
    }
    const translation = await promptTranslation({
        ask,
        stdout,
        sourceLabel: 'English source',
        sourceValue: inspection.sourceStrings[unit.key]!,
        translationLabel: `${englishName} translation`,
        styles,
    })
    return translation === null ? null : [[unit.key, translation]]
}

function formatInteractiveStatus(localeName: string, locale: LocaleInspection) {
    const percentage = formatPercentage(locale.translatedCount, locale.totalCount)
    const missingLabel = locale.missingKeys.length === 1 ? 'missing key' : 'missing keys'
    return `${localeName} (${locale.id})\n\n${locale.translatedCount}/${locale.totalCount} translated - ${percentage}\n${locale.missingKeys.length} ${missingLabel}`
}

async function translateLocaleSession({
    ask,
    inspection,
    locale,
    localePath,
    stdout,
    env = process.env,
}: TranslationSession & { ask: Ask }) {
    const localeName = localeNativeName(locale.id)
    const englishName = localeEnglishName(locale.id)

    if (locale.missingKeys.length === 0) {
        const percentage = formatPercentage(locale.translatedCount, locale.totalCount)
        stdout.write(
            `${localeName} (${locale.id})\nPath: ${displayPath(localePath)}\n\n${locale.translatedCount}/${locale.totalCount} translated, ${percentage}\n\nNo missing translations.\nLocale is valid\n`
        )
        return
    }

    stdout.write(`${localeName} (${locale.id})\nPath: ${displayPath(localePath)}\n`)
    stdout.write(
        `\n${locale.translatedCount}/${locale.totalCount} translated - ${locale.missingKeys.length} missing\nMarker reminder: ! means translate this; no prefix means accepted translation.\n\nPress Ctrl+C to cancel.\n\n`
    )

    let current: LocaleInspection = locale
    let saved = 0
    let skipped = 0
    const units = translationUnits(locale.missingKeys, inspection.pairedKeys)
    const context = {
        ask,
        englishName,
        inspection,
        locale,
        styles: createSemanticStyles(detectCliCapabilities({ stdout, env }).color),
        stdout,
        totalMissing: locale.missingKeys.length,
    }

    for (const unit of units) {
        const completed = await promptUnit(unit, context)
        if (completed === null) {
            skipped += 1
            stdout.write('\n')
            continue
        }

        const plan = planTranslation(inspection, current, unit, Object.fromEntries(completed))
        if (plan.kind === 'rejected') throw new Error(validationErrors(plan))
        // The prompts validated every answer, so anything other than a write is a bug.
        if (plan.kind !== 'write') throw new Error(`Unexpected translation plan '${plan.kind}'`)

        writeLocaleAtomically(localePath, plan.bundle)
        current = plan.next
        saved += 1
        stdout.write('\nSaved\n\n')
    }

    stdout.write(
        `\n${formatInteractiveStatus(localeName, current)}\nSaved: ${saved}\nSkipped: ${skipped}\nRemaining: ${current.missingKeys.length}\nProgress already written remains saved.\n\n`
    )
    stdout.write('Locale is valid\n')
}

function usageText() {
    return [
        'lexmit translation CLI',
        '',
        '!  translate this',
        '?  review this',
        'no prefix  accepted translation',
        '',
        'Set up',
        '  lexmit init                 Add the config, README markers and GitHub workflow',
        '',
        'Inspect',
        '  lexmit help                 Show this workflow guide',
        '  lexmit --version            Print the installed lexmit version',
        '  lexmit status [--json]      Show stored marker coverage for all languages',
        '  lexmit check [locale]       Validate the source or one locale',
        '  lexmit missing <locale>     List missing keys with English source text',
        '',
        'Prepare',
        '  lexmit fill <locale>        Fill an existing locale with marked English text',
        '  lexmit create <locale>      Create an IDE-ready locale with marked English text',
        '  lexmit sync [locale]        Reconcile locale workflow state',
        '',
        'Translate',
        '  lexmit translate <locale>   Continue an existing locale',
        '  lexmit review <locale>      Review Pending target translations',
        '',
        'Automation',
        '  lexmit verify [--staged|--synchronized]  Check translation data from Git history',
        '  lexmit presentation --check|--write      Check or write the README block and SVGs',
        '  lexmit contributors                      Refresh translator credits from GitHub',
        '  lexmit guard <base-revision>             Prove the writer changed only owned files',
        '  lexmit tree-state                        Print a hash of the owned files',
    ].join('\n')
}

function runScaffoldI18n(
    command: string,
    localeId: string,
    {
        i18nDir = lexmitConfig().i18nDir,
        stdout = process.stdout,
        stderr = process.stderr,
    }: CliOptions = {}
) {
    try {
        validateLocaleId(localeId)
    } catch (error) {
        stderr.write(`lexmit ${command.slice(2)}: ${errorMessage(error)}\n`)
        return 2
    }

    if (localeId === SOURCE_LOCALE) {
        stderr.write(
            `lexmit ${command.slice(2)}: locale '${SOURCE_LOCALE}' is the English source, not a target locale.\n`
        )
        return 2
    }

    let inspection
    try {
        inspection = inspectLocales(i18nDir)
    } catch (error) {
        stderr.write(`lexmit ${command.slice(2)}: ${errorMessage(error)}\n`)
        return 1
    }
    if (inspection.sourceErrors.length > 0) {
        stderr.write(`${validationErrors({ errors: inspection.sourceErrors })}\n`)
        return 1
    }

    const localePath = resolve(i18nDir, `${localeId}.json`)
    const localeExists = existsSync(localePath)
    const create = command === '--create'
    if (create && localeExists) {
        stderr.write(
            `Locale '${localeId}' already exists.\n\nAdd its missing keys with:\n  lexmit fill ${localeId}\n`
        )
        return 1
    }
    if (!create && !localeExists) {
        stderr.write(
            `Locale '${localeId}' does not exist.\n\nCreate it with:\n  lexmit create ${localeId}\n`
        )
        return 1
    }

    const locale = localeExists
        ? translationLocale(inspection, localeId)
        : inspectTranslationBundle(localeId, {}, inspection.sourceStrings, inspection.sourceKeys)
    const plan = planFilledLocale(inspection, locale)
    if (!('bundle' in plan)) {
        const localeName = localeNativeName(locale.id)
        const problemLabel = plan.errors.length === 1 ? 'validation problem' : 'validation problems'
        const lines = [`${locale.id}.json`, `${plan.errors.length} ${problemLabel}`]
        for (const issue of plan.errors) lines.push('', ...formatLocaleIssue(issue, localeName))
        stderr.write(`${lines.join('\n')}\n`)
        return 1
    }

    const ordered = plan.bundle
    const candidate = inspectTranslationBundle(
        localeId,
        ordered,
        inspection.sourceStrings,
        inspection.sourceKeys
    )
    if (candidate.errors.length > 0) {
        stderr.write(`${validationErrors(candidate)}\n`)
        return 1
    }

    let changed
    try {
        changed = writeLocaleAtomically(localePath, ordered)
    } catch (error) {
        stderr.write(`lexmit ${command.slice(2)}: ${errorMessage(error)}\n`)
        return 1
    }
    const action = create ? 'Created' : 'Updated'
    if (!changed) {
        stdout.write(`${localeNativeName(localeId)} (${localeId}) is already canonical.\n`)
        return 0
    }
    stdout.write(
        `${action} ${displayPath(localePath)}.\nScaffolds added: ${plan.addedScaffolds}\nScaffolds refreshed: ${plan.refreshedScaffolds}\nObsolete scaffolds removed: ${plan.removedScaffolds}\nTarget-language text preserved.\nReplace values starting with "${UNTRANSLATED_PREFIX}" as you translate.\nCoverage remains ${formatPercentage(candidate.translatedCount, candidate.totalCount)}.\n`
    )
    if (candidate.missingKeys.length > 0) stdout.write(`Next: lexmit translate ${localeId}\n`)
    return 0
}

export function runCheckI18n(
    args: string[],
    {
        stdout = process.stdout,
        stderr = process.stderr,
        env = process.env,
        ...options
    }: CliOptions = {}
) {
    const usage = usageText()
    const commandName = args[0] === '--missing' ? 'lexmit missing' : 'lexmit check'
    if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
        stdout.write(`${usage}\n`)
        return 0
    }

    const supported =
        args.length === 0 ||
        isStatusCommand(args) ||
        (args.length === 2 && ['--missing', '--locale'].includes(args[0]!))
    if (!supported) {
        stderr.write(`${usage}\n`)
        return 2
    }

    // Help and usage errors must work without a config file.
    const i18nDir = options.i18nDir ?? lexmitConfig().i18nDir

    if (isStatusCommand(args)) {
        return runI18nStatus({ i18nDir, stdout, stderr, env, json: args[1] === '--json' })
    }

    let inspection
    try {
        inspection = inspectLocales(i18nDir)
    } catch (error) {
        stderr.write(`${commandName}: ${errorMessage(error)}\n`)
        return 1
    }

    if (args[0] === '--locale') {
        if (args[1] === SOURCE_LOCALE) {
            const report = `${formatSourceReport(inspection)}\n`
            if (inspection.sourceErrors.length > 0) {
                stderr.write(report)
                return 1
            }
            stdout.write(report)
            return 0
        }

        if (inspection.sourceErrors.length > 0) {
            stderr.write(`${validationErrors({ errors: inspection.sourceErrors })}\n`)
            return 1
        }

        try {
            const locale = translationLocale(inspection, args[1]!)
            const report = `${formatLocaleReport(inspection, locale.id)}\n`
            if (locale.issues.length > 0) {
                stderr.write(report)
                return 1
            }
            stdout.write(report)
            return 0
        } catch (error) {
            stderr.write(`${commandName}: ${errorMessage(error)}\n`)
            return 2
        }
    }

    if (args.length === 2 && args[0] === '--missing') {
        if (inspection.sourceErrors.length > 0) {
            stderr.write(`${validationErrors({ errors: inspection.sourceErrors })}\n`)
            return 1
        }
        try {
            const locale = translationLocale(inspection, args[1]!)
            if (locale.issues.some((issue) => !isMechanicalSyncDebt(locale, issue))) {
                stderr.write(`${formatLocaleReport(inspection, locale.id)}\n`)
                return 1
            }
            const styles = createSemanticStyles(detectCliCapabilities({ stdout, env }).color)
            stdout.write(`${formatMissingReport(inspection, locale.id, styles)}\n`)
            return 0
        } catch (error) {
            stderr.write(`${commandName}: ${errorMessage(error)}\n`)
            return 2
        }
    }

    if (inspection.errors.length > 0) {
        stderr.write(`${validationErrors(inspection)}\n`)
        return 1
    }

    if (args.length === 0) {
        stdout.write(`${formatInspection(inspection)}\n`)
        return 0
    }

    throw new Error('Supported i18n arguments were not handled')
}

async function runSessionWithInput(
    session: TranslationSession,
    { ask, stdin, stdout }: CliOptions
) {
    if (ask) return translateLocaleSession({ ...session, ask })

    return withPrompt(stdin ?? process.stdin, stdout ?? process.stdout, (prompt) =>
        translateLocaleSession({ ...session, ask: prompt })
    )
}

type TranslationPreflight =
    | { ok: true; inspection: Inspection; locale: LocaleInspection; localePath: string }
    | {
          ok: false
          code:
              | 'invalid-locale-id'
              | 'source-locale'
              | 'locale-not-found'
              | 'inspection-failed'
              | 'source-invalid'
              | 'locale-invalid'
          message: string
          exitCode: 1 | 2
          issues?: LocaleIssue[]
      }

// A target that fails to parse shows every key as missing, so a save after it would overwrite
// the file. lexmit translate refuses a locale with structural issues before asking anything,
// and so does every other caller of this function.
// Scaffolds that lexmit sync would refresh or remove hold no translation, so preflight lets
// them through.
export function translationPreflight(
    localeId: string,
    i18nDir: string,
    includeNext = true
): TranslationPreflight {
    try {
        validateLocaleId(localeId)
    } catch (error) {
        const message = `lexmit translate: ${errorMessage(error)}`
        return { ok: false, code: 'invalid-locale-id', message, exitCode: 2 }
    }

    if (localeId === SOURCE_LOCALE) {
        const message = `Locale '${SOURCE_LOCALE}' is the English source and is not translated here.`
        return { ok: false, code: 'source-locale', message, exitCode: 2 }
    }

    const localePath = resolve(i18nDir, `${localeId}.json`)
    if (!existsSync(localePath)) {
        const message = `Locale '${localeId}' does not exist.\n\nCreate it with:\n  lexmit create ${localeId}`
        return { ok: false, code: 'locale-not-found', message, exitCode: 1 }
    }

    let inspection
    try {
        inspection = inspectLocales(i18nDir)
    } catch (error) {
        const message = `lexmit translate: ${errorMessage(error)}`
        return { ok: false, code: 'inspection-failed', message, exitCode: 1 }
    }
    if (inspection.sourceErrors.length > 0) {
        const message = validationErrors({ errors: inspection.sourceErrors })
        const issues = inspection.sourceIssues
        return { ok: false, code: 'source-invalid', message, exitCode: 1, issues }
    }

    const locale = translationLocale(inspection, localeId)
    if (locale.issues.some((issue) => !isMechanicalSyncDebt(locale, issue))) {
        const message = formatLocaleReport(inspection, locale.id, includeNext)
        return { ok: false, code: 'locale-invalid', message, exitCode: 1, issues: locale.issues }
    }
    return { ok: true, inspection, locale, localePath }
}

async function runInteractiveI18n(
    localeId: string,
    {
        ask,
        i18nDir = lexmitConfig().i18nDir,
        stdin = process.stdin,
        stdout = process.stdout,
        stderr = process.stderr,
        env = process.env,
    }: CliOptions = {}
) {
    const preflight = translationPreflight(localeId, i18nDir)
    if (!preflight.ok) {
        stderr.write(`${preflight.message}\n`)
        return preflight.exitCode
    }
    const { inspection, locale, localePath } = preflight

    try {
        await runSessionWithInput(
            { inspection, locale, localePath, stdout, env },
            { ask, stdin, stdout }
        )
        return 0
    } catch (error) {
        stderr.write(`lexmit translate: ${errorMessage(error)}\n`)
        return 1
    }
}

// Structural inspection sees that a translation's placeholders disagree with English. It
// cannot see whether that is a broken translation or a translation whose English moved and
// whose Review marker the bot has not written yet. Only Git separates those.
const HISTORY_DEPENDENT_ISSUE = 'placeholder'

function deferrableIssues(inspection: Inspection) {
    const mechanical = []
    const historyDependent: HistoryCandidate[] = []
    for (const locale of inspection.locales) {
        for (const issue of locale.issues) {
            if (!issue.message) continue
            if (isMechanicalSyncDebt(locale, issue)) {
                mechanical.push({ locale: locale.id, issue })
                continue
            }
            if (issue.type !== HISTORY_DEPENDENT_ISSUE) continue
            historyDependent.push({ locale: locale.id, issue })
        }
    }
    return { mechanical, historyDependent }
}

// The history module is loaded here rather than at the top of the file so every other command,
// including the history-independent scaffolding ones, keeps working with no Git at all.
async function resolveWithHistory(candidates: HistoryCandidate[], options: CliOptions) {
    const history = await import('./history.mts')
    const outOfScope = {
        summary: undefined,
        review: undefined,
        unavailable:
            'The locale directory is outside the configured history scope. Supply cwd and localeDir.',
    }
    // A locale folder given without its history scope is checked as plain files. That decision
    // must not read the config.
    if (options.i18nDir && options.cwd === undefined && options.localeDir === undefined) {
        return outOfScope
    }
    const cwd = options.cwd ?? lexmitConfig().root
    const localeDir = options.localeDir ?? lexmitConfig().localeDir
    if (options.i18nDir && resolve(options.i18nDir) !== resolve(cwd, localeDir)) return outOfScope
    try {
        const committed = history.analyzeCommittedHistory({
            cwd,
            localeDir,
            baseline: options.baseline,
            localeId: options.localeId,
        })
        const prospective = history.analyzeRepairableProspective(
            committed,
            history.workingTreeSnapshot(cwd, localeDir, options.localeId)
        )
        history.assertHistoryDecisionEvidence(prospective)
        const summary = history.summarizeHistory(prospective)
        const review = candidates.filter(({ locale, issue }) =>
            history.canDeferPlaceholderMismatch(summary.locales.get(locale)?.entries.get(issue.key))
        )
        return { summary, review, unavailable: undefined }
    } catch (error) {
        if (!(error instanceof history.I18nHistoryUnavailableError)) throw error
        return { summary: undefined, review: undefined, unavailable: error.message.split('\n')[0] }
    }
}

export async function runI18nValidation(options: CliOptions = {}) {
    const {
        i18nDir = lexmitConfig().i18nDir,
        stdout = process.stdout,
        stderr = process.stderr,
    } = options
    let inspection
    try {
        inspection = inspectLocales(i18nDir, options.localeId)
    } catch (error) {
        stderr.write(`lexmit check: ${errorMessage(error)}\n`)
        return 1
    }

    const { mechanical, historyDependent } = deferrableIssues(inspection)
    const deferred = new Set(mechanical.map(({ issue }) => issue.message))
    let resolved: Awaited<ReturnType<typeof resolveWithHistory>>
    try {
        resolved = await resolveWithHistory(historyDependent, options)
    } catch (error) {
        stderr.write(`lexmit check: ${errorMessage(error)}\n`)
        return 1
    }
    const { summary, review, unavailable } = resolved
    const unwrittenFallback = new Map()
    for (const { locale, issue } of review ?? []) {
        deferred.add(issue.message)
        unwrittenFallback.set(locale, (unwrittenFallback.get(locale) ?? 0) + 1)
    }

    const errors = inspection.errors.filter((error) => !deferred.has(error))
    if (errors.length > 0) {
        stderr.write(`${validationErrors({ errors })}\n`)
        return 1
    }

    // Guessing here would either reject a valid tree awaiting Review or accept a broken
    // translation. Neither is acceptable, so the command says what it could not determine.
    if (!summary && historyDependent.length > 0) {
        stderr.write(
            [
                'lexmit check: semantic validity is unverified.',
                ...historyDependent.map(({ issue }) => `  ${issue.message}`),
                '',
                'Each of these is either a broken translation or a translation awaiting Review',
                'after an English change. Full i18n history is required to tell them apart.',
                unavailable,
                '',
            ].join('\n')
        )
        return 1
    }

    if (deferred.size > 0) {
        stdout.write(
            `${deferred.size} derived marker update(s) pending. The translation status workflow writes them.\n`
        )
    }
    if (options.localeId) {
        const reportInspection = {
            ...inspection,
            locales: inspection.locales.map((locale) => ({
                ...locale,
                issues: locale.issues.filter((issue) => !deferred.has(issue.message)),
            })),
        }
        stdout.write(formatLocaleReport(reportInspection, options.localeId) + '\n')
    }
    stdout.write(`${formatInspection(inspection, summary, unwrittenFallback)}\n`)
    if (!summary) stdout.write(`Effective state unverified (${unavailable})\n`)
    return 0
}

export async function runI18nCli(args: string[], options: CliOptions = {}) {
    const localeCheck =
        (args.length === 1 && !args[0]!.startsWith('-')) ||
        (args.length === 2 && args[0] === '--locale')
    if (localeCheck) {
        const localeId = args.length === 1 ? args[0]! : args[1]!
        if (localeId === SOURCE_LOCALE) return runCheckI18n(['--locale', localeId], options)
        try {
            validateLocaleId(localeId)
            if (
                !existsSync(resolve(options.i18nDir ?? lexmitConfig().i18nDir, localeId + '.json'))
            ) {
                throw new Error('Unknown translation locale: ' + localeId)
            }
        } catch (error) {
            const stderr = options.stderr ?? process.stderr
            stderr.write(`lexmit check: ${errorMessage(error)}\n`)
            return 2
        }
        return runI18nValidation({ ...options, localeId })
    }

    if (args[0] === '--sync') {
        const { runI18nSync } = await import('./sync.mts')
        return runI18nSync(args.slice(1), options)
    }

    if (args[0] === '--review') {
        const { runI18nReview } = await import('./review.mts')
        return runI18nReview(args.slice(1), options)
    }

    if (args.length === 2 && ['--fill', '--create'].includes(args[0]!)) {
        return runScaffoldI18n(args[0]!, args[1]!, options)
    }

    if (args.length === 2 && args[0] === '--translate') {
        return runInteractiveI18n(args[1]!, options)
    }
    if (args.length === 0) return runI18nValidation(options)
    // Status reads only the stored markers, but it names the baseline the history commands
    // start from. A locale folder given without its config is reported as plain files.
    if (isStatusCommand(args) && options.i18nDir === undefined) {
        const { describeHistoryBaseline, reportHistoryBaseline } = await import('./history.mts')
        const { root, i18nDir } = lexmitConfig()
        if (args[1] === '--json') {
            const statusBaseline = reportHistoryBaseline({ cwd: root })
            return runI18nStatus({ ...options, i18nDir, json: true, statusBaseline })
        }
        return runI18nStatus({
            ...options,
            i18nDir,
            baselineLine: describeHistoryBaseline({ cwd: root }),
        })
    }
    return runCheckI18n(args, options)
}
