#!/usr/bin/env node
import { runI18nCli } from './translate.mts'
import { runI18nEnforcement } from './verify.mts'
import { errorMessage } from './io.mts'
import { runI18nPresentationLifecycle } from './presentation.mts'
import { runI18nTreeState } from './tree-state.mts'
import { runI18nWriterGuard } from './guard.mts'
import { updateTranslationContributors } from './contributors.mts'
import { runReadmeCommand } from './readme.mts'
import { runInit, runningVersion } from './init.mts'

type Command = (args: string[]) => number | Promise<number>

// The translator commands share one parser keyed on a leading flag.
function translatorCommand(flag: string): Command {
    return (args) => runI18nCli([flag, ...args])
}

const COMMANDS: Record<string, Command> = {
    help: translatorCommand('--help'),
    '--version': (args) => {
        if (args.length > 0) {
            process.stderr.write('Usage: lexmit --version\n')
            return 2
        }
        process.stdout.write(`${runningVersion()}\n`)
        return 0
    },
    init: (args) => runInit(args),
    status: translatorCommand('--status'),
    check: (args) => runI18nCli(args),
    missing: translatorCommand('--missing'),
    fill: translatorCommand('--fill'),
    create: translatorCommand('--create'),
    translate: translatorCommand('--translate'),
    review: translatorCommand('--review'),
    sync: translatorCommand('--sync'),
    serve: async (args) => (await import('./serve.mts')).runServe(args),
    verify: runI18nEnforcement,
    presentation: runI18nPresentationLifecycle,
    readme: runReadmeCommand,
    guard: runI18nWriterGuard,
    'tree-state': runI18nTreeState,
    contributors: async (args) => {
        if (args.length > 0) {
            process.stderr.write('Usage: lexmit contributors\n')
            return 2
        }
        await updateTranslationContributors()
        return 0
    },
}

for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error) => {
        // 141 is 128 + SIGPIPE, the exit status Git and coreutils use for a broken pipe.
        if (error.code === 'EPIPE') process.exit(141)
        throw error
    })
}

const [name = 'help', ...args] = process.argv.slice(2)
const command = COMMANDS[name]
if (!command) {
    process.stderr.write(`lexmit: unknown command '${name}'. Run lexmit help for the list.\n`)
    process.exitCode = 2
} else {
    try {
        process.exitCode = await command(args)
    } catch (error) {
        process.stderr.write(`lexmit ${name}: ${errorMessage(error)}\n`)
        process.exitCode = 1
    }
}
