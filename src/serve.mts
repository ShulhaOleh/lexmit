import type { LocaleBundle } from './files.mts'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { clearConfigCache, CONFIG_FILE, loadConfig } from './config.mts'
import { inspectUnicode } from './diagnostics.mts'
import { localeIndent, serializeLocale, writeSerializedFileAtomically } from './files.mts'
import { createGitAdapter, GitCommandError } from './git.mts'
import { clearDerivedBaselines, I18nHistoryUnavailableError } from './history.mts'
import { errorMessage } from './io.mts'
import { runningVersion } from './init.mts'
import { SOURCE_LOCALE, validateLocaleId } from './inspection.mts'
import {
    acceptedEntries,
    I18nReviewValidationError,
    keepAvailability,
    planAcceptedEdit,
    planReviewAction,
    prepareI18nReview,
    REVIEW_ACTION,
} from './review.mts'
import { placeholderContract, placeholderTokens, TARGET_VALUE_KIND } from './runtime.mts'
import { translationPreflight } from './translate.mts'
import { planTranslation, translationUnits, type TranslationPlan } from './translation-work.mts'

// lexmit serve --stdio: one JSON request per line on stdin, one JSON response per line on
// stdout. Nothing else is written to stdout. The process serves the repository it was started
// in and reads everything again on each request, so edits, commits and rebases made while it
// runs are seen on the next request.

const PROTOCOL_VERSION = 1

type Params = Record<string, unknown>
type Request = { id: string | null; method: string; params: Params }

class RequestError extends Error {
    code: string
    details: object | undefined
    constructor(code: string, message: string, details?: object) {
        super(message)
        this.code = code
        this.details = details
    }
}

function errorCode(error: unknown): { code: string; message: string; details?: object } {
    if (error instanceof RequestError) {
        return { code: error.code, message: error.message, ...detailsOf(error.details) }
    }
    if (error instanceof I18nHistoryUnavailableError) {
        return { code: error.reason, message: error.message }
    }
    if (error instanceof I18nReviewValidationError) {
        const details = { errors: error.errors, issues: error.issues }
        return { code: 'locale-invalid', message: error.message, details }
    }
    if (error instanceof GitCommandError) {
        const details = { args: error.args, status: error.status ?? null }
        return { code: 'git-failed', message: error.message, details }
    }
    return { code: 'error', message: errorMessage(error) }
}

function detailsOf(details: object | undefined) {
    return details === undefined ? {} : { details }
}

function stringParam(params: Params, name: string) {
    const value = params[name]
    if (typeof value !== 'string') {
        throw new RequestError('invalid-request', `Parameter '${name}' must be a string`)
    }
    return value
}

function optionalString(params: Params, name: string) {
    return params[name] === undefined ? undefined : stringParam(params, name)
}

function draftsParam(params: Params) {
    const value = params.drafts
    const invalid = new RequestError(
        'invalid-request',
        "Parameter 'drafts' must be a non-empty array of objects with string 'key' and 'text'"
    )
    if (!Array.isArray(value) || value.length === 0) throw invalid
    const drafts: Record<string, string> = Object.create(null)
    for (const draft of value) {
        if (typeof draft?.key !== 'string' || typeof draft?.text !== 'string') throw invalid
        drafts[draft.key] = draft.text
    }
    return drafts
}

function repository(cwd: string) {
    const config = loadConfig(cwd)
    return { root: config.root, localeDir: config.localeDir, i18nDir: config.i18nDir }
}

function validLocale(localeId: string) {
    try {
        validateLocaleId(localeId)
    } catch (error) {
        throw new RequestError('invalid-locale-id', errorMessage(error))
    }
    return localeId
}

