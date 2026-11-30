export type KeyConflict = { type: 'duplicate-key' | 'key-collision'; key: string; message: string }

type Container =
    { kind: 'object'; path?: string; names: Set<string>; key?: string } | { kind: 'array' }

function join(prefix: string, key: string) {
    return prefix ? `${prefix}.${key}` : key
}

function stringEnd(text: string, start: number) {
    for (let index = start + 1; index < text.length; index += 1) {
        if (text[index] === '\\') index += 1
        else if (text[index] === '"') return index
    }
    throw new Error('Unterminated JSON string')
}

// JSON.parse keeps only the last value for a repeated name in an object. lexmit joins nested
// keys with dots, so {"a.b": …} and {"a": {"b": …}} collide. Either way, a string is silently lost.
// Call findKeyConflict only on JSON text that JSON.parse accepted.
export function findKeyConflict(text: string): KeyConflict | undefined {
    const stack: Container[] = []
    const leaves = new Set<string>()
    for (let index = 0; index < text.length; index += 1) {
        const top = stack.at(-1)
        const char = text[index]
        if (char === '"') {
            const end = stringEnd(text, index)
            const start = index
            index = end
            if (top?.kind !== 'object') continue
            if (top.key === undefined) {
                const value = JSON.parse(text.slice(start, end + 1)) as string
                const key = top.path === undefined ? value : join(top.path, value)
                if (top.names.has(value)) {
                    return { type: 'duplicate-key', key, message: `duplicate key '${key}'` }
                }
                top.names.add(value)
                top.key = value
            } else if (top.path !== undefined) {
                const key = join(top.path, top.key)
                if (leaves.has(key)) {
                    return {
                        type: 'key-collision',
                        key,
                        message: `two entries that flatten to key '${key}'`,
                    }
                }
                leaves.add(key)
            }
        } else if (char === '{') {
            const path =
                top === undefined
                    ? ''
                    : top.kind === 'object' && top.path !== undefined && top.key !== undefined
                      ? join(top.path, top.key)
                      : undefined
            stack.push({ kind: 'object', path, names: new Set() })
        } else if (char === '[') {
            stack.push({ kind: 'array' })
        } else if (char === '}' || char === ']') {
            stack.pop()
        } else if (char === ',' && top?.kind === 'object') {
            top.key = undefined
        }
    }
    return undefined
}
