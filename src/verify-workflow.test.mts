import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const workflows = resolve(import.meta.dirname, '../.github/workflows')
const verify = readFileSync(resolve(workflows, 'verify.yml'), 'utf8')
const status = readFileSync(resolve(workflows, 'translation-status.yml'), 'utf8')

function installStep(workflow: string) {
    const lines = workflow.split('\n')
    const start = lines.indexOf('            - name: Install lexmit')
    assert.ok(start >= 0, 'workflow is missing the Install lexmit step')
    const end = lines.findIndex(
        (line, index) => index > start && line !== '' && !line.startsWith('              ')
    )
    const step = lines.slice(start, end === -1 ? lines.length : end)
    while (step.at(-1) === '') step.pop()
    return step.join('\n')
}

test('verify and translation status use the same pinned lexmit install step', () => {
    assert.equal(installStep(verify), installStep(status))
})

test('verify is reusable and cancels superseded runs on the same ref', () => {
    assert.match(verify, /^on:\n    workflow_call:$/mu)
    assert.match(verify, /package-json:\n\s+description: [^\n]+\n\s+default: package\.json\n/u)
    assert.doesNotMatch(verify, /^\s+secrets:/mu)
    assert.match(
        verify,
        /^concurrency:\n    group: lexmit-verify-\$\{\{ github\.repository \}\}-\$\{\{ github\.ref \}\}\n    cancel-in-progress: true$/mu
    )
})

test('verify checks the caller ref with full history and read-only access', () => {
    assert.match(verify, /^\s+fetch-depth: 0$/mu)
    assert.match(verify, /^\s+persist-credentials: false$/mu)
    assert.match(verify, /^\s+package-manager-cache: false$/mu)
    assert.match(verify, /^        permissions:\n            contents: read\n        steps:$/mu)
    assert.match(verify, /^\s+- run: lexmit verify$/mu)
    assert.doesNotMatch(verify, /^\s+ref:|:\s*write\b|\bgit\s+(config|push|commit)\b|ssh-key/mu)
})

test('caller inputs reach the shell only through environment variables', () => {
    assert.match(verify, /env:\n\s+PACKAGE_JSON: \$\{\{ inputs\.package-json \}\}/u)
    let stepField: string | undefined
    for (const line of verify.split('\n')) {
        if (line.startsWith('            - ')) stepField = undefined
        const field = /^ {14}([a-z-]+):/u.exec(line)
        if (field) stepField = field[1]
        if (!/\$\{\{\s*inputs\b/u.test(line)) continue
        assert.equal(stepField, 'env', line)
        assert.match(line, /^ {18}[A-Z_]+: \$\{\{ inputs\.[\w-]+ \}\}$/u, line)
    }
})

test('verify uses the same pinned actions and Node version as translation status', () => {
    for (const pattern of [
        /uses: actions\/checkout@[a-f0-9]{40} # v[\d.]+$/mu,
        /uses: actions\/setup-node@[a-f0-9]{40} # v[\d.]+$/mu,
        /node-version: \d+$/mu,
    ]) {
        const setting = status.match(pattern)?.[0]
        assert.ok(setting, `translation-status.yml is missing ${pattern}`)
        assert.equal(verify.match(pattern)?.[0], setting)
    }
})
