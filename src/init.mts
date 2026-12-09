import type { Ask, CliOutput } from './io.mts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { CONFIG_FILE, parseConfig, parseRepositoryPath } from './config.mts'
import { gitEnv, gitExecutable } from './git.mts'
import { LinkedFileError, linkedComponent } from './files.mts'
import { errorMessage, withPrompt } from './io.mts'
import { inspectLocales } from './inspection.mts'
import { checkAdoptingTree } from './verify.mts'
import manifest from '../package.json' with { type: 'json' }
import { LEGEND_STATES, renderLegendSvg } from './svg.mts'
import {
    addStatusMarkers,
    detectPackageManager,
    installCommand,
    lineEndingRules,
    listsPreviousPackage,
    pinnedVersion,
    renderCallerWorkflow,
    renderConfigFile,
    type InitConfig,
} from './init-files.mts'

const DEFAULT_README = 'README.md'
const NEW_README = 'TRANSLATIONS.md'
const DEFAULT_ASSET_DIR = 'assets/i18n/status'
const DEFAULT_CONTRIBUTORS = 'translation-contributors.generated.json'
const DEFAULT_PACKAGE_JSON = 'package.json'
const WORKFLOW_PATH = '.github/workflows/translations.yml'
const STATUS_WORKFLOW = 'lexmit/lexmit/.github/workflows/translation-status.yml'
const LOCKFILES = [
    'bun.lock',
    'bun.lockb',
    'pnpm-lock.yaml',
    'yarn.lock',
    'package-lock.json',
    'npm-shrinkwrap.json',
]

const USAGE = `Usage: lexmit init [options]

Sets up lexmit in this repository. It checks everything first and writes nothing if a
check fails. It never installs, stages or commits.

  --locale-dir <path>         The folder holding en.json, when there are several
  --readme <path>             Put the status table in this file instead of README.md
  --no-status-table           No README table and no status images
  --translation-guide <path>  Link the table to this guide
  --package-json <path>       The package.json that pins lexmit, in a monorepo
  --github <branch>           Add the GitHub workflow for this branch
  --no-prompt                 Never ask. Fails when a choice is ambiguous
  --dry-run                   Show what would be written, write nothing
  --help                      Show this help
`

export type InitOptions = {
    localeDir?: string
    readme?: string | false
    translationGuide?: string
    packageJson?: string
    github?: string
    prompt: boolean
    dryRun: boolean
}

type Parsed = { options: InitOptions } | { help: true } | { error: string }

const VALUE_FLAGS = {
    '--locale-dir': 'localeDir',
    '--readme': 'readme',
    '--translation-guide': 'translationGuide',
    '--package-json': 'packageJson',
    '--github': 'github',
} as const

export function parseInitArgs(args: string[]): Parsed {
    const options: InitOptions = { prompt: true, dryRun: false }
    const seen = new Set<string>()
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!
        if (arg === '--help' || arg === '-h') return { help: true }
        const [flag, inline] = arg.startsWith('--') ? splitFlag(arg) : [arg, undefined]
        if (seen.has(flag)) return { error: `${flag} is given more than once` }
        seen.add(flag)
        // A switch takes no value, so '--no-prompt=false' can't quietly mean the opposite.
        if (inline !== undefined && !(flag in VALUE_FLAGS)) {
            return { error: `${flag} takes no value` }
        }
        if (flag === '--no-status-table') options.readme = false
        else if (flag === '--no-prompt') options.prompt = false
        else if (flag === '--dry-run') options.dryRun = true
        else if (flag in VALUE_FLAGS) {
            const value = inline ?? args[index + 1]
            if (inline === undefined) index += 1
            if (value === undefined || value === '' || value.startsWith('--')) {
                return { error: `${flag} needs a value` }
            }
            options[VALUE_FLAGS[flag as keyof typeof VALUE_FLAGS]] = value
        } else return { error: `unknown option '${arg}'` }
    }
    if (
        seen.has('--no-status-table') &&
        (seen.has('--readme') || seen.has('--translation-guide'))
    ) {
        return {
            error: '--no-status-table cannot be combined with --readme or --translation-guide',
        }
    }
    return { options }
}

