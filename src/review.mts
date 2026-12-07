import { errorMessage, withPrompt, type Ask, type CliIO, type CliOutput } from './io.mts'
import type { LocaleIssue } from './current.mts'
import type { LocaleBundle } from './files.mts'
import type { HistoryAnalysis, HistoryOptions } from './history.mts'
import type { HistorySnapshot } from './history-events.mts'
import { normalize } from './history-events.mts'
import type { Inspection } from './inspection.mts'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { lexmitConfig } from './config.mts'
import {
    formatTargetValue,
    placeholderTokenDifferences,
    PENDING_PREFIX,
    TARGET_VALUE_KIND,
} from './runtime.mts'
import { draftProblems, placeholderNames, type DraftProblem } from './translation-work.mts'
import { displayPath, setOwn, writeLocaleAtomically } from './files.mts'
import { createSemanticStyles, detectCliCapabilities, renderPlaceholderText } from './terminal.mts'
import { isMechanicalSyncDebt } from './current.mts'
import {
    analyzeCommittedHistory,
    analyzeRepairableProspective,
    EFFECTIVE_STATE,
    I18nHistoryUnavailableError,
    summarizeHistory,
    canDeferPlaceholderMismatch,
    snapshotFromBundles,
    workingTreeSnapshot,
} from './history.mts'
import {
    inspectLocales,
    localeEnglishName,
    localeNativeName,
    SOURCE_LOCALE,
    validateLocaleId,
} from './inspection.mts'

export type Candidate = ReturnType<typeof buildReviewCandidates>[number]
export type KeepAvailability =
    | { available: true }
    | { available: false; reason: 'placeholder-mismatch' }
    | {
          available: false
          reason: 'no-acceptance-diff'
          remediation: 'sync-and-commit' | 'commit-explicit-marker'
      }

type Review = ReturnType<typeof prepareI18nReview>
type ReviewSession = Pick<Review, 'localePath' | 'candidates'> & {
    locale: Pick<Review['locale'], 'id' | 'bundle'>
}
type ReviewWriter = (path: string, bundle: LocaleBundle) => unknown
type ReviewOptions = HistoryOptions &
    CliIO & { i18nDir?: string; ask?: Ask; stdin?: NodeJS.ReadableStream; write?: ReviewWriter }

export const REVIEW_ACTION = Object.freeze({
    EDIT: 'edit',
    KEEP: 'keep',
    SKIP: 'skip',
} as const)

export class I18nReviewValidationError extends Error {
    errors: string[]
    issues: LocaleIssue[] | undefined

    constructor(errors: string[], issues?: LocaleIssue[]) {
        super(['validation failed:', ...errors.map((error) => `  ${error}`)].join('\n'))
        this.name = 'I18nReviewValidationError'
        this.errors = errors
        this.issues = issues
    }
}

function formatSourceText(value: string, styles: ReturnType<typeof createSemanticStyles>) {
    return value
        .split('\n')
        .map((line) => `  ${renderPlaceholderText(line, styles)}`)
        .join('\n')
}

function placeholderStatus(sourceText: string, targetText: string) {
    const { missing, unexpected } = placeholderTokenDifferences(sourceText, targetText)
    return {
        missing: placeholderNames(missing),
        unexpected: placeholderNames(unexpected),
        missingTokens: missing,
        unexpectedTokens: unexpected,
        compatible: missing.length === 0 && unexpected.length === 0,
    }
}