// HEAD, the config, English and the locale file, in that order. The locale id is checked
// first, because it becomes part of a path.
function snapshotParts(cwd: string, localeId: string) {
    validLocale(localeId)
    const { root, i18nDir } = repository(cwd)
    const head = createGitAdapter({ cwd: root }).resolveRevision('HEAD') ?? ''
    const locales = [
        resolve(i18nDir, `${SOURCE_LOCALE}.json`),
        resolve(i18nDir, `${localeId}.json`),
    ]
    const config = readOrEmpty(join(root, CONFIG_FILE), statSync)
    return [Buffer.from(head), config, ...locales.map((path) => readOrEmpty(path))]
}

// Each part is hashed first, so moving bytes from one file to the next changes the result.
function digest(parts: Buffer[]) {
    const outer = createHash('sha256')
    for (const part of parts) outer.update(createHash('sha256').update(part).digest())
    return outer.digest('hex')
}

function snapshotOf(cwd: string, localeId: string) {
    return digest(snapshotParts(cwd, localeId))
}

// A missing path, a deleted file or something that isn't a file hashes as empty, and preflight
// reports what is wrong with it. Other read failures, such as permissions, are thrown.
function readOrEmpty(path: string, stat = lstatSync) {
    try {
        return stat(path).isFile() ? readFileSync(path) : Buffer.alloc(0)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0)
        throw error
    }
}

const STALE = 'The repository changed since the entries were listed. List them again.'

// Listing succeeded with this snapshot, so a config that no longer loads is a change too.
function checkedParts(cwd: string, localeId: string, snapshot: string) {
    let parts
    try {
        parts = snapshotParts(cwd, localeId)
    } catch (error) {
        if (error instanceof RequestError || error instanceof GitCommandError) throw error
        throw new RequestError('snapshot-stale', STALE)
    }
    if (digest(parts) !== snapshot) throw new RequestError('snapshot-stale', STALE)
    return parts
}

// Writes the bundle and returns the snapshot of exactly what was checked and written, so a
// change made by someone else after the check is not folded into the caller's next snapshot.
// HEAD, the config, English and the locale file are compared once more right before the
// rename. Without file locking that can't close the gap completely, only shrink it to the time
// between those reads and the rename.
function writeChecked(
    cwd: string,
    localeId: string,
    parts: Buffer[],
    path: string,
    bundle: LocaleBundle
) {
    const serialized = serializeLocale(bundle, localeIndent(path))
    writeSerializedFileAtomically(path, serialized, () => {
        if (digest(snapshotParts(cwd, localeId)) !== digest(parts)) {
            throw new RequestError('snapshot-stale', STALE)
        }
    })
    return digest([...parts.slice(0, 3), Buffer.from(serialized)])
}

// Planning reloads the config and files, so a change after the first check can make it fail
// in many ways. After a planning error the snapshot is checked again: if it changed, the
// answer is snapshot-stale, otherwise the planning error is returned.
function plannedOrStale<T>(cwd: string, localeId: string, snapshot: string, plan: () => T): T {
    try {
        return plan()
    } catch (error) {
        checkedParts(cwd, localeId, snapshot)
        throw error
    }
}

function translation(cwd: string, localeId: string) {
    const { i18nDir } = repository(cwd)
    const preflight = translationPreflight(localeId, i18nDir, false)
    if (!preflight.ok) {
        const details = preflight.issues ? { issues: preflight.issues } : undefined
        throw new RequestError(preflight.code, preflight.message, details)
    }
    return preflight
}

function translationUnitFor(cwd: string, localeId: string, drafts: Record<string, string>) {
    const prepared = translation(cwd, localeId)
    const units = translationUnits(prepared.locale.missingKeys, prepared.inspection.pairedKeys)
    const keys = Object.keys(drafts)
    // A key can belong to two pairs, so the unit must hold every draft key.
    const unit = units.find((candidate) => {
        const unitKeys =
            candidate.kind === 'pair' ? [candidate.single, candidate.plural] : [candidate.key]
        return keys.every((key) => unitKeys.includes(key))
    })
    if (!unit) {
        throw new RequestError(
            'entry-not-found',
            `The keys ${keys.map((key) => `'${key}'`).join(', ')} don't belong to one untranslated entry in ${localeId}`
        )
    }
    return { ...prepared, unit }
}