function splitFlag(arg: string): [string, string | undefined] {
    const equals = arg.indexOf('=')
    return equals === -1 ? [arg, undefined] : [arg.slice(0, equals), arg.slice(equals + 1)]
}

type FileAction = {
    path: string
    action: 'create' | 'patch' | 'present'
    note?: string
    text?: string
    // What the file held when planned, so a change made during the confirmation is caught.
    before?: string | null
}

type InitPlan = {
    root: string
    version: string
    facts: [string, string][]
    files: FileAction[]
    todos: string[]
    errors: string[]
    adopting: boolean
}

// A choice init cannot make alone. Without a prompt it is a usage error, not a failed check.
class ChoiceNeeded extends Error {}

type Choose = (question: string, choices: string[]) => Promise<string | undefined>

type PlanContext = {
    cwd: string
    version: string
    choose: Choose
}

function git(cwd: string, args: string[]) {
    return execFileSync(gitExecutable(), args, {
        cwd,
        encoding: 'utf8',
        env: gitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
    })
}

function tryGit(cwd: string, args: string[]) {
    try {
        return git(cwd, args)
    } catch {
        return undefined
    }
}

function splitNul(text: string) {
    return text.split('\0').filter(Boolean)
}

function inside(path: string, folder: string) {
    return path === folder || path.startsWith(`${folder}/`)
}

function readText(root: string, path: string) {
    try {
        return readFileSync(join(root, path), 'utf8')
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
        throw error
    }
}

/** package.json version. bun build --compile embeds the import. */
export function runningVersion() {
    return String(manifest.version)
}

// Every candidate locale folder is a folder holding en.json that Git tracks or would track.
function localeCandidates(files: string[]) {
    return [
        ...new Set(
            files
                .filter((path) => posix.basename(path) === 'en.json' && path.includes('/'))
                .map((path) => posix.dirname(path))
        ),
    ].sort()
}

async function pickLocaleDir(
    options: InitOptions,
    files: string[],
    existing: InitConfig | undefined,
    context: PlanContext
) {
    if (existing) {
        if (options.localeDir !== undefined && options.localeDir !== existing.localeDir) {
            throw new Error(
                `${CONFIG_FILE} already sets localeDir to ${existing.localeDir}. Edit it there instead.`
            )
        }
        return existing.localeDir
    }
    if (options.localeDir !== undefined) return options.localeDir
    const candidates = localeCandidates(files)
    if (candidates.length === 1) return candidates[0]!
    if (candidates.length === 0) {
        throw new Error(
            'No en.json found in a folder. lexmit needs English as en.json inside a locale folder.'
        )
    }
    const picked = await context.choose('Which folder holds the locale files?', candidates)
    if (picked === undefined) {
        throw new ChoiceNeeded(
            `Several folders hold an en.json: ${candidates.join(', ')}. Pass --locale-dir.`
        )
    }
    return picked
}

function rootReadme(files: string[]) {
    return files.find((path) => !path.includes('/') && path.toLowerCase() === 'readme.md')
}

async function pickReadme(
    options: InitOptions,
    files: string[],
    existing: InitConfig | undefined,
    context: PlanContext
) {
    if (existing) {
        if (options.readme !== undefined && (options.readme || undefined) !== existing.readme) {
            throw new Error(
                `${CONFIG_FILE} already ${existing.readme ? `sets readme to ${existing.readme}` : 'turns the status table off'}. Edit it there instead.`
            )
        }
        return existing.readme
    }
    if (options.readme === false) return undefined
    if (options.readme !== undefined) return options.readme
    const found = rootReadme(files)
    if (found) return found
    const create = `Create ${NEW_README} for the status table`
    const none = 'No status table'
    const picked = await context.choose(
        `There is no ${DEFAULT_README}. Where should the status table go?`,
        [create, none]
    )
    return picked === create ? NEW_README : undefined
}

