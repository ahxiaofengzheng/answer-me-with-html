# Design: Project-Scoped `.answer-me-with-html` Session Folders & Switchable Storage

## 1. Intent and Why

Today, `answer-me-with-html` saves all generated pages into a single global flat directory (`~/.answer-me-with-html/pages/`) named `<ascii-slug-24>-YYYYMMDD-HHMMSS.html` (falling back to `page-YYYYMMDD-HHMMSS.html` whenever a draft title contains only non-ASCII characters). As usage spans multiple repositories and multi-turn conversations, this makes finding related HTML pages difficult and separates design artifacts from the projects they belong to.

This change introduces **project-local, session-grouped, English-named HTML storage** (`<projectRoot>/.answer-me-with-html/<YYYY-MM-DD-topic>/<01-name>.html`) with automatic `.gitignore` protection, while preserving the classic global flat `pages/` mode behind a `config` switch (`storage: 'workspace' | 'global'`) and keeping the shared feedback Broker global so cross-workspace harness routing keeps working seamlessly.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Project-local storage by default (`storage = 'workspace'`)**: Store rendered HTML inside `<projectRoot>/.answer-me-with-html/<YYYY-MM-DD-topic>/<NN>-<english-slug>.html`, falling back cleanly to `~/.answer-me-with-html/pages/` when running outside a project (e.g. `~`, `/`, `C:\`, system dirs) or on read-only paths.
- **Session grouping**: Multiple `am_render` calls within one MCP session (or explicitly matching `session`) land sequentially inside the same `<YYYY-MM-DD-topic>/` subfolder (`01-...`, `02-...`, ...).
- **Pure English, readable names**: Enforce ASCII-safe English slugs (`[a-z0-9-]+`) without mandatory 14-digit timestamps in workspace mode, and guide Agents to supply short English `session` and `file` names even when writing Chinese drafts.
- **Zero Git pollution**: Automatically create `<projectRoot>/.answer-me-with-html/.gitignore` (`*\n`) using exclusive creation (`wx`), never overwriting user edits.
- **Config toggle**: Add `storage` (`workspace` | `global`) in `src/config.js` so users can switch between workspace session mode and classic global flat mode (`am config set storage global|workspace`).
- **Backwards-compatible test & `AM_HOME` isolation**: Keep tests and custom `AM_HOME` setups completely isolated (never writing into repo working trees unless `storage` is explicitly set or no `AM_HOME` override is present).

### Non-Goals
- Merging or relocating the shared Broker daemon (`~/.answer-me-with-html/broker/`) or global theme/video/cache directories into per-project folders.
- Supporting arbitrary external paths outside both `<workspaceRoot>/.answer-me-with-html/` and global `pages/` without explicitly moving/configuring them.
- Synchronizing session folders over git across machines (`mcp-state` remains local per machine).

### Anti-Goals
- Storing `.lock`, IPC sockets, or `mcp-state/*.json` inside `<projectRoot>/.answer-me-with-html/` (keep project folders visually clean with only `.gitignore` and `<session>/<page>.html`).
- Using symlinks from `<projectRoot>/.answer-me-with-html` to global `pages/` (Windows non-admin `EPERM` on `symlinkSync`).
- Deleting project `.answer-me-with-html/` files during global 30-day `am clean`.

---

## 3. Approaches Considered

### Approach 1 (Selected): Dual-Mode Config + Scoped Relative `pageId` & `tokenScope`
- Keep `<projectRoot>/.answer-me-with-html/<session>/<NN>-<slug>.html` clean on disk with no random hash suffixes.
- Support both classic flat `pageId` (`foo-20261220-120000`) and 1-level session-scoped `pageId` (`2026-12-20-dsh-broker/01-architecture`).
- Key `mcp-state` for workspace-scoped pages by `sha256(resolve(filePath))` inside `~/.answer-me-with-html/mcp-state/` so `RepoA/.../01-overview.html` and `RepoB/.../01-overview.html` never collide.
- Scope Broker `pageToken` by `pagesDir` when `pagesDir !== <home>/pages` so identical `fileName`s (`01-overview.html`) across sessions/projects never overwrite each other in `Broker.pages`, while keeping URL paths single-segment (`/p/<token>/<01-overview.html>`) and `liveStreams` unchanged.
- **Pros:** Cleanest directory layout & filenames, zero cross-project state or HTTP collisions, zero URL parsing regressions.
- **Tradeoffs:** Updates span `config.js`, `page-io.js`, `mcp-state.js`, `mcp-broker.js`, `mcp.js`, `cli.js`, and `housekeeping.js`.

### Approach 2 (Not Selected): Filename Short-Hash Suffixes Only
- Keep flat `normalizePageId` unchanged by appending 4-char random hashes (`01-architecture-a3f1.html`) inside `<session>/`.
- **Why rejected:** Adds noise to human-facing filenames and leaves `am_list_pages` / `mcp-state` fragile without recursive scanning anyway.

### Approach 3 (Not Selected): Global Storage + Workspace Symlinks
- **Why rejected:** Fails with `EPERM` on standard Windows environments.

---

## 4. Detailed Design

### 4.1 Configuration & Mode Precedence (`src/config.js`)
Add `CONFIG_KEYS.storage`:
```js
storage: {
  type: 'enum',
  choices: ['workspace', 'global'],
  default: 'workspace',
  label: 'Page storage layout (workspace: <project>/.answer-me-with-html/<session>/; global: ~/.answer-me-with-html/pages)',
}
```
Add `resolveStorageMode(env = process.env, config)`:
1. If `config.values.pages_dir` has a non-empty value -> return `'global'` (explicit custom folder wins, preserving existing `pages_dir` semantics).
2. If `Object.hasOwn(config.stored, 'storage')` -> return `config.values.storage` (`'workspace'` or `'global'`).
3. If `env.AM_HOME && String(env.AM_HOME).trim()` -> return `'global'` (preserves isolated `AM_HOME` environments and existing test suites unless `am config set storage workspace` was explicitly saved in that `AM_HOME`).
4. Otherwise -> return `'workspace'`.

*(Author Call: checking `Object.hasOwn(config.stored, 'storage')` before `env.AM_HOME` guarantees existing isolated `AM_HOME` tests stay untouched in `global` mode while tests or users who run `am config set storage workspace` inside a custom `AM_HOME` can test/use workspace storage cleanly.)*

### 4.2 Workspace Root Resolution (`src/page-io.js` / `src/mcp.js`)
`resolveWorkspaceRoot({ projectDir, draftPath, mcpRoots, cwd, env } = {})`:
1. Determine candidate start directories in priority order (`projectDir` is marked explicit; `draftPath`, `mcpRoots`, `cwd` are auto-detected):
   - Explicit `projectDir` (from `am_render` `project_dir` arg, CLI `--workspace`, or explicit option, resolved against `cwd`).
   - `dirname(resolve(cwd, draftPath))` if `draftPath` was supplied.
   - First `file://` root from MCP `listRoots` (queried once on `oninitialized` or lazily on first `am_render` if `clientCaps?.roots` is advertised, with a short `500ms` timeout and failure-safe catch), matching `cwd` if `cwd` falls inside one of the roots.
   - Process `cwd`.
2. Candidate validation helper excludes filesystem/home/Desktop/Downloads/temp/system roots as described in step 3 below.
3. **Lookup precedence & isolation (User Decision C — Git repo or explicit `project_dir` only):**
   - Excluded bare roots (never valid as a workspace parent when resolving `.answer-me-with-html`): filesystem root (`/` or `C:\`), `resolve(homedir())`, `resolve(join(homedir(), 'Desktop'))`, `resolve(join(homedir(), 'Downloads'))`, `resolve(amHome(env))`, `resolve(tempHome(env))`, `resolve(tmpdir())`, `process.env.SystemRoot`, `/usr`, `/etc`, `/Windows`.
   - For auto-detected candidates (`dirname(draftPath)` -> MCP `roots` -> `cwd`): walk upward looking for `.git` (directory or file), stopping strictly before `homedir()` and before any excluded bare root. Return the `.git` parent directory if found and not excluded; otherwise continue to the next candidate or return `null` (falling back to global `pages/`). Casual Desktop/Downloads/temp directories without `.git` never receive `.answer-me-with-html/` folders, and existing isolated `test/data-home.test.js` runs (`cwd` inside `tmpdir`, no `AM_HOME`, no `.git`) continue writing to `~/.answer-me-with-html/pages/`.
   - For explicit `projectDir`: if it walks up to a `.git` root (before `homedir()` / excluded roots), return that `.git` root; otherwise, if `resolve(projectDir)` exists as a directory and is not one of the excluded bare roots, return `resolve(projectDir)`. If missing/excluded, return `null` (fallback to global).

#### Global Workspace Index (`<amHome>/workspaces.json`)
To support cross-workspace lookup after MCP restarts, desktop spawns at `~`, `am_list_pages`, and `am serve` across projects (User Decision B & E):
- Maintain `<amHome>/workspaces.json` (`{ version: 1, workspaces: [{ root, key, name, lastUsedAt }] }`) where `key = sha256(resolve(root)).slice(0, 12)`.
- Register/bump `workspaceRoot` whenever a workspace session page is rendered, patched, or opened (`writeFile` atomically with `0o600`, pruned cleanly to the most recent 50 existing directories).

#### Workspace Directory & `.gitignore` Initialization
When `workspaceRoot` is resolved, workspace storage base is `workspacePagesRoot = join(workspaceRoot, '.answer-me-with-html')`:
- Create `workspacePagesRoot` (`mkdirSync(..., { recursive: true })`).
- Create `join(workspacePagesRoot, '.gitignore')` with content `'*\n'` using `{ flag: 'wx' }` (ignoring `EEXIST`; if `EACCES`/`EPERM`/`EROFS`, return fallback notice and fall back to global `pagesDir` / `checkedTempHome`).

### 4.3 Session Folder & Full-English Numbered Naming (`src/page-io.js` + `src/mcp.js`)

1. **Pure English Slug (`englishSlug(text, maxLen = 40, fallback = 'page')`):**
   - Lowercase, replace non-`[A-Za-z0-9]+` runs with `-`, trim leading/trailing `-`, truncate at word boundary up to `maxLen` (`40`), fallback to `fallback` (`'session'` for session names, `'page'` for file names) if empty.
2. **Session Folder Name (`<YYYY-MM-DD>-<session-slug>`):**
   - Prefix is local date `YYYY-MM-DD` (`yyyy-mm-dd`).
   - If `explicitSession` (`args.session` / frontmatter `session` / CLI `--session`) is provided:
     - Strip any accidental path separators; if it already starts with `/^\d{4}-\d{2}-\d{2}-/`, preserve normalized slug form; else construct `${date}-${englishSlug(explicitSession, 40, 'session')}`.
     - Reuse that folder cleanly across turns/processes when explicitly named, **and update `boundSessionByWorkspace.set(workspaceRoot, sessionDir)`** *(Author Call: subsequent `am_render` calls without `session` stay inside the explicitly started topic folder until another `session` is given)*.
   - If no `explicitSession` is provided:
     - Look up `boundSessionByWorkspace.get(workspaceRoot)` inside the current `am-mcp` instance.
     - If already bound for this `workspaceRoot` in this MCP session, reuse the exact bound folder!
     - Otherwise derive base `${date}-${englishSlug(topicCandidate, 40, 'session')}`; if `topicCandidate` produced only `'session'` (e.g. untitled/non-ASCII draft with no `session`/`file`) and that directory already exists on disk with `.html` files from an earlier session, pick `${date}-session-2`, `-3`, ... via `unusedDirPath` so unrelated Chinese-only sessions never mix accidentally, then store in `boundSessionByWorkspace`.
   - Note for CLI `am render`: one-shot CLI uses `--session <name>` if passed, else `${date}-${englishSlug(topicCandidate, 40, 'session')}` (creates `<workspaceRoot>/.answer-me-with-html/<sessionDir>/` and numbers inside it).
3. **File Naming (`<NN>-<english-slug>.html`):**
   - Scan existing regular `.html` files directly inside `sessionDir`: parse leading `^(\d{2,})-` prefixes, `nextNum = max + 1` (starting at `1`), formatted `String(nextNum).padStart(2, '0')` (`01`, `02`, ..., `10`, `11`).
   - Stem comes from `args.file` -> frontmatter `file:` -> `result.meta.title` -> `'page'`, passed through `englishSlug(stem, 40, 'page')`.
   - Full file path: `unusedPagePath(join(sessionDir, `${seq}-${fileSlug}.html`))`.
   - **`replace` / `--replace` preserves slot & identity in place (User Decision D):** when replacing an existing workspace page (`replace` in `am_render` or `--replace` in `am render`), overwrite the resolved target file (`savedFilePath`) **in place** (`savePage(..., { inPlace: true })`) rather than minting a new `02-` filename and deleting `01-`. This preserves its `<NN>-` sequence slot, `pageId`, Broker link/token, live SSE stream, and saved `mcp-state` comments/decisions.
   - **Fix `args.replace` scoped-ID routing (`src/mcp.js`):** pass `{ page: args.replace }` only when `args.replace` looks like a path (`.html` suffix, leading `./`/`../`/`/`/`~`, drive letter `^[A-Za-z]:`, or `\` backslash); pass `{ page_id: args.replace }` when it is a scoped (`<session>/<stem>`) or flat ID.

### 4.4 Scoped `pageId`, `pageToken`, Broker, & `mcp-state` (`src/mcp-state.js`, `src/mcp-broker.js`, `src/mcp.js`)

1. **`pageId` Grammar (`normalizePageId` & `pageIdFromFile`):**
   - `normalizePageId(raw)` accepts:
     - Classic single-segment global ID: `^[A-Za-z0-9][A-Za-z0-9._-]*$` (unchanged).
     - Scoped session ID (exact 1 `/`, normalized backslash `\` -> `/`): `^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$`.
     - Rejects `..`, empty segments, leading `.`, >1 `/`, non-ASCII, or control chars.
   - `pageIdFromPath(filePath, { workspacePagesRoot } = {})`:
     - If `workspacePagesRoot` is given and `filePath` is strictly 2 levels deep inside it (`<sessionDir>/<fileName>.html`), returns `${sessionDir}/${basename(fileName, '.html')}` (e.g. `2026-12-20-dsh-broker/01-architecture`).
     - Otherwise falls back to classic `basename(filePath, '.html')`.

2. **Broker `tokenScope` & `isDirectPageFile` (`src/mcp-broker.js`):**
   - On `register_page`: `resolvedPagesDir` continues to be the immediate folder holding the `.html` file (`dirname(filePath)`, which for workspace mode is `<workspaceRoot>/.answer-me-with-html/<sessionDir>`). `isDirectPageFile` and `liveStreams` stay single-level within that folder!
   - Compute `tokenScope` & `isWorkspace`:
     - If `resolvedPagesDir === join(resolvedHome, 'pages')`: `tokenScope = 'pages'` and `token = pageToken(secret, 'pages', fileName)` (100% compatible with existing Broker tests).
     - Otherwise: compute `dirHash = createHash('sha256').update(resolvedPagesDir).digest('hex').slice(0, 12)`. If the caller passes `workspaceRoot` (registered workspace page), set `tokenScope = `pages:ws:${dirHash}``; for other custom directories (`pages_dir`), set `tokenScope = `pages:${dirHash}``. Both keep `token = pageToken(secret, tokenScope, fileName)`.
   - `pageRecord` stores `{ pageId, fileName, filePath, pagesDir: resolvedPagesDir, workspaceRoot, tokenScope, stateKey: stateKeyForPage(normalizedId, resolvedFilePath, { workspace: Boolean(workspaceRoot) }), originSessionId, originLabel }`.
   - `/r/` and `/m/` validate `tokenMatches(secret, pageRecord.tokenScope, file, token)` instead of hardcoded `'pages'`.
   - Passing `workspaceRoot` (or detecting scoped `<session>/<stem>`) in Broker `register_page` keeps custom global `pages_dir` completely compatible without requiring `mcp-broker.js` to read `config.json`.

3. **Collision-Free `mcp-state` (`src/mcp-state.js`):**
   - `stateKeyForPage(pageId, filePath, { workspace } = {})` *(Author Call: preserve custom `pages_dir` state keys)*:
     - When `pageId.includes('/')` or `workspace === true`: compute deterministic safe filename key `ws-${sha256(resolve(filePath)).slice(0, 24)}`! *(Note: `filePath` is stable across `patch`, `replace` in place, session restarts, and Broker `PUT /r/`, completely isolating `RepoA` vs `RepoB` even if both use `2026-12-20-setup/01-overview.html`!)*
     - For flat global `pageId` (including custom `pages_dir`): keep exact `<pageId>` (`mcpStatePath(dir, pageId)`).
   - `readMcpState(pageId, env, { filePath, workspace } = {})` and `writeMcpState(pageId, nextState, env, { filePath, workspace } = {})` pass `{ filePath, workspace }` whenever known so Broker (`GET /p/`, `PUT /r/`), `am_render` (`render`/`patch`/`open`), `am_app_get_page`, and `am_app_save_state` all read/write the exact same state record!

4. **Lookup, Disambiguation & Listing (`src/mcp-state.js`, `src/mcp.js`, User Decision B):**
   - `managedPageFolders(env, config, { workspaceRoot, includeIndexed = true } = {})`: returns global `pagesDir(env, config)` + `checkedTempHome/pages`, plus active `workspacePagesRoot` first and any registered workspace roots from `<amHome>/workspaces.json` (ordered by `lastUsedAt` desc, deduplicated).
   - `listManagedPages(env, config, limit = 50, { workspaceRoot } = {})`:
     - Scans each workspace's `.answer-me-with-html/` recursively up to **1 session subfolder deep** (`<sessionDir>/<file>.html`, validating `lstatSync(sub).isDirectory()` and `lstatSync(file).isFile()` so symlinks are skipped), producing `{ pageId: "<sessionDir>/<stem>", session: sessionDir, workspaceRoot, workspaceName: basename(workspaceRoot), scope: 'workspace', mtimeMs, filePath, fileName }`.
     - Also scans global `pagesDir` & `tempHome/pages` (`scope: 'global'`), deduplicates by `resolve(filePath)`, and sorts newest `mtimeMs` first.
     - Exposes `workspaceName` / `filePath` cleanly in `am_list_pages` and `am_app_list_pages` so duplicate `<session>/<name>` titles from multiple repos are visually distinct to users and Agents.
   - `findPageById(rawId, env, config, { workspaceRoot } = {})` and `resolveExplicitPage({ page, page_id }, env, config, cwd, { workspaceRoot } = {})`:
     - When `page_id` contains `'/'`: searches active `workspaceRoot` first, then `<amHome>/workspaces.json` ordered by most recently used (`lastUsedAt` desc), validating `inside(wsPagesRoot, candidate)` and non-symlink `lstatSync().isFile()`. If identical `<session>/<stem>` exists in two repos, most recently active workspace wins unless full `page` path is provided.
     - When `page` path is given: accepts regular non-symlink `.html` files directly inside global `pages` / `tempHome/pages`, 1-level `<session>/<file>.html` inside active/indexed `workspacePagesRoot` (including newly opened external repos whose `.answer-me-with-html/` parent matches a valid non-excluded workspace!).
     - Note on cross-repo `am_wait_reply` / `am_get_feedback` / `am_app_*`: because workspace renders register `workspaceRoot` in `workspaces.json` and pass `filePath`/`workspaceRoot` into Broker `register_page`, all follow-up MCP and Viewer tools (`am_app_get_page`, `am_app_save_state`, `am_app_open_browser`, `am_wait_reply`, `am_get_feedback`) resolve pages from any workspace even if `am-mcp` started in `~` or restarted.

### 4.5 Housekeeping, `am serve`, & CLI (`src/housekeeping.js`, `src/serve.js`, `src/serve-core.js`, `src/cli.js`)
- **`am usage` & `am clean` (`src/housekeeping.js`):** continue scanning and cleaning global `~/.answer-me-with-html/{pages,videos,cache}` only. Project `<workspaceRoot>/.answer-me-with-html/` folders are **not** included in global `am clean` (they hold engineering artifacts per project).
- **`am serve` capability expansion (User Decision E):**
  - Preserve existing 4-segment global/video capability URLs (`/p/<token>/<file>`, `/v/<token>/<file>`, `/e/<token>/<file>`, `/r/<token>/<file>`) unchanged.
  - Add `--workspace <dir>` explicit project root option to `am serve`; even without `--workspace`, `am serve` also serves workspace pages for the current git repo (`cwd`) and workspaces registered in `<amHome>/workspaces.json` (read on demand so running servers immediately recognize newly rendered projects without restart).
  - Workspace HTTP routes use 6 segments while keeping full capability-token security (tokens checked BEFORE disk resolution, `sec-fetch-dest` / `Origin: null` / `hostAllowed` preserved):
    - `GET /wp/<token>/<wsKey>/<session>/<file>` (serves rendered workspace page with `withLiveReload` pointing to `/we/...` & `/wr/...`)
    - `GET /we/<token>/<wsKey>/<session>/<file>` (live reload SSE stream via `liveStreams` keyed cleanly by `{ dirKey, filePath }`)
    - `PUT /wr/<token>/<wsKey>/<session>/<file>` (reply state autosave keyed by token with version guard)
  - Token scope uses `pageToken(secret, `ws:${wsKey}/${session}`, file)`, where `wsKey` is the 12-hex hash of resolved `workspaceRoot`.
  - `serveLink(home, file, pages, { workspaceRoot })` prints `  link: ...` for workspace session pages just like global pages when `am serve` is running.
- **`cmdRender` & `cmdPatch` (`src/cli.js`):**
  - Support `--session <name>`, `--file <name>`, and `--workspace <dir>` optional flags alongside `-o <out>` (`-o` still overrides storage/session layout verbatim).
  - Pass `codeDir: workspaceRoot ?? cwd` *(Author Call)* into `renderDoc` and `patchHtmlPage` (same in `src/mcp.js` `am_render` / `am_patch`) so `src=` code embeds and `path:line` verification resolve against the resolved project root even when `am-mcp` launched outside the repo!

### 4.6 MCP Schema, Instructions & `SKILL.md` (`src/mcp.js`, `skills/answer-me-with-html/SKILL.md`, `references/settings.md`)
- Add optional args to `am_render`:
  - `session`: `'Optional short English session/topic folder name (e.g. "dsh-broker") for workspace mode; defaults to reusing the active session folder.'`
  - `file`: `'Optional short English file stem (e.g. "architecture") for workspace mode (saved as <NN>-<file>.html).'`
  - `project_dir`: `'Optional workspace/project root directory when the host launched the MCP server outside the active repository.'`
- Add optional `project_dir` arg to `am_list_pages` as well (optional convenience filter alongside global workspace index), and allow `am_wait_reply` / `am_get_feedback` to resolve across indexed workspaces automatically.
- Update `SERVER_INSTRUCTIONS` and `SKILL.md` to instruct Agents:
  - Always pass concise English `session` (once or per topic) and `file` slugs on `am_render` (even when `draft` is in Chinese), plus `project_dir` if the MCP server was launched outside the repo!
  - Document `am config set storage workspace|global`, `am serve --workspace <dir>`, and `--session` / `--file` in `SKILL.md` / `references/settings.md`.

---

## 5. Testing & Verification Strategy

1. **`test/config.test.js`:** Update default keys check (`storage: 'workspace'`), verify `setConfig('storage', 'global' | 'workspace')`, invalid choice `ConfigError`, and `resolveStorageMode` precedence (`pages_dir` > explicit `storage` > `AM_HOME` implicit global > default `workspace`).
2. **`test/page-io.test.js` / `test/cli.test.js` / `test/data-home.test.js`:** Verify `resolveWorkspaceRoot` (`.git` upward search, home/Desktop/Downloads/system/temp boundary exclusion, non-git directories returning `null`, explicit `projectDir` behavior), `.gitignore` creation without overwriting custom user `.gitignore`, pure English `englishSlug`, sequential numbering (`01-...`, `02-...`, reusing existing session folder vs `session-2` disambiguation), `--replace` in-place overwrite preserving filename/slot, `codeDir` following `workspaceRoot`, and `cli render` in both `workspace` and `global` modes.
3. **`test/mcp.test.js`, `test/broker.test.js`, & `test/serve.test.js`:**
   - Multi-turn MCP session grouping (`am_render` x2 -> `01-arch.html` & `02-verify.html` in the same `<YYYY-MM-DD-topic>/`), explicit `session` updating active binding, `project_dir` / MCP `roots` anchor, `replace` with scoped `page_id` containing `/` overwriting slot in place, `patch` preserving state in `mcp-state`, `workspaces.json` cross-repo lookup & most-recent collision priority after MCP restart, `am_list_pages` returning workspace + global pages with repo disambiguation, `am_wait_reply` & `am_get_feedback` consuming scoped `pageId`.
   - Two separate workspaces both rendering `2026-12-20-setup/01-overview.html` into the same shared Broker -> distinct HTTP tokens, distinct live watchers, isolated `mcp-state` (`PUT /r/` & `GET /p/`), while custom `pages_dir` state keys remain unchanged.
   - `am serve` serving workspace capability routes (`/wp/`, `/we/`, `/wr/`) with `--workspace` and via `workspaces.json`, invalid token 404 checks, and live reload + state autosave.
   - Zero regression on existing `AM_HOME` tests and `housekeeping.test.js` (workspace files untouched by global `am clean`).
4. **Full rebuild & full verification:** `npm run build`, `npm test`, and `AM_E2E=1 node --test test/reply-browser.test.js`.
