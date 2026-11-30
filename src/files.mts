import crypto from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'

export type LocaleBundle = { [key: string]: string | LocaleBundle }

// Assigning JSON key '__proto__' on a plain object calls its inherited setter. It ignores strings
// and sets the prototype to an object or null. It adds no own property for JSON.stringify to write.
export function setOwn<T>(target: Record<string, T>, key: string, value: T) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    })
}

const DEFAULT_INDENT = '    '

// Output paths are relative to cwd and use forward slashes on every platform, as Git does.
export function displayPath(path: string) {
    return relative(process.cwd(), path).replaceAll('\\', '/')
}

export function serializeLocale(locale: LocaleBundle, indent = DEFAULT_INDENT): string {
    return `${JSON.stringify(locale, null, indent)}\n`
}

export function detectIndent(text: string) {
    return /^\{\r?\n([ \t]+)"/u.exec(text)?.[1] ?? DEFAULT_INDENT
}

// A rewritten file keeps its own indentation, so a project's formatter and lexmit never undo
// each other's output. A language file that does not exist yet takes the English file's.
export function localeIndent(filePath: string) {
    const template = fs.existsSync(filePath) ? filePath : resolve(dirname(filePath), 'en.json')
    if (!fs.existsSync(template)) return DEFAULT_INDENT
    return detectIndent(fs.readFileSync(template, 'utf8'))
}

// fs and crypto are called through their module objects so files.test.mts can replace
// single methods. Named imports bind at load time and would keep the real functions.
// beforeReplace runs after the temporary file is written and right before the rename. If it
// throws, the temporary file is removed and the target is left as it is.
export function writeSerializedFileAtomically(
    filePath: string,
    serialized: string,
    beforeReplace?: () => void
): boolean {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === serialized) return false

    const temporaryPath = resolve(
        dirname(filePath),
        `.${basename(filePath)}.${crypto.randomUUID()}.tmp`
    )
    fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', flag: 'wx' })

    if (beforeReplace) {
        try {
            beforeReplace()
        } catch (error) {
            try {
                fs.unlinkSync(temporaryPath)
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    `Refused to replace '${filePath}' and failed to remove temporary file '${temporaryPath}'`,
                    { cause: error }
                )
            }
            throw error
        }
    }
    try {
        fs.renameSync(temporaryPath, filePath)
    } catch (error) {
        try {
            fs.unlinkSync(temporaryPath)
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                `Failed to replace '${filePath}' and remove temporary file '${temporaryPath}'`,
                { cause: cleanupError }
            )
        }
        throw new Error(`Failed to replace locale file '${filePath}'`, { cause: error })
    }
    return true
}

export function writeLocaleAtomically(filePath: string, locale: LocaleBundle): boolean {
    return writeSerializedFileAtomically(filePath, serializeLocale(locale, localeIndent(filePath)))
}