// presentation deletes any top-level SVG in this folder that isn't a locale's, and overwrites
// <locale>.svg, so the folder has to hold nothing but what lexmit itself wrote.
function assetDirProblems(root: string, statusAssetDir: string, localeIds: string[]) {
    const directory = join(root, statusAssetDir)
    if (!existsSync(directory)) return []
    if (!statSync(directory).isDirectory()) return [`${statusAssetDir} exists and is not a folder.`]
    const expected = new Set(localeIds.map((id) => `${id}.svg`))
    const problems = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.svg')) continue
        const text = readFileSync(join(directory, entry.name), 'utf8')
        const ours = expected.has(entry.name) && text.includes('translation status"')
        if (!ours) {
            problems.push(foreignAsset(`${statusAssetDir}/${entry.name}`))
        }
    }
    // The three legend swatches are overwritten too. Anything else in legend/ is left alone.
    for (const state of LEGEND_STATES) {
        const path = `${statusAssetDir}/legend/${state}.svg`
        const text = readText(root, path)
        if (text !== null && text !== renderLegendSvg(state)) problems.push(foreignAsset(path))
    }
    return problems
}

function foreignAsset(path: string) {
    return (
        `${path} would be deleted or overwritten by the bot. Give lexmit a folder of its own: ` +
        `write ${CONFIG_FILE} with another statusAssetDir, then run init again.`
    )
}

// Compared without case, because Windows and macOS treat README.md and readme.md as one file.
function sameOrInside(path: string, folder: string) {
    return inside(path.toLowerCase(), folder.toLowerCase())
}

function pathProblems(config: InitConfig, github: boolean) {
    const problems = []
    // Every file init or the bot writes, each of which must be a different file.
    const written = [
        ['the config', CONFIG_FILE],
        ['readme', config.readme],
        ['contributorsFile', config.contributorsFile],
        ...(github ? [['the workflow', WORKFLOW_PATH]] : []),
    ].filter((entry): entry is [string, string] => entry[1] !== undefined)
    for (const [index, [key, path]] of written.entries()) {
        for (const [otherKey, other] of written.slice(index + 1)) {
            if (sameOrInside(path, other) || sameOrInside(other, path)) {
                problems.push(`${key} and ${otherKey} are the same path: ${path}.`)
            }
        }
    }
    const named = [...written, ['translationGuide', config.translationGuide]] as const
    for (const [key, path] of named) {
        if (path === undefined) continue
        if (sameOrInside(path, config.localeDir)) {
            problems.push(`${key} ${path} is inside localeDir.`)
        }
        if (config.statusAssetDir && sameOrInside(path, config.statusAssetDir)) {
            problems.push(`${key} ${path} is inside statusAssetDir.`)
        }
    }
    if (config.statusAssetDir) {
        if (
            sameOrInside(config.statusAssetDir, config.localeDir) ||
            sameOrInside(config.localeDir, config.statusAssetDir)
        ) {
            problems.push('statusAssetDir and localeDir must not contain each other.')
        }
    }
    return problems
}

function nestedLocaleFiles(files: string[], localeDir: string) {
    return files.filter(
        (path) =>
            path.startsWith(`${localeDir}/`) &&
            path.endsWith('.json') &&
            path.slice(localeDir.length + 1).includes('/')
    )
}