function planTranslationRequest(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const drafts = draftsParam(params)
    const prepared = translationUnitFor(cwd, localeId, drafts)
    try {
        const plan = planTranslation(prepared.inspection, prepared.locale, prepared.unit, drafts)
        return { localeId, prepared, plan }
    } catch (error) {
        throw new RequestError('invalid-request', errorMessage(error))
    }
}

function planResult(plan: TranslationPlan) {
    if (plan.kind === 'write') return { kind: 'write' as const }
    return plan
}

function listTranslation(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    // Taken before reading, so a change made while listing makes the next save stale.
    const snapshot = snapshotOf(cwd, localeId)
    const { inspection, locale } = translation(cwd, localeId)
    const entries = translationUnits(locale.missingKeys, inspection.pairedKeys).map((unit) => {
        const keys = unit.kind === 'pair' ? [unit.single, unit.plural] : [unit.key]
        const positions = unit.kind === 'pair' ? unit.positions : { [unit.key]: unit.position }
        const source = Object.fromEntries(keys.map((key) => [key, inspection.sourceStrings[key]!]))
        const placeholders = Object.fromEntries(
            keys.map((key) => [key, placeholderContract(inspection.sourceStrings[key]!)])
        )
        const tokens = Object.fromEntries(
            keys.map((key) => [key, placeholderTokens(inspection.sourceStrings[key]!)])
        )
        const entry: Record<string, unknown> = { kind: unit.kind, keys, positions, source }
        entry.placeholders = placeholders
        entry.placeholderTokens = tokens
        if (unit.kind === 'single' && unit.counterpart) {
            const value = locale.targetValues[unit.counterpart]
            if (
                value?.kind === TARGET_VALUE_KIND.ACCEPTED ||
                value?.kind === TARGET_VALUE_KIND.PENDING
            ) {
                entry.counterpart = { key: unit.counterpart, text: value.targetText }
            }
        }
        return entry
    })
    return { snapshot, locale: localeId, entries }
}

function saveTranslation(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const snapshot = stringParam(params, 'snapshot')
    checkedParts(cwd, localeId, snapshot)
    const { prepared, plan } = plannedOrStale(cwd, localeId, snapshot, () =>
        planTranslationRequest(cwd, params)
    )
    if (plan.kind !== 'write') return { ...planResult(plan), snapshot }
    const parts = checkedParts(cwd, localeId, snapshot)
    const next = writeChecked(cwd, localeId, parts, prepared.localePath, plan.bundle)
    return { kind: 'saved', keys: Object.keys(draftsParam(params)), snapshot: next }
}

function review(cwd: string, localeId: string) {
    validLocale(localeId)
    if (localeId === SOURCE_LOCALE) {
        throw new RequestError(
            'source-locale',
            `Locale '${SOURCE_LOCALE}' is the English source, not a review target.`
        )
    }
    const { root, localeDir, i18nDir } = repository(cwd)
    if (!existsSync(resolve(i18nDir, `${localeId}.json`))) {
        throw new RequestError('locale-not-found', `Locale '${localeId}' does not exist.`)
    }
    return prepareI18nReview({ cwd: root, localeDir, i18nDir, localeId })
}

function reviewCandidate(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const key = stringParam(params, 'key')
    const action = stringParam(params, 'action')
    if (!Object.values(REVIEW_ACTION).includes(action as never)) {
        throw new RequestError('invalid-request', "Parameter 'action' must be keep, edit or skip")
    }
    const editText = action === REVIEW_ACTION.EDIT ? stringParam(params, 'text') : undefined
    const prepared = review(cwd, localeId)
    const candidate = prepared.candidates.find((entry) => entry.key === key)
    if (!candidate) {
        throw new RequestError(
            'entry-not-found',
            `Key '${key}' has nothing to review in ${localeId}`
        )
    }
    const plan = planReviewAction(
        prepared.locale.bundle as LocaleBundle,
        candidate,
        action as (typeof REVIEW_ACTION)[keyof typeof REVIEW_ACTION],
        editText ?? optionalString(params, 'text')
    )
    return { localeId, prepared, plan }
}