// Acceptance is evidence in Git, so what the committed tree holds decides whether a decision
// can be recorded at all. Reading that from the working tree instead would let an uncommitted
// marker make a Keep look real when committing it would produce an empty diff.
export function buildReviewCandidates(
    history: HistoryAnalysis,
    localeId: string,
    committedSnapshot: HistorySnapshot = history.snapshot
) {
    const locale = summarizeHistory(history).locales.get(localeId)
    if (!locale) throw new Error(`Authoritative history has no target locale '${localeId}'`)
    const committedTargets = committedSnapshot.locales.get(localeId)?.targets

    const candidates = []
    for (const key of history.snapshot.source.keys()) {
        const entry = locale.entries.get(key)
        // A translation whose English moved needs review whether or not the bot has written
        // its marker yet, so the review list is built from the effective state.
        if (entry?.effectiveState !== EFFECTIVE_STATE.REVIEW) continue
        if (!entry.lineageCheckpoint && entry.gapIds.length === 0) {
            throw new Error(`Review '${localeId}' key '${key}' has no accepted lineage`)
        }

        const checkpoint = entry.lineageCheckpoint ?? entry.lastProvenCheckpoint
        const placeholders = placeholderStatus(entry.sourceText!, entry.canonicalTarget)
        candidates.push({
            locale: localeId,
            key,
            lastAcceptedSourceText: checkpoint?.rawSourceText ?? null,
            lastAcceptedTargetText: checkpoint?.rawTargetText ?? null,
            checkpointRevision: checkpoint?.revision ?? null,
            currentSourceText: entry.sourceText!,
            currentTargetText: entry.canonicalTarget,
            pendingProvenance: entry.effectiveProvenance,
            committedValue: committedTargets?.has(key)
                ? formatTargetValue(committedTargets.get(key)!)
                : undefined,
            evidenceIncomplete: entry.gapIds.length > 0,
            materialized: committedTargets?.get(key)?.kind === TARGET_VALUE_KIND.PENDING,
            placeholderCompatible: placeholders.compatible,
            missingPlaceholders: placeholders.missing,
            unexpectedPlaceholders: placeholders.unexpected,
            missingPlaceholderTokens: placeholders.missingTokens,
            unexpectedPlaceholderTokens: placeholders.unexpectedTokens,
        })
    }
    return candidates
}

function acceptanceRecordingInstruction(candidate: Candidate) {
    const remediation = candidate.evidenceIncomplete ? 'commit-explicit-marker' : 'sync-and-commit'
    return {
        remediation,
        instruction: acceptanceInstruction(remediation, candidate.locale),
    } as const
}

// review.test.mts enforces normalized edits and committed marker removal.
function wouldRecordAcceptance(candidate: Candidate, storedValue: string) {
    if (candidate.committedValue === undefined) return true
    return normalize(storedValue) !== normalize(candidate.committedValue)
}

export function keepAvailability(candidate: Candidate): KeepAvailability {
    if (!candidate.placeholderCompatible)
        return { available: false, reason: 'placeholder-mismatch' }
    if (!wouldRecordAcceptance(candidate, candidate.currentTargetText)) {
        const { remediation } = acceptanceRecordingInstruction(candidate)
        return { available: false, reason: 'no-acceptance-diff', remediation }
    }
    return { available: true }
}

export type ReviewProblem =
    | DraftProblem
    | { code: 'empty-target' }
    | { code: 'placeholder-mismatch' }
    | { code: 'no-acceptance-diff'; remediation: 'sync-and-commit' | 'commit-explicit-marker' }

// A marker error or a reserved prefix stops the checks, as for a new translation. Otherwise
// the acceptance check runs too, so every problem with the edit is reported at once.
export function reviewEditFindings(candidate: Candidate, targetText: string): ReviewProblem[] {
    if (targetText.trim().length === 0) return [{ code: 'empty-target' }]

    const problems: ReviewProblem[] = draftProblems(candidate.currentSourceText, targetText)
    const first = problems[0]?.code
    if (first === 'invalid-marker' || first === 'reserved-prefix') return problems
    if (!wouldRecordAcceptance(candidate, targetText)) {
        const { remediation } = acceptanceRecordingInstruction(candidate)
        problems.push({ code: 'no-acceptance-diff', remediation })
    }
    return problems
}

function acceptanceInstruction(
    remediation: 'sync-and-commit' | 'commit-explicit-marker',
    localeId: string
) {
    if (remediation === 'commit-explicit-marker') {
        return 'First commit an explicit review marker for this key, then review it again.'
    }
    return `Run lexmit sync ${localeId} and commit the review marker first.`
}

function formatReviewProblem(problem: ReviewProblem, localeId: string) {
    switch (problem.code) {
        case 'empty-target':
            return 'Target text must not be empty.'
        case 'invalid-marker':
            return `Invalid workflow marker syntax: ${problem.detail}`
        case 'reserved-prefix':
            return 'An edited target must not begin with the reserved "! " or "? " prefix.'
        case 'missing-placeholder':
            return `Missing placeholder: ${problem.tokens.join(', ')}`
        case 'unexpected-placeholder':
            return `Unexpected placeholder: ${problem.tokens.join(', ')}`
        case 'unsafe-unicode': {
            const { finding } = problem
            return `Unsafe Unicode: ${finding.codePoint ?? finding.description}${finding.name ? ` (${finding.name})` : ''}`
        }
        case 'placeholder-mismatch':
            return 'Keep is unavailable because the current target has incompatible placeholders'
        case 'no-acceptance-diff':
            return (
                'This is canonically identical to the committed value, so Git would record no acceptance. ' +
                acceptanceInstruction(problem.remediation, localeId)
            )
    }
}