// The adopting commit's tree becomes the baseline. Everything here mirrors what verify --staged
// would reject on that commit, so it is caught before the config exists.
function adoptionProblems(root: string, localeDir: string) {
    let inspection
    try {
        inspection = inspectLocales(join(root, localeDir))
    } catch (error) {
        return { errors: [errorMessage(error)], languages: 0, accepted: 0 }
    }
    const errors = [...inspection.errors]
    for (const locale of inspection.locales) {
        for (const key of locale.pendingKeys) {
            errors.push(
                `${locale.id} '${key}' starts with "? ", which needs an accepted translation before ` +
                    'it. Remove the "? " to accept the text, or replace the value with "! " and the English.'
            )
        }
    }
    if (errors.length === 0) {
        try {
            checkAdoptingTree({ cwd: root, localeDir })
        } catch (error) {
            errors.push(errorMessage(error))
        }
    }
    return {
        errors,
        languages: inspection.locales.length,
        accepted: inspection.locales.reduce((sum, locale) => sum + locale.acceptedCount, 0),
    }
}

async function pickPackageJson(
    options: InitOptions,
    root: string,
    files: string[],
    context: PlanContext
) {
    if (options.packageJson !== undefined) return options.packageJson
    const manifests = files.filter(
        (path) => posix.basename(path) === 'package.json' && !path.includes('node_modules/')
    )
    const pinning = manifests.filter((path) => {
        try {
            return pinnedVersion(JSON.parse(readText(root, path) ?? 'null')).kind !== 'missing'
        } catch {
            return false
        }
    })
    if (pinning.length === 1) return pinning[0]!
    if (pinning.length > 1) {
        const picked = await context.choose('Which package.json pins lexmit?', pinning)
        if (picked === undefined) {
            throw new ChoiceNeeded(
                `Several package.json files list @lexmit/lexmit: ${pinning.join(', ')}. Pass --package-json.`
            )
        }
        return picked
    }
    return manifests.includes(DEFAULT_PACKAGE_JSON) ? DEFAULT_PACKAGE_JSON : undefined
}

function packageTodos(root: string, manifestPath: string | undefined, version: string) {
    if (manifestPath === undefined) {
        return [`Add a package.json and install lexmit with: ${installCommand('npm', version)}`]
    }
    const text = readText(root, manifestPath)
    if (text === null) return [`${manifestPath} does not exist.`]
    let manifest: unknown
    try {
        manifest = JSON.parse(text)
    } catch {
        return [`${manifestPath} is not valid JSON.`]
    }
    const folder = posix.dirname(manifestPath)
    const present = new Set(
        LOCKFILES.filter(
            (name) => existsSync(join(root, folder, name)) || existsSync(join(root, name))
        )
    )
    const manager = detectPackageManager(manifest, present)
    const command = installCommand(manager ?? 'npm', version)
    const where = folder === '.' ? '' : ` in ${folder}`
    const pin = pinnedVersion(manifest)
    if (pin.kind === 'exact' && pin.version === version) return []
    const reason =
        pin.kind === 'missing'
            ? listsPreviousPackage(manifest)
                ? `${manifestPath} lists @shulha/lexmit, which is now @lexmit/lexmit. Remove @shulha/lexmit first`
                : `${manifestPath} does not list @lexmit/lexmit`
            : pin.kind === 'range'
              ? `${manifestPath} has "${pin.spec}", and the workflows need an exact version`
              : `${manifestPath} pins ${pin.version}, and this is lexmit ${version}`
    const which = manager === undefined ? ' (several lockfiles found, so check the command)' : ''
    return [`${reason}. Run${where}: ${command}${which}`]
}

function lineEndingTodo(root: string, config: InitConfig) {
    const paths = [`${config.localeDir}/en.json`, ...(config.readme ? [config.readme] : [])]
    const output = tryGit(root, ['check-attr', 'eol', '--', ...paths]) ?? ''
    const lf = output
        .split('\n')
        .filter(Boolean)
        .every((line) => line.endsWith(': eol: lf'))
    if (lf && output.trim() !== '') return []
    let rules
    try {
        rules = lineEndingRules(config)
    } catch {
        // A path with spaces has no plain .gitattributes pattern, and this is only advice.
        return ['Keep lexmit files LF on Windows checkouts with eol=lf rules in .gitattributes.']
    }
    return [
        'Keep lexmit files LF on Windows checkouts by adding to .gitattributes:',
        ...rules.map((rule) => `    ${rule}`),
    ]
}