// Index the same English pairs as translate.list so apps can show both forms across Review and
// Accepted without applying the xSingle naming rule. A key can be singular in one pair and
// plural in another, so each entry can carry a list of pairs.
function pairsByKey(pairedKeys: [string, string][]) {
    const pairs = new Map<string, { single: string; plural: string }[]>()
    for (const [plural, single] of pairedKeys) {
        for (const key of [single, plural]) {
            pairs.set(key, [...(pairs.get(key) ?? []), { single, plural }])
        }
    }
    return (key: string) => {
        const found = pairs.get(key)
        return found ? { pairs: found } : {}
    }
}

function listReview(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const snapshot = snapshotOf(cwd, localeId)
    const { candidates, inspection } = review(cwd, localeId)
    const pairsOf = pairsByKey(inspection.pairedKeys)
    const entries = candidates.map((candidate, index) => ({
        key: candidate.key,
        position: index + 1,
        source: candidate.currentSourceText,
        lastAcceptedSource: candidate.lastAcceptedSourceText,
        target: candidate.currentTargetText,
        placeholderTokens: placeholderTokens(candidate.currentSourceText),
        placeholders: {
            missing: candidate.missingPlaceholders,
            unexpected: candidate.unexpectedPlaceholders,
            missingTokens: candidate.missingPlaceholderTokens,
            unexpectedTokens: candidate.unexpectedPlaceholderTokens,
            compatible: candidate.placeholderCompatible,
        },
        unicode: inspectUnicode(candidate.currentTargetText),
        keep: keepAvailability(candidate),
        ...pairsOf(candidate.key),
    }))
    return { snapshot, locale: localeId, entries }
}

function validateReview(cwd: string, params: Params) {
    const { plan } = reviewCandidate(cwd, params)
    return plan.kind === 'write' ? { kind: 'write' } : plan
}

function saveReview(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const snapshot = stringParam(params, 'snapshot')
    checkedParts(cwd, localeId, snapshot)
    const { prepared, plan } = plannedOrStale(cwd, localeId, snapshot, () =>
        reviewCandidate(cwd, params)
    )
    if (plan.kind === 'skip') return { kind: 'skipped', snapshot }
    if (plan.kind === 'invalid') return { ...plan, snapshot }
    // The repository can change while review reads history, so it is checked again.
    const parts = checkedParts(cwd, localeId, snapshot)
    const next = writeChecked(cwd, localeId, parts, prepared.localePath, plan.bundle)
    return { kind: 'saved', keys: [stringParam(params, 'key')], snapshot: next }
}

function acceptedEntry(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const key = stringParam(params, 'key')
    const text = stringParam(params, 'text')
    const prepared = review(cwd, localeId)
    const entry = acceptedEntries(prepared.history, localeId).find((item) => item.key === key)
    if (!entry) {
        throw new RequestError('entry-not-found', `Key '${key}' is not accepted in ${localeId}`)
    }
    const plan = planAcceptedEdit(prepared, entry, text)
    return { localeId, prepared, plan }
}

function listAccepted(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const snapshot = snapshotOf(cwd, localeId)
    const { history, inspection } = review(cwd, localeId)
    const pairsOf = pairsByKey(inspection.pairedKeys)
    const entries = acceptedEntries(history, localeId).map((entry, index) => ({
        key: entry.key,
        position: index + 1,
        source: entry.sourceText,
        target: entry.targetText,
        placeholderTokens: placeholderTokens(entry.sourceText),
        unicode: inspectUnicode(entry.targetText),
        ...pairsOf(entry.key),
    }))
    return { snapshot, locale: localeId, entries }
}

