import { CONFIG_FILE, parseConfig } from './config.mts'

export type PackageManager = 'npm' | 'bun' | 'pnpm' | 'yarn'

export type InitConfig = {
    localeDir: string
    readme?: string
    statusAssetDir?: string
    contributorsFile: string
    translationGuide?: string
}

const START_MARKER = '<!-- TRANSLATION_STATUS_START -->'
const END_MARKER = '<!-- TRANSLATION_STATUS_END -->'
const PACKAGE = '@lexmit/lexmit'
// Versions up to 0.4.0 were published under this name.
const PREVIOUS_PACKAGE = '@shulha/lexmit'
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u

export function renderConfigFile(config: InitConfig): string {
    const { localeDir, readme, statusAssetDir, contributorsFile, translationGuide } = config
    const text = `${JSON.stringify({ localeDir, readme, statusAssetDir, contributorsFile, translationGuide }, null, 4)}\n`
    parseConfig(text)
    return text
}

export function addStatusMarkers(
    text: string | null
):
    | { status: 'created' | 'present' | 'added'; text: string }
    | { status: 'invalid'; reason: string } {
    const eol = text?.includes('\r\n') ? '\r\n' : '\n'
    const section = ['## Translations', '', START_MARKER, END_MARKER, ''].join(eol)
    if (text === null) return { status: 'created', text: section }

    const start = text.indexOf(START_MARKER)
    const end = text.indexOf(END_MARKER)
    if (start === -1 && end === -1) {
        // Preserve the existing lines, including Markdown hard breaks, up to the trailing blanks.
        const lines = text.split('\n')
        while (lines.at(-1)?.trim() === '') lines.pop()
        const content = lines.join('\n').replace(/\r$/u, '')
        return { status: 'added', text: content ? `${content}${eol}${eol}${section}` : section }
    }

    if (start !== text.lastIndexOf(START_MARKER)) {
        return { status: 'invalid', reason: 'Duplicate TRANSLATION_STATUS_START markers' }
    }
    if (end !== text.lastIndexOf(END_MARKER)) {
        return { status: 'invalid', reason: 'Duplicate TRANSLATION_STATUS_END markers' }
    }
    if (start === -1)
        return { status: 'invalid', reason: 'Missing TRANSLATION_STATUS_START marker' }
    if (end === -1) return { status: 'invalid', reason: 'Missing TRANSLATION_STATUS_END marker' }
    if (end < start) return { status: 'invalid', reason: 'END marker appears before START marker' }
    return { status: 'present', text }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>
    }
    return undefined
}

export function pinnedVersion(
    manifest: unknown
):
    | { kind: 'exact'; version: string; field: 'dependencies' | 'devDependencies' }
    | { kind: 'range'; spec: string; field: 'dependencies' | 'devDependencies' }
    | { kind: 'missing' } {
    const pkg = asRecord(manifest)
    for (const field of ['dependencies', 'devDependencies'] as const) {
        const spec = asRecord(pkg?.[field])?.[PACKAGE]
        if (spec === undefined || spec === null) continue
        if (typeof spec !== 'string') return { kind: 'missing' }
        return EXACT_VERSION.test(spec)
            ? { kind: 'exact', version: spec, field }
            : { kind: 'range', spec, field }
    }
    return { kind: 'missing' }
}

const LOCKFILES: Record<PackageManager, readonly string[]> = {
    npm: ['package-lock.json', 'npm-shrinkwrap.json'],
    bun: ['bun.lock', 'bun.lockb'],
    pnpm: ['pnpm-lock.yaml'],
    yarn: ['yarn.lock'],
}

// True when the manifest still lists lexmit under the name it had before 0.5.0.
export function listsPreviousPackage(manifest: unknown): boolean {
    const pkg = asRecord(manifest)
    return (['dependencies', 'devDependencies'] as const).some(
        (field) => asRecord(pkg?.[field])?.[PREVIOUS_PACKAGE] !== undefined
    )
}

export function detectPackageManager(
    manifest: unknown,
    files: ReadonlySet<string>
): PackageManager | undefined {
    const managers = Object.keys(LOCKFILES) as PackageManager[]
    const declared = asRecord(manifest)?.packageManager
    if (typeof declared === 'string') {
        const manager = managers.find((name) => declared.startsWith(`${name}@`))
        if (manager) return manager
    }

    const matches = managers.filter((manager) => LOCKFILES[manager].some((file) => files.has(file)))
    if (matches.length > 1) return undefined
    return matches[0] ?? 'npm'
}

const INSTALL_COMMANDS: Record<PackageManager, string> = {
    npm: 'npm install --save-dev --save-exact',
    bun: 'bun add --dev --exact',
    pnpm: 'pnpm add --save-dev --save-exact',
    yarn: 'yarn add --dev --exact',
}

export function installCommand(manager: PackageManager, version: string): string {
    return `${INSTALL_COMMANDS[manager]} ${PACKAGE}@${version}`
}

function yamlQuote(value: string): string {
    return `'${value.replaceAll("'", "''")}'`
}

export function renderCallerWorkflow(options: {
    version: string
    branch: string
    localeDir: string
    packageJson: string
}): string {
    const { version, branch, localeDir, packageJson } = options
    if (!EXACT_VERSION.test(version))
        throw new Error('Workflow version must be an exact x.y.z version')
    if (branch === '') throw new Error('Workflow branch must be non-empty')

    const quotedBranch = yamlQuote(branch)
    const packageInputs =
        packageJson === 'package.json'
            ? []
            : [`            package-json: ${yamlQuote(packageJson)}`]
    const statusInputs =
        branch === 'main'
            ? packageInputs
            : [`            branch: ${quotedBranch}`, ...packageInputs]

    return [
        'name: Translations',
        '',
        'on:',
        '    # A required check stays pending when a path filter skips its workflow.',
        '    pull_request:',
        '    push:',
        `        branches: [${quotedBranch}]`,
        `        paths: [${yamlQuote(`${localeDir}/*.json`)}, ${yamlQuote(CONFIG_FILE)}]`,
        '    schedule:',
        "        - cron: '17 4 * * 1'",
        '    workflow_dispatch:',
        '',
        'jobs:',
        '    verify:',
        "        if: github.event_name == 'pull_request'",
        `        uses: lexmit/lexmit/.github/workflows/verify.yml@v${version}`,
        '        permissions:',
        '            contents: read',
        ...(packageInputs.length ? ['        with:', ...packageInputs] : []),
        '    status:',
        "        if: github.event_name != 'pull_request'",
        `        uses: lexmit/lexmit/.github/workflows/translation-status.yml@v${version}`,
        '        permissions:',
        '            contents: write',
        ...(statusInputs.length ? ['        with:', ...statusInputs] : []),
        '',
    ].join('\n')
}

export function lineEndingRules(
    config: Pick<InitConfig, 'localeDir' | 'readme' | 'statusAssetDir'>
): string[] {
    const patterns = [`${config.localeDir}/*.json`]
    if (config.readme !== undefined) patterns.push(config.readme)
    if (config.statusAssetDir !== undefined) patterns.push(`${config.statusAssetDir}/**/*.svg`)

    return patterns.map((pattern) => {
        // Unquoted .gitattributes patterns end at whitespace.
        if (/[ \t\r\n\f\v]/u.test(pattern)) {
            throw new Error(
                `.gitattributes patterns cannot contain whitespace: ${JSON.stringify(pattern)}`
            )
        }
        return `${pattern} text eol=lf`
    })
}