function workflowAction(
    root: string,
    files: string[],
    text: string
): { action?: FileAction; error?: string } {
    const other = files.find(
        (path) =>
            path.startsWith('.github/workflows/') &&
            path !== WORKFLOW_PATH &&
            (readText(root, path) ?? '').includes(STATUS_WORKFLOW)
    )
    if (other) return { error: `${other} already calls the translation status workflow.` }
    const current = readText(root, WORKFLOW_PATH)
    if (current === null) return { action: { path: WORKFLOW_PATH, action: 'create', text } }
    if (current === text) return { action: { path: WORKFLOW_PATH, action: 'present' } }
    return {
        error: `${WORKFLOW_PATH} exists and differs from what init would write. Delete it to have init write it again.`,
    }
}

export async function planInit(options: InitOptions, context: PlanContext): Promise<InitPlan> {
    const top = tryGit(context.cwd, ['rev-parse', '--show-toplevel'])
    if (top === undefined)
        throw new Error('This is not a Git repository. lexmit reads Git history.')
    const root = top.trim()
    const errors: string[] = []
    const todos: string[] = []
    const files: FileAction[] = []
    const facts: [string, string][] = [
        ['Repository', root],
        ['lexmit', context.version],
    ]

    if (git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
        errors.push('This clone is shallow. lexmit needs full history: run git fetch --unshallow.')
    }
    if (git(root, ['ls-files', '--unmerged']).trim() !== '') {
        errors.push('Resolve the merge conflicts first.')
    }

    const tracked = splitNul(
        git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    )
    const configText = readText(root, CONFIG_FILE)
    let existing: ReturnType<typeof parseConfig> | undefined
    if (configText !== null) {
        try {
            existing = parseConfig(configText)
        } catch (error) {
            throw new Error(`${errorMessage(error)}. Fix it or delete it, then run init again.`)
        }
    }
    // An unborn HEAD fails this lookup too, which is right: nothing is committed yet.
    const committed = tryGit(root, ['cat-file', '-e', `HEAD:${CONFIG_FILE}`]) !== undefined
    const staged = tryGit(root, ['cat-file', '-e', `:${CONFIG_FILE}`]) !== undefined
    // Writing a new config over one Git still has would silently replace the adopted settings.
    if (configText === null && (committed || staged)) {
        throw new Error(
            `${CONFIG_FILE} is in Git but missing from the checkout. Restore it with ` +
                `git checkout -- ${CONFIG_FILE}, then run init again.`
        )
    }
    // With an explicit historyBaseline, history starts there and not at the adopting commit, so
    // checking this tree as the baseline would check the wrong thing.
    const explicitBaseline = existing?.historyBaseline !== undefined
    const adopting = !committed && !explicitBaseline
    if (!committed && explicitBaseline) {
        todos.push(
            `${CONFIG_FILE} sets historyBaseline, so history starts there. After staging, run lexmit verify --staged to check it.`
        )
    }
    if (adopting && existing === undefined) {
        const earlier = tryGit(root, ['log', '--format=%h', '-1', '--', CONFIG_FILE])?.trim()
        if (earlier) {
            todos.push(
                `${CONFIG_FILE} existed before (${earlier}). Adding it again moves the history baseline to the new commit.`
            )
        }
    }

    const localeDir = await pickLocaleDir(options, tracked, existing, context)
    const readme = await pickReadme(options, tracked, existing, context)
    const statusAssetDir =
        readme === undefined ? undefined : (existing?.statusAssetDir ?? DEFAULT_ASSET_DIR)
    const translationGuide = existing ? existing.translationGuide : options.translationGuide
    if (
        existing &&
        options.translationGuide !== undefined &&
        options.translationGuide !== existing.translationGuide
    ) {
        throw new Error(
            `${CONFIG_FILE} already ${existing.translationGuide ? `sets translationGuide to ${existing.translationGuide}` : 'has no translationGuide'}. Edit it there instead.`
        )
    }
    const config: InitConfig = {
        localeDir,
        ...(readme === undefined ? {} : { readme, statusAssetDir }),
        contributorsFile: existing?.contributorsFile ?? DEFAULT_CONTRIBUTORS,
        ...(translationGuide === undefined ? {} : { translationGuide }),
    }

    let renderedConfig: string | undefined
    if (!existing) {
        try {
            renderedConfig = renderConfigFile(config)
        } catch (error) {
            errors.push(errorMessage(error))
        }
    }
    errors.push(...pathProblems(config, options.github !== undefined))
    if (translationGuide !== undefined && !existsSync(join(root, translationGuide))) {
        errors.push(`The translation guide ${translationGuide} does not exist.`)
    }
    facts.push([
        'Status table',
        readme === undefined ? 'off (pass --readme <file> to add one)' : readme,
    ])

    const linked = linkedComponent(root, parseRepositoryPath('localeDir', localeDir))
    if (linked) throw new LinkedFileError(join(root, linked))
    const nested = nestedLocaleFiles(tracked, localeDir)
    if (nested.length > 0) {
        errors.push(
            `lexmit reads only files directly in ${localeDir}. Move or remove: ${nested.join(', ')}`
        )
    }
    if (!existsSync(join(root, localeDir, 'en.json'))) {
        errors.push(`${localeDir}/en.json does not exist.`)
    } else if (!tracked.includes(`${localeDir}/en.json`)) {
        // Git compares paths exactly, so a folder named with other case, or one .gitignore
        // excludes, would pass here and leave verify without English.
        errors.push(
            `${localeDir}/en.json is not in Git's file list. Check the folder's spelling and case, ` +
                'and that .gitignore does not exclude it.'
        )
    } else if (adopting) {
        const adoption = adoptionProblems(root, localeDir)
        errors.push(...adoption.errors)
        // verify --staged reads the index, so a fix made only on disk would not be what it checks.
        const unstaged = splitNul(git(root, ['diff', '--name-only', '-z', '--', localeDir]))
        if (unstaged.length > 0) {
            todos.push(
                `Stage your edits to ${unstaged.join(', ')}, since verify --staged reads the staged copy.`
            )
        }
        const languages =
            adoption.languages === 1 ? '1 language' : `${adoption.languages} languages`
        const contents = adoption.languages === 0 ? 'English only' : `English and ${languages}`
        facts.push(['Locales', `${localeDir} (${contents})`])
        if (adoption.errors.length === 0) {
            const strings =
                adoption.accepted === 1
                    ? '1 translated string'
                    : `${adoption.accepted} translated strings`
            facts.push(['Check', `ok. ${strings} will start as Accepted.`])
        }
    } else {
        facts.push(['Locales', localeDir])
    }

    if (statusAssetDir !== undefined) {
        const localeIds = existsSync(join(root, localeDir))
            ? readdirSync(join(root, localeDir))
                  .filter((name) => name.endsWith('.json'))
                  .map((name) => name.slice(0, -'.json'.length))
            : []
        errors.push(...assetDirProblems(root, statusAssetDir, localeIds))
    }

    if (renderedConfig !== undefined) {
        files.push({ path: CONFIG_FILE, action: 'create', text: renderedConfig })
    } else if (existing) {
        files.push({ path: CONFIG_FILE, action: 'present' })
    }

    if (readme !== undefined) {
        const before = readText(root, readme)
        const markers = addStatusMarkers(before)
        if (markers.status === 'invalid') errors.push(`${readme}: ${markers.reason}`)
        else if (markers.status === 'present') files.push({ path: readme, action: 'present' })
        else {
            files.push({
                path: readme,
                action: markers.status === 'created' ? 'create' : 'patch',
                note: 'status markers',
                text: markers.text,
                before,
            })
        }
    }

    const manifest = await pickPackageJson(options, root, tracked, context)
    if (options.packageJson !== undefined) {
        // A path the user named has to be usable, or the workflows' install step fails later.
        const text = readText(root, options.packageJson)
        if (text === null) errors.push(`${options.packageJson} does not exist.`)
        else {
            try {
                JSON.parse(text)
            } catch {
                errors.push(`${options.packageJson} is not valid JSON.`)
            }
        }
    }
    todos.push(...packageTodos(root, manifest, context.version))

    if (options.github !== undefined) {
        const branch = options.github
        if (tryGit(root, ['check-ref-format', '--branch', branch]) === undefined) {
            errors.push(`'${branch}' is not a valid branch name.`)
        } else if (
            tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) ===
                undefined &&
            tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]) ===
                undefined
        ) {
            todos.push(`There is no branch ${branch} here yet. The workflow runs on pushes to it.`)
        }
        try {
            const text = renderCallerWorkflow({
                version: context.version,
                branch,
                localeDir,
                packageJson: manifest ?? DEFAULT_PACKAGE_JSON,
            })
            const workflow = workflowAction(root, tracked, text)
            if (workflow.error) errors.push(workflow.error)
            if (workflow.action)
                files.push({ ...workflow.action, note: `GitHub, branch ${branch}` })
        } catch (error) {
            errors.push(errorMessage(error))
        }
    }

    // An ignored file would be written but never committed, so the bot would not see it.
    for (const file of files) {
        if (file.action === 'present') continue
        if (tryGit(root, ['check-ignore', '-q', '--', file.path]) !== undefined) {
            errors.push(`${file.path} is ignored by .gitignore, so it could not be committed.`)
        }
    }

    todos.push(...lineEndingTodo(root, config))
    return { root, version: context.version, facts, files, todos, errors, adopting }
}