function validateAccepted(cwd: string, params: Params) {
    const { plan } = acceptedEntry(cwd, params)
    return plan.kind === 'write' ? { kind: 'write' } : plan
}

function saveAccepted(cwd: string, params: Params) {
    const localeId = stringParam(params, 'locale')
    const snapshot = stringParam(params, 'snapshot')
    checkedParts(cwd, localeId, snapshot)
    const { prepared, plan } = plannedOrStale(cwd, localeId, snapshot, () =>
        acceptedEntry(cwd, params)
    )
    if (plan.kind === 'skip') return { kind: 'skipped', snapshot }
    if (plan.kind === 'invalid') return { ...plan, snapshot }
    const parts = checkedParts(cwd, localeId, snapshot)
    const next = writeChecked(cwd, localeId, parts, prepared.localePath, plan.bundle)
    return { kind: 'saved', keys: [stringParam(params, 'key')], snapshot: next }
}

const METHODS: Record<string, (cwd: string, params: Params) => unknown> = {
    info: () => ({ version: runningVersion(), methods: Object.keys(METHODS) }),
    'translate.list': listTranslation,
    'translate.validate': (cwd, params) => planResult(planTranslationRequest(cwd, params).plan),
    'translate.save': saveTranslation,
    'review.list': listReview,
    'review.validate': validateReview,
    'review.save': saveReview,
    'accepted.list': listAccepted,
    'accepted.validate': validateAccepted,
    'accepted.save': saveAccepted,
}

function parseRequest(line: string): Request {
    let value
    try {
        value = JSON.parse(line)
    } catch {
        throw new RequestError('invalid-request', 'Request is not valid JSON')
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new RequestError('invalid-request', 'Request must be a JSON object')
    }
    const id = typeof value.id === 'string' ? value.id : null
    if (value.v !== PROTOCOL_VERSION) {
        throw Object.assign(
            new RequestError('unsupported-version', `Protocol version must be ${PROTOCOL_VERSION}`),
            { id }
        )
    }
    if (id === null) throw new RequestError('invalid-request', "Request 'id' must be a string")
    const params = value.params ?? {}
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        throw Object.assign(new RequestError('invalid-request', "'params' must be an object"), {
            id,
        })
    }
    if (typeof value.method !== 'string') {
        throw Object.assign(new RequestError('invalid-request', "'method' must be a string"), {
            id,
        })
    }
    return { id, method: value.method, params }
}

export function handleLine(cwd: string, line: string) {
    let id: string | null = null
    try {
        const request = parseRequest(line)
        id = request.id
        const method = Object.hasOwn(METHODS, request.method) ? METHODS[request.method] : undefined
        if (!method) {
            throw new RequestError('unknown-method', `Unknown method '${request.method}'`)
        }
        // The config and the derived baseline are cached per process. Clearing both lets a
        // config edit, a new commit or a rebase take effect on this request.
        clearConfigCache()
        clearDerivedBaselines()
        return { v: PROTOCOL_VERSION, id, result: method(cwd, request.params) }
    } catch (error) {
        const requestId = (error as { id?: string | null }).id ?? id
        return { v: PROTOCOL_VERSION, id: requestId, error: errorCode(error) }
    }
}

async function runStdioServer({
    cwd = process.cwd(),
    stdin = process.stdin,
    stdout = process.stdout,
}: {
    cwd?: string
    stdin?: NodeJS.ReadableStream
    stdout?: NodeJS.WritableStream
} = {}) {
    const lines = createInterface({ input: stdin, crlfDelay: Infinity })
    for await (const line of lines) {
        if (line.trim().length === 0) continue
        stdout.write(`${JSON.stringify(handleLine(cwd, line))}\n`)
    }
    return 0
}

export async function runServe(args: string[]) {
    if (args.length !== 1 || args[0] !== '--stdio') {
        process.stderr.write('Usage: lexmit serve --stdio\n')
        return 2
    }
    return runStdioServer()
}
