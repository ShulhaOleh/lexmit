import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { resolve, win32 } from 'node:path'

// The whole history engine reaches Git through this module. Everything above it works on
// plain snapshots, so transition analysis stays pure and tests can count how often blobs
// are actually read.

type GitResult = { status: number; stdout: Buffer; stderr: Buffer }
export type GitRunOptions = { input?: string | Buffer; expectedExitCodes?: number[] }
export type GitRunner = (args: string[], options?: GitRunOptions) => GitResult
type ExecError = Error & { status?: number | null; stdout?: Buffer; stderr?: Buffer }
type GitCounters = { gitCalls: number; blobLoads: number }
type BlobObservation = string | GitBlobDecodeError

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export class GitCommandError extends Error {
    args: string[]
    status: number | null | undefined
    constructor(args: string[], cause: ExecError) {
        const stderr = cause.stderr?.toString('utf8').trim()
        super(`git ${args.join(' ')} failed: ${stderr || cause.message}`)
        this.name = 'GitCommandError'
        this.args = args
        this.status = cause.status
        this.cause = cause
    }
}

export class GitBlobDecodeError extends Error {
    oid: string
    constructor(oid: string, cause: unknown) {
        super(`Git blob ${oid} is not valid UTF-8`, { cause })
        this.name = 'GitBlobDecodeError'
        this.oid = oid
    }
}

// i18n.logOutputEncoding can change commit ID bytes.
// log.follow can change which commit the config lookup picks. log.showRoot=false hides the
// root commit's diff, so the lookup misses a config added in the first commit.
// Lazy fetch in a partial clone would turn a missing object into a network request instead of
// an error. The settings go through the environment, so the command line and its error
// messages stay as they are. They come after any GIT_CONFIG_COUNT entries already set, and
// after GIT_CONFIG_PARAMETERS, which git -c passes to hooks and outranks GIT_CONFIG_COUNT.
const GIT_CONFIG = [
    ['i18n.logOutputEncoding', 'UTF-8'],
    ['log.showSignature', 'false'],
    ['log.follow', 'false'],
    ['log.showRoot', 'true'],
] as const