export function reviewEditProblems(candidate: Candidate, targetText: string) {
    return reviewEditFindings(candidate, targetText).map((problem) =>
        formatReviewProblem(problem, candidate.locale)
    )
}

export function applyReviewAction(
    candidate: Candidate,
    action: (typeof REVIEW_ACTION)[keyof typeof REVIEW_ACTION],
    editedTarget?: string
) {
    if (action === REVIEW_ACTION.SKIP) {
        return { changed: false, storedValue: `${PENDING_PREFIX}${candidate.currentTargetText}` }
    }
    if (action === REVIEW_ACTION.KEEP) {
        const availability = keepAvailability(candidate)
        if (!availability.available) {
            if (availability.reason === 'placeholder-mismatch') {
                throw new Error(
                    'Keep is unavailable because the current target has incompatible placeholders'
                )
            }
            throw new Error(
                'Keep is canonically identical to the committed value, so no acceptance could be recorded. ' +
                    acceptanceRecordingInstruction(candidate).instruction
            )
        }
        return { changed: true, storedValue: candidate.currentTargetText }
    }
    if (action !== REVIEW_ACTION.EDIT) throw new Error(`Unknown review action '${action}'`)

    if (editedTarget === undefined) throw new Error('An Edit action requires target text')
    const problems = reviewEditProblems(candidate, editedTarget)
    if (problems.length > 0) throw new I18nReviewValidationError(problems)
    return { changed: true, storedValue: editedTarget }
}

// Structural inspection cannot tell a broken translation from one whose English moved: both
// look like an accepted value whose placeholders disagree. The second case is the whole reason
// this command exists, so it must not block review. Keep stays unavailable there instead, and
// the runtime already falls back to English.
function blockingReviewIssues(
    locale: Inspection['locales'][number],
    summary: ReturnType<typeof summarizeHistory>
) {
    const entries = summary.locales.get(locale.id)?.entries
    const problems = []
    for (const issue of locale.issues) {
        if (isMechanicalSyncDebt(locale, issue)) continue
        if (
            issue.type === 'placeholder' &&
            (canDeferPlaceholderMismatch(entries?.get(issue.key)) ||
                (entries?.get(issue.key)?.gapIds.length ?? 0) > 0)
        ) {
            continue
        }
        problems.push(issueLine(locale.id, issue))
    }
    return problems
}

function issueLine(localeId: string, issue: LocaleIssue) {
    const key = issue.key ? ` key '${issue.key}'` : ''
    return issue.message ?? `'${localeId}'${key}: ${issue.detail ?? issue.type}`
}

function targetLocale(inspection: Inspection, localeId: string) {
    const locale = inspection.locales.find(({ id }) => id === localeId)
    if (!locale) {
        const available = inspection.locales.map(({ id }) => id).join(', ')
        throw new Error(`Unknown translation locale '${localeId}'. Available locales: ${available}`)
    }
    return locale
}

function replaceTargetLeaf(bundle: LocaleBundle, targetKey: string, storedValue: string) {
    let replacements = 0

    function replace(value: LocaleBundle, prefix = ''): LocaleBundle {
        const result: LocaleBundle = {}
        for (const [key, child] of Object.entries(value)) {
            const path = prefix ? `${prefix}.${key}` : key
            if (typeof child === 'string') {
                const matchesTarget = path === targetKey
                setOwn<string | LocaleBundle>(result, key, matchesTarget ? storedValue : child)
                if (matchesTarget) replacements += 1
                continue
            }
            setOwn<string | LocaleBundle>(result, key, replace(child, path))
        }
        return result
    }

    const updated = replace(bundle)
    if (replacements !== 1) {
        throw new Error(`Review target '${targetKey}' resolved to ${replacements} locale leaves`)
    }
    return updated
}