// Writes only if every file still holds what was planned. A file edited while the confirmation
// was open is not overwritten, and on any failure the error names what was already written.
function writePlan(plan: InitPlan) {
    const pending = plan.files.filter(
        (file) => file.action !== 'present' && file.text !== undefined
    )
    for (const file of pending) {
        const expected = file.action === 'create' ? null : file.before
        if (readText(plan.root, file.path) !== expected) {
            throw new Error(`${file.path} changed after init checked it. Run init again.`)
        }
    }
    const written: string[] = []
    try {
        for (const file of pending) {
            const path = join(plan.root, file.path)
            mkdirSync(dirname(path), { recursive: true })
            writeFileSync(path, file.text!, { flag: file.action === 'create' ? 'wx' : 'w' })
            written.push(file.path)
        }
    } catch (error) {
        const done = written.length > 0 ? ` Already written: ${written.join(', ')}.` : ''
        throw new Error(`${errorMessage(error)}.${done}`)
    }
}

function reportFiles(plan: InitPlan, stdout: CliOutput, done: boolean) {
    const width = Math.max(...plan.facts.map(([label]) => label.length))
    for (const [label, value] of plan.facts) stdout.write(`${label.padEnd(width)}  ${value}\n`)
    stdout.write('\n')
    const verb = {
        create: done ? 'created' : 'create',
        patch: done ? 'patched' : 'patch',
        present: 'present',
    }
    const verbWidth = Math.max(...plan.files.map((file) => verb[file.action].length), 0)
    for (const file of plan.files) {
        const note = file.note ? ` (${file.note})` : ''
        stdout.write(`${verb[file.action].padEnd(verbWidth)}  ${file.path}${note}\n`)
    }
}

