# Serve over standard input and output

Run `lexmit serve --stdio` from the project checkout. For each repository request, lexmit looks for
the nearest `lexmit.config.json` in the starting directory or one of its parents. Requests run in
order and pick up changes to the config, Git history, and locale files without a restart. `info`
also works outside a checkout.

Send one JSON request per line on stdin and read one JSON response per request on stdout. lexmit
ignores blank input lines. Close stdin to end the session. The server returns protocol errors in
replies and can still handle later requests. The example shows the reply from package version
`0.4.0`.

```json
{"v":1,"id":"r1","method":"info"}
{"v":1,"id":"r1","result":{"version":"0.4.0","methods":["info","translate.list","translate.validate","translate.save","review.list","review.validate","review.save","accepted.list","accepted.validate","accepted.save"]}}
```

`v` is the wire protocol version. `info` identifies the running implementation by its package
version and lists the callable methods. Supply `id` as a string. lexmit echoes it in the reply.
Errors use the form
`{"v":1,"id":"r1","error":{"code":"unknown-method","message":"Unknown method 'example'"}}`. If
lexmit can't read a string ID, it uses `null` for `id`. The `details` field is optional. `params` is
an object. If you omit it or pass `null`, lexmit uses an empty object.

## Methods

| Method               | Parameters                                     | Result                                     |
| -------------------- | ---------------------------------------------- | ------------------------------------------ |
| `info`               | None                                           | `version`, `methods`                       |
| `translate.list`     | `locale`                                       | `snapshot`, `locale`, untranslated entries |
| `translate.validate` | `locale`, `drafts`                             | Translation plan outcome                   |
| `translate.save`     | `locale`, `snapshot`, `drafts`                 | Translation save outcome                   |
| `review.list`        | `locale`                                       | `snapshot`, `locale`, Review entries       |
| `review.validate`    | `locale`, `key`, `action`, `text?`             | Review plan outcome                        |
| `review.save`        | `locale`, `snapshot`, `key`, `action`, `text?` | Review save outcome                        |
| `accepted.list`      | `locale`                                       | `snapshot`, `locale`, Accepted entries     |
| `accepted.validate`  | `locale`, `key`, `text`                        | Accepted edit plan outcome                 |
| `accepted.save`      | `locale`, `snapshot`, `key`, `text`            | Accepted edit save outcome                 |

Each list returns its rows in `entries`. `locale` must be the canonical ID of an existing target
locale, such as `de` or `zh-CN`. `key` is the flattened English key, which may contain dots. `key`,
`text`, and `snapshot` are strings. `action` is `keep`, `edit`, or `skip`. The `edit` action
requires `text`. If you supply `text` for Keep or Skip, lexmit checks that it's a string and then
ignores it. `drafts` is a non-empty array of objects with string `key` and `text` fields. If a key
repeats, its last draft wins. All draft keys must belong to one current translation entry.

Translate checks the locale files without replaying history. `translate.list` and `translate.save`
still ask Git for `HEAD` when computing snapshots. Review and Accepted replay Git history.

### List entries

- **Translate.** Each entry has `kind` (`single` or `pair`), `keys`, `positions`, `source`,
  `placeholders`, and `placeholderTokens`. The last four fields are objects indexed by key.
  `positions` numbers the missing keys from one in flattened English order. The `keys` array puts
  the singular key first for a pair. A single entry can include `counterpart: {key, text}` for an
  existing unmarked or `? ` translation. The `text` field omits the marker. The list includes
  entries for absent values and `! ` scaffolds. It shows the current English even when a scaffold is
  stale. Stale wording and deleted English keys with valid scaffolds don't block the locale.
  Malformed markers, unsafe Unicode, and deleted keys that still hold translated text can block it.
  When `translate.save` writes a translation, it replaces the scaffold for that key, removes
  scaffolds for deleted keys, and leaves other stale scaffolds for `lexmit sync`.
- **Review.** Each entry has `key`, one-based `position`, current `source`, `lastAcceptedSource` (or
  `null`), unmarked `target`, `placeholderTokens`, `placeholders`, `unicode`, and `keep`.
  `placeholders` reports `compatible` and the arrays `missing`, `unexpected`, `missingTokens`, and
  `unexpectedTokens`. `keep` is `{available:true}`,
  `{available:false,reason:"placeholder-mismatch"}`, or
  `{available:false,reason:"no-acceptance-diff",remediation}`. `sync-and-commit` means run
  `lexmit sync <locale>` and commit the resulting marker. `commit-explicit-marker` means add and
  commit an explicit `? ` marker. To check whether Keep is available, lexmit compares the proposed
  text with the committed value after NFC normalization.
- **Accepted.** Each entry has `key`, one-based `position`, `source`, `target`, `placeholderTokens`,
  and `unicode`. The list includes worktree edits that replay as Accepted for the current English.
- **Pairs.** Review and Accepted return one row per key in flattened English order. `position`
  counts from one within each list. A row for either key in an English singular and plural pair
  includes a `pairs` array of `{single, plural}` objects, even if the other form is still missing. A
  key ending in `Single` is the singular form of the key without that suffix when both keys exist. A
  row can list two pairs if its key belongs to both. Rows without a pair omit `pairs`. Review and
  Accepted actions address one key at a time. `translate.list` groups entries by the same pairs, so
  a missing key that belongs to two pairs can appear in two entries. Send drafts for all listed keys
  when you validate or save an entry, and after saving an entry with a shared key, call
  `translate.list` again because the other entry is stale.