// Skip returns no value, so a caller has nothing to write back as a "? " marker. Keep and Edit
// replace exactly one leaf.
export function planReviewAction(
    bundle: LocaleBundle,
    candidate: Candidate,
    action: (typeof REVIEW_ACTION)[keyof typeof REVIEW_ACTION],
    text?: string
):
    | { kind: 'skip' }
    | { kind: 'invalid'; problems: ReviewProblem[] }
    | { kind: 'write'; bundle: LocaleBundle } {
    if (action === REVIEW_ACTION.SKIP) return { kind: 'skip' }
    if (action === REVIEW_ACTION.KEEP) {
        const availability = keepAvailability(candidate)
        if (!availability.available) {
            const problem: ReviewProblem =
                availability.reason === 'placeholder-mismatch'
                    ? { code: 'placeholder-mismatch' }
                    : { code: 'no-acceptance-diff', remediation: availability.remediation }
            return { kind: 'invalid', problems: [problem] }
        }
        const updated = replaceTargetLeaf(bundle, candidate.key, candidate.currentTargetText)
        return { kind: 'write', bundle: updated }
    }
    if (action !== REVIEW_ACTION.EDIT) throw new Error(`Unknown review action '${action}'`)
    if (text === undefined) throw new Error('An Edit action requires target text')
    // An empty answer at the Edit prompt means Skip, and the same holds for any client.
    if (text.trim().length === 0) return { kind: 'skip' }
    const problems = reviewEditFindings(candidate, text)
    if (problems.length > 0) return { kind: 'invalid', problems }
    return { kind: 'write', bundle: replaceTargetLeaf(bundle, candidate.key, text) }
}

export type AcceptedEntry = ReturnType<typeof acceptedEntries>[number]
export type AcceptedEditProblem = DraftProblem | { code: 'review-required' }

// Translators can edit text accepted for the current English, including uncommitted saves.
// Keys in Review are skipped here and need a Keep or Edit decision.
export function acceptedEntries(history: HistoryAnalysis, localeId: string) {
    const locale = summarizeHistory(history).locales.get(localeId)
    if (!locale) throw new Error(`Authoritative history has no target locale '${localeId}'`)
    const entries = []
    for (const key of history.snapshot.source.keys()) {
        const entry = locale.entries.get(key)
        if (entry?.effectiveState !== EFFECTIVE_STATE.ACCEPTED) continue
        entries.push({ key, sourceText: entry.sourceText!, targetText: entry.canonicalTarget })
    }
    return entries
}

// As with a blank Edit in review, skip the write if the draft is blank or matches the
// stored text after NFC normalization. Otherwise use the same draft checks as a new translation.
// The Accepted list includes working tree changes, but Git records acceptance against the
// committed tree. Restoring the committed text can erase an uncommitted acceptance or reopen
// a history gap. Replay the edited bundle against committed history and return review-required
// unless the key stays Accepted. Replay records a changed unmarked value as an accepted edit.
export function planAcceptedEdit(
    review: Pick<Review, 'committedHistory' | 'inspection' | 'locale'>,
    entry: AcceptedEntry,
    text: string
):
    | { kind: 'skip' }
    | { kind: 'invalid'; problems: AcceptedEditProblem[] }
    | { kind: 'write'; bundle: LocaleBundle } {
    if (text.trim().length === 0 || normalize(text) === normalize(entry.targetText)) {
        return { kind: 'skip' }
    }
    const problems = draftProblems(entry.sourceText, text)
    if (problems.length > 0) return { kind: 'invalid', problems }
    const bundle = replaceTargetLeaf(review.locale.bundle as LocaleBundle, entry.key, text)
    const planned = snapshotFromBundles(
        'accepted-edit',
        new Map<string, unknown>([
            [SOURCE_LOCALE, review.inspection.sourceBundle],
            [review.locale.id, bundle],
        ])
    )
    const history = analyzeRepairableProspective(review.committedHistory, planned)
    const state = summarizeHistory(history).locales.get(review.locale.id)?.entries.get(entry.key)
    if (state?.effectiveState !== EFFECTIVE_STATE.ACCEPTED) {
        return { kind: 'invalid', problems: [{ code: 'review-required' }] }
    }
    return { kind: 'write', bundle }
}

