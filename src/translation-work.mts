import { setOwn, type LocaleBundle } from './files.mts'
import type { LocaleInspection } from './current.mts'
import type { Inspection } from './inspection.mts'
import { buildOrderedLocale, inspectTranslationBundle, isMechanicalSyncDebt } from './current.mts'
import { inspectUnicode, type UnicodeFinding } from './diagnostics.mts'
import { errorMessage } from './io.mts'
import { parseTargetValue, placeholderTokenDifferences, TARGET_VALUE_KIND } from './runtime.mts'

// Translation rules shared by the CLI prompts and other callers: which keys are asked
// together, which drafts are invalid, and the bundle a save produces.

export type TranslationUnit =
    | { kind: 'single'; key: string; position: number; counterpart?: string }
    | { kind: 'pair'; single: string; plural: string; positions: Record<string, number> }

export type DraftProblem =
    | { code: 'invalid-marker'; detail: string }
    | { code: 'reserved-prefix' }
    | { code: 'missing-placeholder'; names: string[]; tokens: string[] }
    | { code: 'unexpected-placeholder'; names: string[]; tokens: string[] }
    | { code: 'unsafe-unicode'; finding: UnicodeFinding }

type PairDecision = 'save' | 'skip' | 'incomplete'

export type TranslationPlan =
    | { kind: 'skip' }
    | { kind: 'invalid'; problems: { key: string; problem: DraftProblem }[] }
    | { kind: 'pair-incomplete'; missing: string }
    | { kind: 'rejected'; errors: string[] }
    | { kind: 'write'; bundle: LocaleBundle; next: LocaleInspection }

// Missing keys in source order. A singular/plural pair with both members missing is one unit.
// When only one member is missing, it is asked alone and the other is shown as its counterpart.
export function translationUnits(
    missingKeys: string[],
    pairedKeys: [string, string][]
): TranslationUnit[] {
    const pairByKey = new Map<string, { plural: string; single: string }>()
    for (const [plural, single] of pairedKeys) {
        pairByKey.set(plural, { plural, single })
        pairByKey.set(single, { plural, single })
    }

    const positions = new Map(missingKeys.map((key, index) => [key, index + 1]))
    const missingKeySet = new Set(missingKeys)
    const handledPairs = new Set<string>()
    const units: TranslationUnit[] = []
    for (const key of missingKeys) {
        const pair = pairByKey.get(key)
        if (!pair) {
            units.push({ kind: 'single', key, position: positions.get(key)! })
            continue
        }
        if (handledPairs.has(pair.plural)) continue

        handledPairs.add(pair.plural)
        const bothMissing = missingKeySet.has(pair.plural) && missingKeySet.has(pair.single)
        if (!bothMissing) {
            const counterpart = key === pair.plural ? pair.single : pair.plural
            units.push({ kind: 'single', key, position: positions.get(key)!, counterpart })
            continue
        }
        units.push({
            kind: 'pair',
            ...pair,
            positions: {
                [pair.single]: positions.get(pair.single)!,
                [pair.plural]: positions.get(pair.plural)!,
            },
        })
    }
    return units
}

export function placeholderNames(tokens: string[]) {
    return tokens.map((token) => token.replace(/[{}]/gu, '')).sort()
}

// An invalid marker or a reserved prefix skips the placeholder and Unicode checks.
export function draftProblems(sourceText: string, draft: string): DraftProblem[] {
    let targetValue
    try {
        targetValue = parseTargetValue(draft)
    } catch (error) {
        return [{ code: 'invalid-marker', detail: errorMessage(error) }]
    }
    if (targetValue.kind !== TARGET_VALUE_KIND.ACCEPTED) return [{ code: 'reserved-prefix' }]

    const { missing, unexpected } = placeholderTokenDifferences(sourceText, draft)
    const problems: DraftProblem[] = []
    for (const [code, tokens] of [
        ['missing-placeholder', missing],
        ['unexpected-placeholder', unexpected],
    ] as const) {
        if (tokens.length > 0) problems.push({ code, names: placeholderNames(tokens), tokens })
    }
    for (const finding of inspectUnicode(draft)) {
        if (finding.severity === 'error') problems.push({ code: 'unsafe-unicode', finding })
    }
    return problems
}

// A pair is saved with both forms or skipped with neither.
export function pairDecision(single: string | null, plural: string | null): PairDecision {
    if (single === null && plural === null) return 'skip'
    if (single !== null && plural !== null) return 'save'
    return 'incomplete'
}

function unitKeys(unit: TranslationUnit) {
    return unit.kind === 'pair' ? [unit.single, unit.plural] : [unit.key]
}

// A blank draft counts as not given.
export function planTranslation(
    inspection: Inspection,
    current: LocaleInspection,
    unit: TranslationUnit,
    drafts: Record<string, string>
): TranslationPlan {
    const keys = unitKeys(unit)
    for (const key of Object.keys(drafts)) {
        if (!keys.includes(key)) throw new Error(`Draft key '${key}' is not part of this unit`)
    }
    // Locale keys come from JSON, so a key like 'constructor' must not resolve to the
    // property every object inherits.
    const given = (key: string) => {
        const draft = Object.hasOwn(drafts, key) ? drafts[key] : undefined
        return draft === undefined || draft.trim().length === 0 ? null : draft
    }

    // The CLI rejects an invalid answer before it asks the next one, so invalid drafts are
    // reported before an incomplete pair.
    const problems = keys.flatMap((key) => {
        const draft = given(key)
        if (draft === null) return []
        return draftProblems(inspection.sourceStrings[key]!, draft).map((problem) => ({
            key,
            problem,
        }))
    })
    if (problems.length > 0) return { kind: 'invalid', problems }

    if (unit.kind === 'pair') {
        const decision = pairDecision(given(unit.single), given(unit.plural))
        if (decision === 'skip') return { kind: 'skip' }
        if (decision === 'incomplete') {
            return {
                kind: 'pair-incomplete',
                missing: given(unit.single) === null ? unit.single : unit.plural,
            }
        }
    } else if (given(unit.key) === null) {
        return { kind: 'skip' }
    }

    const translated = { ...current.strings }
    for (const key of keys) setOwn(translated, key, given(key)!)
    const bundle = buildOrderedLocale(inspection.sourceBundle as LocaleBundle, translated)
    const next = inspectTranslationBundle(
        current.id,
        bundle,
        inspection.sourceStrings,
        inspection.sourceKeys
    )
    // Other keys may still hold scaffolds that lexmit sync would refresh or remove.
    // The save can proceed with those scaffolds in place. If we refuse it, report only the
    // issues that blocked it.
    if (next.issues.some((issue) => !isMechanicalSyncDebt(next, issue))) {
        const debt = new Set(
            next.issues
                .filter((issue) => isMechanicalSyncDebt(next, issue))
                .map((issue) => issue.message)
        )
        return { kind: 'rejected', errors: next.errors.filter((error) => !debt.has(error)) }
    }
    return { kind: 'write', bundle, next }
}