`placeholderTokens` contains the exact English tokens, including full brace runs and repeated
tokens. Translate's `placeholders` contains names, as do Review's `missing` and `unexpected` arrays.
A Unicode finding has `severity` and `description`, with optional `codePoint`, `name`, and
`position`. Positions are UTF-16 offsets into the draft or displayed target. In `details.issues`,
positions refer to the stored string, including any marker. List findings can include warnings.
Draft problems report Unicode errors.

### Outcomes

| `kind`            | Where it appears                       | Fields and meaning                                                                                                                                       |
| ----------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write`           | All validate methods                   | The proposed write is valid. Validation leaves files alone.                                                                                              |
| `saved`           | All save methods                       | `keys` and the resulting `snapshot`.                                                                                                                     |
| `skip`            | All validate methods, `translate.save` | All translation drafts are blank, Review was skipped or its edit was blank, or an Accepted edit is blank or canonically identical to the current target. |
| `skipped`         | `review.save`, `accepted.save`         | The save equivalent of `skip`.                                                                                                                           |
| `invalid`         | All validate and save methods          | `problems` explains each draft or decision error.                                                                                                        |
| `pair-incomplete` | Translate validate and save            | `missing` is the key whose draft is blank or omitted when the other form has a valid nonblank draft.                                                     |
| `rejected`        | Translate validate and save            | `errors` contains English messages when the planned locale fails validation.                                                                             |

Every save `result` includes a `snapshot`. For an invalid translation outcome, `problems` contains
`{key, problem}` records. For invalid Review and Accepted outcomes, `problems` is a flat array.
Draft problem codes are `invalid-marker` (with `detail`), `reserved-prefix`, `missing-placeholder`
and `unexpected-placeholder` (both with `names` and `tokens`), and `unsafe-unicode` (with
`finding`). Review can also report `placeholder-mismatch` for Keep or `no-acceptance-diff` with
`remediation` for Keep or Edit. An Accepted edit returns `review-required` if it would put the key
back in Review. A blank Review edit is a skip.

## Request errors

lexmit supplies a `message` for display. Use `code` for program logic.

- `invalid-request` covers malformed JSON, invalid request shapes, and invalid method parameters.
- `unsupported-version` means request `v` is missing or differs from the server's wire protocol
  version.
- `unknown-method` means the server doesn't support the method.
- `invalid-locale-id`, `source-locale`, and `locale-not-found` describe an invalid or noncanonical
  ID, the English source, and an absent target file, respectively.
- `entry-not-found` means no current entry matches the keys and state.
- `source-invalid` and `locale-invalid` in Translate carry `details.issues`. A `locale-invalid`
  reply can include scaffold issues alongside the issues that blocked the locale.
  `inspection-failed` covers failures such as unreadable English, invalid English JSON, or a
  noncanonical locale filename elsewhere in the directory. Review and Accepted validate English
  before history replay and check for blocking target issues after replay. Either failure returns
  `locale-invalid` with `details.errors`. If the target file can't be read during preflight,
  contains invalid JSON, or has duplicate or conflicting keys, they return `locale-invalid` before
  replay with both `details.errors` and `details.issues`. Other invalid target data, such as a
  number where a string belongs or an empty `? ` marker, can fail during history replay and return
  `error`. A failure to read or parse English in Review or Accepted returns `error`.
- `snapshot-stale` means the supplied snapshot no longer matches or lexmit couldn't reload the
  inputs for a snapshot check before or after planning. List again before saving.
- lexmit returns `git-failed` when a Git command fails, including during a snapshot check (for
  example, if the repository's `.git` directory is removed between listing and saving). The reply
  includes `details.args` and `details.status` (a number or `null`). A file read failure while
  hashing a list snapshot or during the final check before replacing the file returns `error`. A
  file read failure during a save's earlier snapshot checks, before or after planning, returns
  `snapshot-stale`.
- History errors use `baseline-missing`, `baseline-not-ancestor`, `baseline-not-first-parent`,
  `history-incomplete`, `legacy-grafts`, `revision-missing`, or `config-not-committed`.
- `error` covers other failures, including config, filesystem, and some replay errors.

## Snapshots and writes

Use the snapshot from a list or successful save for the same locale. The snapshot is an opaque
digest of the HEAD revision ID and the bytes of the config, English, and target locale. If `HEAD`
has no commit, its contribution is empty. The server takes the snapshot before reading list entries,
so a change during listing can make the snapshot stale before the next save.

The server compares the supplied snapshot before planning a save and rechecks it if planning throws
an exception. If the plan needs no write, the save returns the supplied snapshot without another
check. For a write, the server compares the snapshot again after planning, then checks the inputs
immediately before the atomic file replacement. If the destination already contains the planned
bytes, the writer can report success without that final check or a rename. The resulting snapshot
uses the last checked `HEAD`, config, and English, plus the planned target bytes.

Concurrent writers can still race between the last check and the rename. A filesystem or config
failure during the final check can produce a reply with code `error`. A save updates the locale in
the worktree. Stage and commit it separately to record the decision in [Git history](ownership.md).
