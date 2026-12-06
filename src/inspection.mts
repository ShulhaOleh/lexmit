import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { lexmitConfig } from './config.mts'
import {
    inspectSourceBundle,
    inspectTranslationBundle,
    singularPluralPairs,
    type LocaleIssue,
    type LocaleInspection,
} from './current.mts'
import { errorMessage } from './io.mts'
import { LinkedFileError, readUnlinkedFile } from './files.mts'
import { findKeyConflict, type KeyConflict } from './json-keys.mts'

export { localeEnglishName, localeNativeName } from './runtime.mts'

export const SOURCE_LOCALE = 'en'
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class KeyConflictError extends Error {
    readonly conflict: KeyConflict

    constructor(conflict: KeyConflict, message: string) {
        super(message)
        this.conflict = conflict
    }
}

function parseBundle(path: string, localeId: string): unknown {
    let text
    let value
    try {
        text = UTF8_DECODER.decode(readUnlinkedFile(path))
        value = JSON.parse(text)
    } catch (error) {
        if (error instanceof LinkedFileError) throw error
        throw new Error(`Failed to parse locale '${localeId}' at ${path}`, { cause: error })
    }
    const conflict = findKeyConflict(text)
    if (conflict) {
        throw new KeyConflictError(conflict, `Locale '${localeId}' at ${path}: ${conflict.message}`)
    }
    return value
}

export function validateLocaleId(id: string) {
    let canonical
    try {
        canonical = Intl.getCanonicalLocales(id)[0]
    } catch (error) {
        throw new Error(`Locale filename '${id}.json' is not a valid locale code`, {
            cause: error,
        })
    }
    if (canonical !== id) {
        throw new Error(
            `Locale filename '${id}.json' must use canonical casing '${canonical}.json'`
        )
    }
}

export function inspectLocales(i18nDir = lexmitConfig().i18nDir, localeId?: string) {
    const localeIds = readdirSync(i18nDir)
        .filter((file) => file.endsWith('.json'))
        .filter(
            (file) => localeId === undefined || file === 'en.json' || file === localeId + '.json'
        )
        .map((file) => file.replace(/\.json$/, ''))
        .sort((a, b) => {
            if (a === SOURCE_LOCALE) return -1
            if (b === SOURCE_LOCALE) return 1
            return a < b ? -1 : a > b ? 1 : 0
        })

    if (!localeIds.includes(SOURCE_LOCALE)) {
        throw new Error(`Source locale '${SOURCE_LOCALE}.json' is missing from ${i18nDir}`)
    }
    for (const id of localeIds) validateLocaleId(id)

    const source = parseBundle(resolve(i18nDir, `${SOURCE_LOCALE}.json`), SOURCE_LOCALE)
    const sourceInspection = inspectSourceBundle(source, SOURCE_LOCALE)
    const errors = [...sourceInspection.errors]
    const sourceFlat = sourceInspection.strings
    const sourceKeys = sourceInspection.keys
    const pairedKeys = singularPluralPairs(sourceKeys)
    const sourceErrors = [...errors]

    const locales: LocaleInspection[] = []
    for (const id of localeIds) {
        if (id === SOURCE_LOCALE) continue

        const issues: LocaleIssue[] = []
        let bundle
        try {
            bundle = parseBundle(resolve(i18nDir, `${id}.json`), id)
        } catch (error) {
            errors.push(errorMessage(error))
            issues.push(
                error instanceof KeyConflictError
                    ? {
                          type: error.conflict.type,
                          key: error.conflict.key,
                          detail: error.conflict.message,
                      }
                    : {
                          type: 'invalid-json',
                          detail:
                              error instanceof Error && error.cause instanceof Error
                                  ? error.cause.message
                                  : errorMessage(error),
                      }
            )
            locales.push({
                id,
                errors: [errorMessage(error)],
                issues,
                warnings: [],
                reviewNotices: [],
                strings: Object.create(null),
                targetValues: Object.create(null),
                acceptedKeys: [],
                pendingKeys: [],
                pendingPlaceholderIncompatibleKeys: [],
                translatedKeys: [],
                missingKeys: sourceKeys,
                extraKeys: [],
                translatedCount: 0,
                acceptedCount: 0,
                pendingCount: 0,
                pendingPlaceholderIncompatibleCount: 0,
                missingCount: sourceKeys.length,
                totalCount: sourceKeys.length,
            })
            continue
        }

        const locale = { ...inspectTranslationBundle(id, bundle, sourceFlat, sourceKeys), bundle }
        errors.push(...locale.errors)
        locales.push(locale)
    }

    return {
        errors,
        locales,
        sourceErrors,
        sourceIssues: sourceInspection.issues,
        sourceWarnings: sourceInspection.warnings,
        sourceBundle: source,
        sourceLocale: SOURCE_LOCALE,
        pairedKeys,
        sourceKeys,
        sourceStrings: sourceFlat,
        totalCount: sourceKeys.length,
    }
}

export type Inspection = ReturnType<typeof inspectLocales>