export function gitEnv(env: NodeJS.ProcessEnv = process.env) {
    const count = Number(env.GIT_CONFIG_COUNT)
    const start = Number.isInteger(count) && count > 0 ? count : 0
    const config: Record<string, string> = { GIT_CONFIG_COUNT: String(start + GIT_CONFIG.length) }
    GIT_CONFIG.forEach(([key, value], index) => {
        config[`GIT_CONFIG_KEY_${start + index}`] = key
        config[`GIT_CONFIG_VALUE_${start + index}`] = value
    })
    if (env.GIT_CONFIG_PARAMETERS) {
        const overrides = GIT_CONFIG.map(([key, value]) => `'${key}=${value}'`).join(' ')
        config.GIT_CONFIG_PARAMETERS = `${env.GIT_CONFIG_PARAMETERS} ${overrides}`
    }
    return { ...env, ...config, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }
}
// On Windows, Bun 1.4.5 and Node's libuv check the child's working directory before PATH
// for a bare program name. lexmit runs Git from the checkout, so a committed git.exe could
// run first. Bun can also pick up git.cmd or git.bat.
// Take the first git.exe from a PATH entry with a drive letter and separator (C:\Git\cmd)
// or a UNC path (\\server\share). Skip entries like '.', 'Git\cmd', and '\Git\cmd',
// which depend on the working directory or current drive.
// If none is found, throw. On other platforms, let PATH resolve the bare name.
export function gitExecutable(
    platform: string = process.platform,
    searchPath = process.env.PATH ?? '',
    isFile = (candidate: string) => statSync(candidate).isFile()
) {
    if (platform !== 'win32') return 'git'
    for (const entry of searchPath.match(/(?:[^;"]|"[^"]*")+/gu) ?? []) {
        const directory = entry.replaceAll('"', '')
        if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/u.test(directory)) continue
        const candidate = win32.join(directory, 'git.exe')
        try {
            if (isFile(candidate)) return candidate
        } catch {
            continue
        }
    }
    throw new Error('Git was not found in an absolute PATH folder')
}

export function createGitRunner(cwd: string): GitRunner {
    return function run(args, { input, expectedExitCodes = [] } = {}) {
        try {
            const stdout = execFileSync(gitExecutable(), args, {
                cwd,
                env: gitEnv(),
                input,
                maxBuffer: MAX_GIT_OUTPUT_BYTES,
                stdio: ['pipe', 'pipe', 'pipe'],
            })
            return { status: 0, stdout, stderr: Buffer.alloc(0) }
        } catch (error) {
            const cause = error as ExecError
            if (
                cause.status !== undefined &&
                cause.status !== null &&
                expectedExitCodes.includes(cause.status)
            ) {
                return {
                    status: cause.status,
                    stdout: cause.stdout ?? Buffer.alloc(0),
                    stderr: cause.stderr ?? Buffer.alloc(0),
                }
            }
            throw new GitCommandError(args, cause)
        }
    }
}

function splitNulTerminated(buffer: Buffer) {
    return buffer.toString('utf8').split('\0').filter(Boolean)
}

// git cat-file --batch answers each requested id with a header line followed by exactly
// <size> bytes and one newline. Sizes are byte counts, so the payload has to be sliced off
// the raw buffer rather than off a decoded string.
function parseBatchOutput(buffer: Buffer, counters: GitCounters): Map<string, BlobObservation> {
    const blobs = new Map<string, BlobObservation>()
    let offset = 0
    while (offset < buffer.length) {
        const newline = buffer.indexOf(0x0a, offset)
        if (newline === -1) throw new Error('git cat-file --batch returned a truncated header')
        const header = buffer.toString('utf8', offset, newline)
        const [id, type, size] = header.split(' ')
        if (id === undefined || type === undefined || size === undefined) {
            throw new Error(`git cat-file --batch could not provide ${header}`)
        }
        if (type !== 'blob') throw new Error(`git cat-file --batch returned ${type} for ${id}`)
        if (!/^\d+$/u.test(size)) {
            throw new Error(`git cat-file --batch returned an invalid size for ${id}`)
        }
        const start = newline + 1
        const end = start + Number(size)
        if (end >= buffer.length || buffer[end] !== 0x0a) {
            throw new Error(`git cat-file --batch returned a truncated blob ${id}`)
        }
        try {
            blobs.set(id, UTF8_DECODER.decode(buffer.subarray(start, end)))
        } catch (error) {
            blobs.set(id, new GitBlobDecodeError(id, error))
        }
        counters.blobLoads += 1
        offset = end + 1
    }
    return blobs
}

export function createGitAdapter({
    cwd = process.cwd(),
    run = createGitRunner(cwd),
}: { cwd?: string; run?: GitRunner } = {}) {
    const counters = { gitCalls: 0, blobLoads: 0 }

    function call(args: string[], options?: GitRunOptions) {
        counters.gitCalls += 1
        return run(args, options)
    }

    return {
        counters,

        resolveRevision(revision: string) {
            const result = call(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], {
                expectedExitCodes: [1],
            })
            const id = result.stdout.toString('utf8').trim()
            return id.length > 0 ? id : undefined
        },

        isAncestor(ancestor: string, descendant: string) {
            return (
                call(['merge-base', '--is-ancestor', ancestor, descendant], {
                    expectedExitCodes: [1],
                }).status === 0
            )
        },

        isShallow() {
            const result = call(['rev-parse', '--is-shallow-repository'])
            return result.stdout.toString('utf8').trim() === 'true'
        },

        hasLegacyGrafts() {
            const result = call(['rev-parse', '--git-path', 'info/grafts'])
            const path = result.stdout.toString('utf8').trim()
            try {
                return readFileSync(resolve(cwd ?? process.cwd(), path), 'utf8')
                    .split(/\r?\n/u)
                    .some((line) => line.trim().length > 0 && !line.trimStart().startsWith('#'))
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                    return false
                throw error
            }
        },

        firstParentChain(revision: string) {
            const result = call(['rev-list', '--first-parent', revision])
            return result.stdout.toString('utf8').split('\n').filter(Boolean)
        },

        // The newest commit on the first-parent chain whose diff adds path, or undefined if
        // none does. --first-parent diffs a merge against its first parent, so a merge that
        // brings the file in counts as adding it. A shallow clone makes its oldest commit add
        // every file, so callers must refuse one before asking.
        firstParentAddition(path: string, revision: string) {
            const result = call([
                'log',
                '--first-parent',
                '--diff-filter=A',
                '--no-show-signature',
                '--format=%H',
                '-1',
                revision,
                '--',
                path,
            ])
            const id = result.stdout.toString('utf8').trim()
            if (id === '') return undefined
            if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(id))
                throw new Error('git log returned an invalid commit id ' + JSON.stringify(id))
            return id
        },

        // Glob pathspecs keep * within one directory level, like local locale discovery.
        firstParentRevisions(baseline: string, revision: string, localeDir: string) {
            const directory = localeDir.replace(/[\\*?[\]]/gu, '\\$&')
            const result = call([
                'rev-list',
                '--first-parent',
                '--reverse',
                `${baseline}..${revision}`,
                '--',
                `:(glob)${directory}/*.json`,
            ])
            return result.stdout.toString('utf8').split('\n').filter(Boolean)
        },

        treeBlobs(revision: string, path: string) {
            const result = call(['ls-tree', '-r', '-z', revision, '--', path])
            const entries = new Map<string, string>()
            for (const line of splitNulTerminated(result.stdout)) {
                const tab = line.indexOf('\t')
                const [, type, id] = line.slice(0, tab).split(' ')
                if (type !== 'blob') continue
                if (tab < 0 || !id) throw new Error('git ls-tree returned an invalid blob entry')
                entries.set(line.slice(tab + 1), id)
            }
            return entries
        },

        treesAtRevisions(revisions: string[], path: string) {
            if (revisions.length === 0) return new Map()
            const entries = this.treeBlobs(revisions[0]!, path)
            const trees = new Map([[revisions[0], new Map(entries)]])
            if (revisions.length === 1) return trees
            const input = revisions
                .slice(1)
                .map((revision, index) => revision + ' ' + revisions[index] + '\n')
                .join('')
            const result = call(
                [
                    'diff-tree',
                    '--stdin',
                    '--raw',
                    '-r',
                    '-z',
                    '--no-renames',
                    '--no-abbrev',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--',
                    path,
                ],
                { input }
            )
            if (result.stdout.length > 0 && result.stdout.at(-1) !== 0)
                throw new Error('git diff-tree returned a non-terminated record')
            const fields = result.stdout.toString('utf8').split('\0')
            let index = 0
            function save() {
                trees.set(
                    revisions[index],
                    new Map(
                        [...entries].sort(([left], [right]) =>
                            Buffer.compare(Buffer.from(left), Buffer.from(right))
                        )
                    )
                )
            }
            for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
                const field = fields[fieldIndex]!
                if (field === '') {
                    if (fieldIndex !== fields.length - 1)
                        throw new Error('git diff-tree returned an empty record')
                    continue
                }
                if (!field.startsWith(':')) {
                    if (index > 0) save()
                    index += 1
                    if (field !== revisions[index])
                        throw new Error('git diff-tree returned an unexpected revision ' + field)
                    continue
                }
                if (index === 0) throw new Error('git diff-tree returned changes before a revision')
                const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/.exec(field)
                if (!match)
                    throw new Error('git diff-tree returned an invalid change record ' + field)
                const oldMode = match[1]!
                const newMode = match[2]!
                const oldId = match[3]!
                const newId = match[4]!
                const name = fields[++fieldIndex]
                if (!name || (name !== path && !name.startsWith(path + '/')))
                    throw new Error('git diff-tree returned an invalid path')
                if (oldMode !== '000000' && oldMode !== '160000' && entries.get(name) !== oldId)
                    throw new Error('git diff-tree disagrees with the preceding tree for ' + name)
                if (newMode === '000000' || newMode === '160000') {
                    entries.delete(name)
                    continue
                }
                if (!['100644', '100755', '120000'].includes(newMode))
                    throw new Error('git diff-tree returned unsupported mode ' + newMode)
                entries.set(name, newId)
            }
            if (index !== revisions.length - 1)
                throw new Error('git diff-tree returned an incomplete revision sequence')
            save()
            return trees
        },

        // Stage entries other than 0 mean an unresolved conflict, which cannot describe one
        // prospective tree, so they are reported rather than guessed at.
        indexBlobs(path: string) {
            const result = call(['ls-files', '--stage', '-z', '--', path])
            const entries = new Map()
            const conflicted = new Set<string>()
            for (const line of splitNulTerminated(result.stdout)) {
                const tab = line.indexOf('\t')
                const [, id, stage] = line.slice(0, tab).split(' ')
                const file = line.slice(tab + 1)
                if (tab < 0 || !id) throw new Error('git ls-files returned an invalid index entry')
                if (stage !== '0') {
                    conflicted.add(file)
                    continue
                }
                entries.set(file, id)
            }
            return { entries, conflicted: [...conflicted] }
        },

        stagedChangedPaths() {
            // A rename can move a locale out of the directory, so keep the old path too.
            const result = call(['diff', '--cached', '--no-renames', '--name-only', '-z'])
            return splitNulTerminated(result.stdout)
        },

        // Working tree against a recorded commit, including files that are not staged and
        // files Git is not tracking at all. An untracked locale file is invisible to diff, but
        // staging an owned directory would sweep it into the commit, so it counts as changed.
        changedPathsSince(revision: string) {
            const tracked = call(['diff', '--name-only', '-z', revision])
            const untracked = call(['ls-files', '--others', '--exclude-standard', '-z'])
            return [
                ...new Set([
                    ...splitNulTerminated(tracked.stdout),
                    ...splitNulTerminated(untracked.stdout),
                ]),
            ].sort()
        },

        readBlobObservations(ids: string[]): Map<string, BlobObservation> {
            if (ids.length === 0) return new Map()
            const result = call(['cat-file', '--batch'], { input: ids.join('\n') + '\n' })
            return parseBatchOutput(result.stdout, counters)
        },

        readBlobs(ids: string[]): Map<string, string> {
            const observations = this.readBlobObservations(ids)
            const blobs = new Map<string, string>()
            for (const [id, value] of observations) {
                if (value instanceof GitBlobDecodeError) throw value
                blobs.set(id, value)
            }
            return blobs
        },
    }
}