function reportNext(plan: InitPlan, stdout: CliOutput, dryRun: boolean) {
    if (plan.todos.length > 0) {
        stdout.write('\nTo do\n')
        for (const todo of plan.todos)
            stdout.write(todo.startsWith('    ') ? `${todo}\n` : `  - ${todo}\n`)
    }
    if (dryRun) return
    const changed = plan.files.some((file) => file.action !== 'present')
    stdout.write('\n')
    if (plan.adopting) {
        stdout.write(
            'Stage these files with any locale fixes, run lexmit verify --staged, and commit.\n' +
                'That commit becomes the history baseline.\n'
        )
    } else {
        stdout.write(changed ? 'Commit these files.\n' : 'Nothing to change.\n')
    }
}

type InitIO = {
    cwd?: string
    stdin?: NodeJS.ReadableStream & { isTTY?: boolean }
    stdout?: CliOutput
    stderr?: CliOutput
    version?: string
    // Tests answer prompts without a terminal.
    ask?: Ask
    interactive?: boolean
}

async function askChoice(ask: Ask, stdout: CliOutput, question: string, choices: string[]) {
    stdout.write(`${question}\n`)
    choices.forEach((choice, index) => stdout.write(`  ${index + 1}. ${choice}\n`))
    for (;;) {
        const answer = (await ask(`Choose 1-${choices.length}: `)).trim()
        const index = Number(answer)
        if (Number.isInteger(index) && index >= 1 && index <= choices.length) {
            return choices[index - 1]!
        }
        stdout.write(`Type a number from 1 to ${choices.length}.\n`)
    }
}