export function prepareI18nReview(
    options: HistoryOptions & { localeId: string; i18nDir?: string }
) {
    const cwd = options.cwd ?? lexmitConfig().root
    const localeDir = options.localeDir ?? lexmitConfig().localeDir
    const i18nDir = options.i18nDir ?? resolve(cwd, localeDir)
    const inspection = inspectLocales(i18nDir, options.localeId)
    if (inspection.sourceErrors.length > 0) {
        throw new I18nReviewValidationError(inspection.sourceErrors)
    }

    const locale = targetLocale(inspection, options.localeId)
    // Report the same locale-invalid issues as translate for symlinks, read errors, and bad JSON
    // (including duplicate keys). Replay can fail first with a less precise error.
    if (locale.bundle === undefined) {
        const lines = locale.issues.map((issue) => issueLine(locale.id, issue))
        throw new I18nReviewValidationError(lines, locale.issues)
    }

    const committedHistory = analyzeCommittedHistory({
        cwd,
        baseline: options.baseline,
        localeDir,
        revision: options.revision,
        localeId: options.localeId,
    })
    const history = analyzeRepairableProspective(
        committedHistory,
        workingTreeSnapshot(cwd, localeDir, options.localeId)
    )

    const blocking = blockingReviewIssues(locale, summarizeHistory(history))
    if (blocking.length > 0) throw new I18nReviewValidationError(blocking)

    return {
        candidates: buildReviewCandidates(history, options.localeId, committedHistory.snapshot),
        committedHistory,
        history,
        inspection,
        locale,
        localePath: resolve(i18nDir, `${options.localeId}.json`),
    }
}

function formatCandidate(
    candidate: Candidate,
    position: number,
    total: number,
    styles: ReturnType<typeof createSemanticStyles>
) {
    const status = candidate.placeholderCompatible
        ? 'compatible'
        : 'incompatible (runtime uses English)'
    return [
        `[${position}/${total}] ${candidate.key}`,
        '',
        'English at last accepted checkpoint:',
        candidate.lastAcceptedSourceText === null
            ? '  No proven acceptance is available.'
            : formatSourceText(candidate.lastAcceptedSourceText, styles),
        '',
        'Current English:',
        formatSourceText(candidate.currentSourceText, styles),
        '',
        'Current target:',
        formatSourceText(candidate.currentTargetText, styles),
        '',
        `Placeholder status: ${status}`,
    ].join('\n')
}

async function promptAction(candidate: Candidate, ask: Ask, stdout: CliOutput) {
    const availability = keepAvailability(candidate)
    const blocked = availability.available
        ? undefined
        : availability.reason === 'placeholder-mismatch'
          ? 'runtime currently uses English'
          : 'the target is canonically identical to the committed value'
    const choices = blocked
        ? `[e] Edit, [s] Skip (Keep unavailable: ${blocked})`
        : '[e] Edit, [k] Keep, [s] Skip'
    while (true) {
        stdout.write(`${choices}\n`)
        const answer = (await ask('> ')).trim().toLowerCase()
        if (answer === 'e' || answer === 'edit') return REVIEW_ACTION.EDIT
        if (answer === 's' || answer === 'skip' || answer === '') return REVIEW_ACTION.SKIP
        if (answer === 'k' || answer === 'keep') {
            if (availability.available) return REVIEW_ACTION.KEEP
            stdout.write(
                `Keep is unavailable because ${blocked}.` +
                    (availability.reason === 'no-acceptance-diff'
                        ? ' ' + acceptanceRecordingInstruction(candidate).instruction
                        : '') +
                    '\n\n'
            )
            continue
        }
        stdout.write('Choose Edit, Keep, or Skip.\n\n')
    }
}

async function promptEditedTarget(
    candidate: Candidate,
    englishName: string,
    ask: Ask,
    stdout: CliOutput
) {
    stdout.write(`\nNew ${englishName} target (Enter to skip):\n`)
    while (true) {
        const answer = await ask('> ')
        if (answer.trim().length === 0) return null
        const problems = reviewEditProblems(candidate, answer)
        if (problems.length === 0) return answer
        stdout.write(
            `\nInvalid target:\n  ${problems.join('\n  ')}\n\nEnter the target again, or press Enter to skip:\n`
        )
    }
}