export async function runInit(
    args: string[],
    {
        cwd = process.cwd(),
        stdin = process.stdin,
        stdout = process.stdout,
        stderr = process.stderr,
        version,
        ask,
        interactive,
    }: InitIO = {}
) {
    const parsed = parseInitArgs(args)
    if ('help' in parsed) {
        stdout.write(USAGE)
        return 0
    }
    if ('error' in parsed) {
        stderr.write(`lexmit init: ${parsed.error}\n\n${USAGE}`)
        return 2
    }
    const { options } = parsed
    const terminal = interactive ?? Boolean(stdin.isTTY && stdout.isTTY)
    // The first commit after init becomes the baseline, so a script must say it wants no
    // questions rather than have init guess. A dry run writes nothing and may always run.
    if (options.prompt && !terminal && !options.dryRun) {
        stderr.write('lexmit init: not in a terminal. Run it in one, or pass --no-prompt.\n')
        return 2
    }

    const session = async (asker: Ask | undefined) => {
        const choose: Choose = async (question, choices) =>
            options.prompt && asker ? askChoice(asker, stdout, question, choices) : undefined
        const plan = await planInit(options, {
            cwd,
            version: version ?? runningVersion(),
            choose,
        })
        if (plan.errors.length > 0) {
            stderr.write('lexmit init: nothing was written, because:\n')
            for (const error of plan.errors) stderr.write(`  - ${error}\n`)
            return 1
        }
        const changes = plan.files.some((file) => file.action !== 'present')
        // In a terminal the plan is shown and confirmed before anything is written.
        if (!options.dryRun && changes && options.prompt && asker) {
            reportFiles(plan, stdout, false)
            const answer = (await asker('\nWrite these files? [Y/n] ')).trim().toLowerCase()
            if (answer !== '' && answer !== 'y' && answer !== 'yes') {
                stdout.write('Nothing was written.\n')
                return 1
            }
            writePlan(plan)
            reportNext(plan, stdout, false)
            return 0
        }
        if (!options.dryRun) writePlan(plan)
        reportFiles(plan, stdout, !options.dryRun)
        reportNext(plan, stdout, options.dryRun)
        return 0
    }

    try {
        if (ask) return await session(ask)
        if (options.prompt && terminal) return await withPrompt(stdin, stdout, session)
        return await session(undefined)
    } catch (error) {
        stderr.write(`lexmit init: ${errorMessage(error)}\n`)
        return error instanceof ChoiceNeeded ? 2 : 1
    }
}