export async function reviewLocaleSession({
    ask,
    review,
    stdout = process.stdout,
    env = process.env,
    write = writeLocaleAtomically,
}: CliIO & { ask: Ask; review: ReviewSession; write?: ReviewWriter }) {
    const localeName = localeNativeName(review.locale.id)
    if (review.candidates.length === 0) {
        stdout.write(`${localeName} (${review.locale.id}): no translations need review.\n`)
        return { edited: 0, kept: 0, skipped: 0 }
    }

    stdout.write(
        `${localeName} (${review.locale.id}): ${review.candidates.length} review-pending translation(s)\nPath: ${displayPath(review.localePath)}\n\nReview actions record your decision; they do not prove linguistic correctness.\nPress Ctrl+C to cancel.\n\n`
    )
    const counts = { edited: 0, kept: 0, skipped: 0 }
    let bundle = review.locale.bundle as LocaleBundle
    const englishName = localeEnglishName(review.locale.id)
    const styles = createSemanticStyles(detectCliCapabilities({ stdout, env }).color)

    const writeSummary = (label: string) => {
        const saved = counts.edited + counts.kept
        const remaining = review.candidates.length - saved - counts.skipped
        stdout.write(
            `${label}: ${counts.edited} edited, ${counts.kept} kept.\nSaved: ${saved}\nSkipped: ${counts.skipped}\nRemaining: ${remaining}\n`
        )
    }

    try {
        for (const [index, candidate] of review.candidates.entries()) {
            stdout.write(
                `${formatCandidate(candidate, index + 1, review.candidates.length, styles)}\n\n`
            )
            let action = await promptAction(candidate, ask, stdout)
            let editedTarget: string | undefined
            if (action === REVIEW_ACTION.EDIT) {
                const answer = await promptEditedTarget(candidate, englishName, ask, stdout)
                if (answer === null) action = REVIEW_ACTION.SKIP
                else editedTarget = answer
            }

            const plan = planReviewAction(bundle, candidate, action, editedTarget)
            if (plan.kind === 'skip') {
                counts.skipped += 1
                stdout.write('\nSkipped\n\n')
                continue
            }
            if (plan.kind === 'invalid') {
                throw new I18nReviewValidationError(
                    plan.problems.map((problem) => formatReviewProblem(problem, candidate.locale))
                )
            }

            write(review.localePath, plan.bundle)
            bundle = plan.bundle
            counts[action === REVIEW_ACTION.EDIT ? 'edited' : 'kept'] += 1
            stdout.write('\nSaved\n\n')
        }
    } catch (error) {
        writeSummary('Review interrupted')
        throw error
    }

    writeSummary('Review complete')
    return counts
}

async function runSession(review: Review, options: ReviewOptions) {
    if (options.ask) {
        return reviewLocaleSession({
            ask: options.ask,
            review,
            stdout: options.stdout,
            env: options.env,
            write: options.write,
        })
    }

    return withPrompt(options.stdin ?? process.stdin, options.stdout ?? process.stdout, (ask) =>
        reviewLocaleSession({
            ask,
            review,
            stdout: options.stdout,
            env: options.env,
            write: options.write,
        })
    )
}

export async function runI18nReview(
    args: string[],
    {
        ask,
        stdin = process.stdin,
        stdout = process.stdout,
        stderr = process.stderr,
        write = writeLocaleAtomically,
        cwd,
        localeDir,
        i18nDir: requestedI18nDir,
        ...historyOptions
    }: ReviewOptions = {}
) {
    if (args.length !== 1) {
        stderr.write('Usage: lexmit review <locale>\n')
        return 2
    }

    const localeId = args[0]!
    try {
        validateLocaleId(localeId)
    } catch (error) {
        stderr.write(`lexmit review: ${errorMessage(error)}\n`)
        return 2
    }
    if (localeId === SOURCE_LOCALE) {
        stderr.write(
            `lexmit review: locale '${SOURCE_LOCALE}' is the English source, not a review target.\n`
        )
        return 2
    }

    // The argument errors above must work without a config file.
    const i18nDir =
        requestedI18nDir ??
        resolve(cwd ?? lexmitConfig().root, localeDir ?? lexmitConfig().localeDir)
    if (!existsSync(resolve(i18nDir, `${localeId}.json`))) {
        stderr.write(`lexmit review: locale '${localeId}' does not exist.\n`)
        return 2
    }

    try {
        const review = prepareI18nReview({
            ...historyOptions,
            cwd,
            i18nDir,
            localeDir,
            localeId,
        })
        await runSession(review, { ask, stdin, stdout, write })
        return 0
    } catch (error) {
        stderr.write(`lexmit review: ${errorMessage(error)}\n`)
        if (error instanceof I18nHistoryUnavailableError) {
            stderr.write('Full i18n history through the audited baseline is required.\n')
        }
        return 1
    }
}
