# Workspace Session Folders & Switchable Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store rendered HTML pages inside `<projectRoot>/.answer-me-with-html/<YYYY-MM-DD-topic>/<NN>-<name>.html` by default with auto-`.gitignore`, global `config` switching (`workspace` vs `global`), shared Broker/`mcp-state` cross-repo isolation, and `am serve` capability routing.

**Architecture:** Extract workspace discovery, `.gitignore` initialization, and the `<amHome>/workspaces.json` global registry into a dedicated `src/workspaces.js` helper module, then layer pure-English session/sequence naming (`src/page-io.js`), scoped `pageId` & `ws-<sha256>` state isolation (`src/mcp-state.js`), `tokenScope` isolation (`src/mcp-broker.js`), and capability-protected `/wp/`, `/we/`, `/wr/` routes (`src/serve.js`, `src/serve-core.js`). Existing global flat `pages/` mode, `AM_HOME` isolation, custom `pages_dir`, and `am clean` semantics remain intact.

**Tech Stack:** Node.js ESM (`>=20`, `node:test`), `node:crypto` (SHA-256 / HMAC-SHA256), `node:fs`, `node:http`, `@modelcontextprotocol/sdk`, Zod, esbuild (`scripts/build.mjs`).

**Spec:** [docs/superpowers/specs/2026-12-20-workspace-session-pages-design.md](file:///d:/wz/answer-me-with-html/docs/superpowers/specs/2026-12-20-workspace-session-pages-design.md)

## Global Constraints

- **Default config key:** `storage` enum `['workspace', 'global']`, default `'workspace'`. Mode precedence: non-empty `pages_dir` → explicit `Object.hasOwn(config.stored, 'storage')` → non-empty `env.AM_HOME` (`'global'`) → `'workspace'`.
- **Workspace root boundary:** Excluded bare roots (`/` / `C:\`, `homedir()`, `Desktop`, `Downloads`, `amHome`, `tempHome`, `tmpdir()`, `SystemRoot`, `/usr`, `/etc`, `/Windows`) are never valid `.answer-me-with-html` parents. Auto-detected candidates (`draftPath`, MCP `roots`, `cwd`) require finding `.git` upward strictly before `homedir()` and excluded roots; explicit `project_dir` / `--workspace` walks up for `.git` or uses `resolve(projectDir)` if it is an existing non-excluded directory.
- **Full-English disk naming:** `<YYYY-MM-DD>-<english-slug>` session folders and `<NN>-<english-slug>.html` files (`maxLen = 40`, `[a-z0-9-]+`, fallback `'session'` / `'page'`), zero random hashes in filenames, zero symlinks, and automatic `<workspaceRoot>/.answer-me-with-html/.gitignore` (`*\n`) created with flag `'wx'`.
- **Zero lock/state/housekeeping pollution inside repos:** Only `.gitignore` and `<session>/<NN>-<name>.html` live inside `<workspaceRoot>/.answer-me-with-html/`. Global `am usage` and `am clean` never delete project `.answer-me-with-html/` files.
- **Collision-free Broker, state, and `am serve` security:** Scoped `pageId` allows exact one `/` (`<session>/<stem>`); `stateKeyForPage` hashes `resolve(filePath)` only when workspace-scoped while keeping flat/custom `pages_dir` keys unchanged; Broker and `am serve` verify HMAC capability tokens BEFORE reading disk and ignore symlinks.
- **Shell & bundles:** Every CLI/MCP behavior change requires `npm run build` to refresh `skills/answer-me-with-html/scripts/{am.mjs,am-mcp.mjs}`, and Windows PowerShell commands avoid `&&`/`||` chaining (`BypassSandbox: false` for build/tests, `BypassSandbox: true` only for git/Chrome E2E).

## Review Focus

1. **Duplicate `<session>/<name>` across two repositories opened simultaneously in the Antigravity viewer or shared Broker:** Verify clicking Save/Open in Repo A's viewer or updating Repo B does not overwrite Repo A's `mcp-state` or route Broker feedback to the wrong workspace (`Task 3` & `Task 4`).
2. **Symlinked `.answer-me-with-html`, symlinked `<session>` dirs, or symlinked `.html` files inside a workspace or passed via `page` / `--replace` / `/wp/`:** Verify `listManagedPages`, `findPageById`, `resolveExplicitPage`, `pagePath`, and `am serve` skip/reject symlinks instead of reading outside the repo (`Task 2`, `Task 3`, `Task 5`).
3. **Custom `pages_dir` with `storage = 'workspace'` or `am config set storage global` combined with `--session` / `session`:** Verify `resolveStorageMode` forces `'global'`, flat classic `<slug>-YYYYMMDD-HHMMSS.html` naming is used, and `mcp-state` keys remain `<pageId>` (not hashed `ws-...`) (`Task 1`, `Task 2`, `Task 3`).
4. **Scoped `--replace 2026-12-20-topic/01-arch` (or `am_render({ replace: '2026-12-20-topic/01-arch', ... })`) with pre-existing `mcp-state` comments:** Verify `args.replace` routes as `page_id` instead of throwing ENOENT as a path, overwrites `01-arch.html` in place without minting `02-`, and keeps existing `mcp-state` when content re-renders cleanly (`Task 4`, `Task 5`).
5. **Running `am render` from `~`, `~/Desktop`, `~/Downloads`, or `tmpdir()` (no `.git`, no `AM_HOME`):** Verify `.answer-me-with-html/` is NOT created in those folders, global `pages/` is used instead, and `test/data-home.test.js` passes unchanged (`Task 1`, `Task 2`).

---

### Task 1: Storage Config Switch & Global Workspace Registry (`src/config.js`, `src/workspaces.js`)

**Files:**
- Modify: `src/config.js:1-143`
- Create: `src/workspaces.js`
- Test: `test/config.test.js`, `test/workspaces.test.js`

**Interfaces:**
- Consumes: `amHome(env)` from `src/config.js`; `tempHome()` from `src/home.js`.
- Produces:
  - `CONFIG_KEYS.storage` (`{ type: 'enum', choices: ['workspace', 'global'], default: 'workspace', label }`) in `src/config.js`.
  - `resolveStorageMode(env = process.env, config)` -> `'workspace' | 'global'` in `src/config.js`.
  - `isExcludedWorkspaceRoot(dir, env = process.env)` -> `boolean` in `src/workspaces.js`.
  - `resolveWorkspaceRoot({ projectDir, draftPath, mcpRoots, cwd = process.cwd(), env = process.env } = {})` -> `string | null` in `src/workspaces.js`.
  - `ensureWorkspacePagesDir(workspaceRoot)` -> `{ ok: boolean, workspacePagesRoot: string, error?: string, denied?: boolean }` in `src/workspaces.js`.
  - `workspaceKey(workspaceRoot)` -> `string` (12-char lowercase hex sha256) in `src/workspaces.js`.
  - `workspaceIndexPath(env = process.env)` -> `string` (`join(amHome(env), 'workspaces.json')`) in `src/workspaces.js`.
  - `readWorkspaceIndex(env = process.env)` -> `Array<{ root: string, key: string, name: string, lastUsedAt: number }>` in `src/workspaces.js`.
  - `registerWorkspace(workspaceRoot, env = process.env)` -> `boolean` in `src/workspaces.js`.
  - `workspaceForKey(key, env = process.env, extraRoots = [])` -> `string | null` in `src/workspaces.js`.
  - `workspaceRootFromPagePath(filePath, env = process.env)` -> `{ workspaceRoot: string, workspacePagesRoot: string, session: string, fileName: string } | null` in `src/workspaces.js`.

- [ ] **Step 1: Write failing config tests for `storage` and `resolveStorageMode` in `test/config.test.js`**
  Update exact default config object assertions in `test/config.test.js` (lines `22`, `63`, `77`) to include `storage: 'workspace'`, and add tests:
  - `setConfig('storage', 'global', env)` / `setConfig('storage', 'workspace', env)` and invalid choice throws `ConfigError`.
  - `resolveStorageMode`: returns `'global'` when `AM_HOME` is set implicitly; returns `'workspace'` when `setConfig('storage', 'workspace', env)` is saved in `config.stored`; returns `'global'` when `pages_dir` is non-empty even if `storage: 'workspace'`; returns `'workspace'` when neither `AM_HOME` nor `pages_dir` nor explicit `storage` is set.

- [ ] **Step 2: Create `test/workspaces.test.js` with failing tests for workspace resolution, `.gitignore`, and `workspaces.json`**
  Cover:
  - `resolveWorkspaceRoot` finds `.git` upward from nested `src/` subdir (`projectDir` unset, `cwd` = nested subdir).
  - Non-`.git` directory inside `tmpdir()`, `homedir()`, `Desktop`, `Downloads`, or filesystem root returns `null`.
  - `.git` inside `homedir()` itself is NOT matched when walking up from a child directory without `.git` (stops before `homedir()`).
  - Explicit `projectDir` walks up to `.git` if inside a repo, OR uses non-excluded existing directory if no `.git`, OR returns `null` if non-existent / excluded bare root (`homedir()`, `Desktop`, `Downloads`, `tempHome()`, `tmpdir()`).
  - Candidate priority: `projectDir` > `dirname(draftPath)` > `mcpRoots` (preferring root enclosing `cwd`) > `cwd`.
  - `ensureWorkspacePagesDir` creates `.answer-me-with-html/.gitignore` (`*\n`) with `'wx'` and does NOT overwrite an existing custom `.gitignore`.
  - `registerWorkspace` + `readWorkspaceIndex` dedupes by resolved path, sorts newest `lastUsedAt` first, prunes missing directories, caps at 50 entries, writes atomically with `0o600`, and `workspaceForKey` resolves indexed + `extraRoots` keys.
  - `workspaceRootFromPagePath` matches `<root>/.answer-me-with-html/<session>/<file>.html`, rejects symlinks / excluded roots / wrong depth (root or 3+ deep).

- [ ] **Step 3: Run tests to confirm RED**
  Run: `node --test test/config.test.js test/workspaces.test.js`
  Expected: FAIL (`resolveStorageMode` and `src/workspaces.js` missing).

- [ ] **Step 4: Implement `CONFIG_KEYS.storage` & `resolveStorageMode` in `src/config.js` and build `src/workspaces.js`**
  - In `src/config.js`: add `storage` enum after `pages_dir` and export `resolveStorageMode(env = process.env, config = readConfig(env))`.
  - In `src/workspaces.js`:
    - `isExcludedWorkspaceRoot`: normalize with `resolve()`; on Windows compare case-insensitively (`toLowerCase()`) against `parse(p).root`, `homedir()`, `join(homedir(), 'Desktop')`, `join(homedir(), 'Downloads')`, `amHome(env)`, `tempHome()`, `tmpdir()`, `env.SystemRoot`, `'/usr'`, `'/etc'`, `'C:\\Windows'`.
    - `resolveWorkspaceRoot`: convert `file://` URIs in `mcpRoots` via `fileURLToPath`; reject symlinked `.answer-me-with-html` or excluded roots. Walk up using `dirname()` until parent === current, `isExcludedWorkspaceRoot(cur)`, or `cur === resolvedHome`.
    - `registerWorkspace`: only register when `!isExcludedWorkspaceRoot(root)` and `.answer-me-with-html` exists (not symlink) and `env.AM_NO_WORKSPACE_INDEX !== '1'`; write atomically (`writeFileSync` `0o600` tmp + `renameSync`).
    - `workspaceRootFromPagePath`: walk up 2 levels from `<file>` (`<session>` -> `.answer-me-with-html` -> `<root>`), check `basename(parent) === '.answer-me-with-html'`, non-symlink dir checks when existing, `!isExcludedWorkspaceRoot(root)`.

- [ ] **Step 5: Run tests to confirm GREEN**
  Run: `node --test test/config.test.js test/workspaces.test.js`
  Expected: PASS (all cases).

- [ ] **Step 6: Commit Task 1**
  Run separately (`BypassSandbox: true`):
  `git add src/config.js src/workspaces.js test/config.test.js test/workspaces.test.js`
  `git commit -m "feat(workspace): add storage config switch and workspace index"`

---

### Task 2: English Session Folders, Sequential File Naming, In-Place Replace, & Housekeeping (`src/page-io.js`, `src/housekeeping.js`)

**Files:**
- Modify: `src/page-io.js:1-309`
- Modify: `src/housekeeping.js:1-75` (explicit check only if needed — confirm `usage`/`clean` ignore project folders)
- Test: `test/page-io.test.js`, `test/housekeeping.test.js`

**Interfaces:**
- Consumes: `resolveStorageMode`, `pagesDir` from `src/config.js`; `resolveWorkspaceRoot`, `ensureWorkspacePagesDir`, `workspaceRootFromPagePath`, `registerWorkspace` from `src/workspaces.js`.
- Produces:
  - `englishSlug(raw, maxLen = 40, fallback = 'page')` -> `string` in `src/page-io.js`.
  - `sessionDateStamp(date = new Date())` -> `string` (`YYYY-MM-DD`) in `src/page-io.js`.
  - `resolveSessionDir(workspacePagesRoot, { session, topic, reuseEmptyOrBound, boundSessionDir, date } = {})` -> `{ sessionDir: string, sessionName: string }` in `src/page-io.js`.
  - `nextSequenceNumber(sessionDir)` -> `number` in `src/page-io.js`.
  - `workspaceOutputPath(workspaceRoot, { title, file, session, boundSessionDir, env, fail, date } = {})` -> `{ filePath: string, sessionDir: string, workspacePagesRoot: string } | null` in `src/page-io.js`.
  - Updated `pagePath(given, ctx, pages, { workspaceRoot, allowWorkspace = true } = {})`: accepts global `pages` / `tempHome/pages` OR 2-level non-symlink `.html` under `<workspaceRoot>/.answer-me-with-html/<session>/<file>.html` (or any valid `workspaceRootFromPagePath(resolved, env)`).
  - Updated `patchHtmlPage({ ..., codeDir, cwd })`: uses `codeDir ?? cwd`.

- [ ] **Step 1: Inspect existing `test/page-io.test.js` and `test/housekeeping.test.js` patterns (<100 lines) and write failing tests**
  Add failing tests in `test/page-io.test.js`:
  - `englishSlug`: converts mixed English/Chinese titles (`"DSH 架构 & Broker Design"` -> `'dsh-broker-design'`), respects `maxLen=40` word boundary, returns `'page'` / `'session'` fallback for pure CJK/punctuation (`"中文标题"` -> `'page'`).
  - `resolveSessionDir`: prefixes `YYYY-MM-DD-`, preserves explicit `2026-12-20-custom` date prefix, disambiguates fallback `YYYY-MM-DD-session` -> `YYYY-MM-DD-session-2` when `<date>-session` already holds `.html` files and `topic` produced `'session'`.
  - `workspaceOutputPath`: creates `<repo>/.answer-me-with-html/.gitignore` (`*\n`), numbers sequentially `01-overview.html`, `02-details.html`, `10-summary.html` across calls in same `sessionDir`.
  - `pagePath`: accepts non-symlink 2-level workspace session file; rejects symlinked session dir, symlinked `.html` file, or 3-level nested path.
  Add test in `test/housekeeping.test.js`:
  - Confirm `usage` and `clean(..., { all: true })` leave `<workspaceRoot>/.answer-me-with-html/` files untouched even when aged > 30 days.

- [ ] **Step 2: Run tests to verify RED**
  Run: `node --test test/page-io.test.js test/housekeeping.test.js`
  Expected: FAIL on missing exports (`englishSlug`, `resolveSessionDir`, `workspaceOutputPath`, `pagePath` workspace support).

- [ ] **Step 3: Implement session/sequence helpers and updated `pagePath` / `patchHtmlPage` in `src/page-io.js`**
  - Keep `slug()` untouched for global classic mode (`<slug>-YYYYMMDD-HHMMSS.html`) so existing global tests never shift.
  - Add `englishSlug`, `sessionDateStamp`, `unusedDirPath`, `resolveSessionDir`, `nextSequenceNumber`, `workspaceOutputPath`:
    - `nextSequenceNumber(sessionDir)`: `readdirSync(sessionDir, { withFileTypes: true })`; ignore symlinks (`!d.isFile()` or `d.isSymbolicLink()`); parse `^(\d{2,})-` on `.html` files; return `max + 1` (minimum `1`).
    - When `explicitSession` is given and non-empty: strip `[/\\]` runs; if matching `/^(\d{4}-\d{2}-\d{2})-(.+)$/`, keep date prefix + `englishSlug(rest, 40, 'session')`; else `${date}-${englishSlug(explicitSession, 40, 'session')}`.
    - When `explicitSession` is absent and `boundSessionDir` exists inside `workspacePagesRoot` (non-symlink dir): reuse `boundSessionDir`. Otherwise derive `${date}-${topicSlug}` and if `topicSlug === fallback` (or empty topic) and dir already has `.html` files, increment with `unusedDirPath`.
    - `pagePath`: allow regular non-symlink `.html` in `pages`, `tempHome/pages`, OR valid 2-level workspace session path (`workspaceRootFromPagePath(target, ctx.env)` matching `workspaceRoot` or non-excluded repo). Also validate every ancestor component inside `<workspaceRoot>/.answer-me-with-html` (`!lstatSync().isSymbolicLink()`).
    - `patchHtmlPage`: accept optional `codeDir` param and pass `codeDir: codeDir ?? cwd` to `renderDoc`.

- [ ] **Step 4: Run tests to verify GREEN**
  Run: `node --test test/page-io.test.js test/housekeeping.test.js test/data-home.test.js`
  Expected: PASS (`test/data-home.test.js` unchanged & passing).

- [ ] **Step 5: Commit Task 2**
  Run separately (`BypassSandbox: true`):
  `git add src/page-io.js src/housekeeping.js test/page-io.test.js test/housekeeping.test.js`
  `git commit -m "feat(page-io): add English session folders, sequence numbering, and symlink-safe workspace paths"`

---

### Task 3: Scoped `pageId`, Collision-Free `mcp-state`, Workspace Lookup, & Broker Isolation (`src/mcp-state.js`, `src/mcp-broker-client.js`, `src/mcp-broker.js`)

**Files:**
- Modify: `src/mcp-state.js:1-173`
- Modify: `src/mcp-broker-client.js:309-343`
- Modify: `src/mcp-broker.js:285-315, 415-465, 509-608, 650-685, 728-744`
- Test: `test/mcp-state.test.js` (or `test/mcp.test.js`), `test/broker.test.js`

**Interfaces:**
- Consumes: `readWorkspaceIndex`, `registerWorkspace`, `workspaceRootFromPagePath` from `src/workspaces.js`.
- Produces in `src/mcp-state.js`:
  - `normalizePageId(raw)` -> `string | null` (supports `<stem>` AND `<session>/<stem>`, normalizing `\` -> `/`, rejecting `..`, leading `.`, `>1 /`, non-ASCII).
  - `pageIdFromFile(filePath, env)` -> `string | null` (`<session>/<stem>` when inside `<wsRoot>/.answer-me-with-html/<session>/<file>.html`, else `<stem>`).
  - `stateKeyForPage(pageId, filePath, { workspace } = {})` -> `string` (`ws-${sha256(resolve(filePath)).slice(0, 24)}` if `pageId.includes('/')` or `workspace === true`; else `pageId`).
  - `readMcpState(pageId, env, { filePath, workspace } = {})` & `writeMcpState(pageId, state, env, { filePath, workspace } = {})`.
  - `managedPageFolders(env, config, { workspaceRoot } = {})` -> `{ globalFolders: string[], workspaceRoots: string[] }`.
  - `listManagedPages(env, config, limit = 50, { workspaceRoot, excludeGlobal = false } = {})` -> returns items with `{ pageId, fileName, filePath, title, session, workspaceRoot, workspaceName, scope, mtimeMs }`.
  - `findPageById(rawId, env, config, { workspaceRoot, filePath } = {})` & `resolveExplicitPage({ page, page_id }, env, config, cwd, { workspaceRoot } = {})`.
- Produces in `src/mcp-broker-client.js` & `src/mcp-broker.js`:
  - `registerPage({ pageId, filePath, pagesDir, workspaceRoot })`
  - Broker `pageRecord` keeps `{ pageId, fileName, filePath, pagesDir, workspaceRoot, tokenScope, stateKey, originSessionId, originLabel }`, and all HTTP routes (`/p/`, `/e/`, `/r/`, `/m/`, `/t/`, `/te/`) validate `tokenMatches(secret, pageRecord.tokenScope, file, token)` instead of hardcoded `'pages'`.

- [ ] **Step 1: Write failing tests in `test/mcp.test.js` (or new `test/mcp-state.test.js`) and `test/broker.test.js`**
  Verify existing helper patterns first, then add failing tests:
  - `normalizePageId`: accepts `'foo-1'` and `'2026-12-20-dsh/01-overview'`, normalizes `'2026-12-20-dsh\\01-overview'`, rejects `'a/b/c'`, `'../x'`, `'.hidden/a'`, `'a/.hidden'`, `'中文/01-a'`.
  - `stateKeyForPage`, `readMcpState`, `writeMcpState`: flat global `pages_dir` keeps exact `<pageId>` state file; two separate repos both rendering `'2026-12-20-setup/01-overview.html'` store isolated state files (`ws-...`) without overwriting each other!
  - `findPageById` & `listManagedPages`:
    - Active `workspaceRoot` resolves ahead of indexed workspaces when both have `'2026-12-20-setup/01-overview'`.
    - When `workspaceRoot` is `null` (e.g. MCP spawned at `~`), `findPageById('2026-12-20-setup/01-overview', ...)` searches `<amHome>/workspaces.json` ordered by `lastUsedAt` desc (latest wins), and explicit `filePath` overrides when passed!
    - Symlinked session subfolders or symlinked `.html` files are skipped by `listManagedPages` and rejected by `findPageById` / `resolveExplicitPage`.
  - Broker (`test/broker.test.js`):
    - Register `'2026-12-20-setup/01-overview.html'` from **Repo A** and `'2026-12-20-setup/01-overview.html'` from **Repo B** into ONE shared Broker:
      - Receives two distinct capability tokens & URLs (`tokenScope` `'pages:ws:...'`),
      - Live SSE watchers stay independent per `pagesDir`,
      - `PUT /r/<tokenA>/01-overview.html` vs `PUT /r/<tokenB>/01-overview.html` persist to separate `mcp-state` files and restore independently via `GET /p/`,
      - `POST /m/<tokenB>/01-overview.html` delivers `pageId: '2026-12-20-setup/01-overview'` cleanly.
    - Existing custom `pages_dir` Broker test (without `workspaceRoot` and flat `pageId`) keeps `'pages:<hash>'` HTTP auth & flat `<pageId>` state key!

- [ ] **Step 2: Run tests to verify RED**
  Run: `node --test test/mcp.test.js test/broker.test.js`
  Expected: FAIL (`normalizePageId` rejects `/`, `tokenMatches` fails for custom/workspace `tokenScope`, state collisions).

- [ ] **Step 3: Implement scoped IDs, state keys, and workspace lookup in `src/mcp-state.js`**
  - Implement updated `normalizePageId`, `pageIdFromFile`, `stateKeyForPage`, `readMcpState`, `writeMcpState`.
  - In `managedPageFolders` / `listManagedPages` / `findPageById` / `resolveExplicitPage`:
    - Build ordered deduplicated workspace list: `[workspaceRoot, ...readWorkspaceIndex(env).map(w => w.root)]`.
    - Validate directory hierarchy with `lstatSync()` (never following symlinks).
    - When `resolveExplicitPage({ page })` resolves an existing non-symlink 2-level workspace `.html` file (`workspaceRootFromPagePath(resolved, env)`), accept it cleanly and return `{ pageId, filePath, workspaceRoot }`!
    - When `findPageById(rawId, env, config, { workspaceRoot, filePath })` receives `filePath`: if `normalizePageId(rawId)` matches `pageIdFromFile(filePath, env)` and `lstatSync(filePath)` is a valid non-symlink `.html` inside global pages or a valid workspace root, return it directly cleanly (fixes simultaneous cross-repo viewer state saves!).

- [ ] **Step 4: Implement `tokenScope` & `workspaceRoot` propagation in `src/mcp-broker-client.js` & `src/mcp-broker.js`**
  - In `src/mcp-broker-client.js`: accept & forward `workspaceRoot` in `registerPage`.
  - In `src/mcp-broker.js`:
    - In `handleRegisterPage`: compute `workspaceRoot = typeof msg.workspaceRoot === 'string' && msg.workspaceRoot.trim() ? resolve(msg.workspaceRoot) : null`. If `resolvedPagesDir === join(resolvedHome, 'pages')`, `tokenScope = 'pages'`; else compute `dirHash = createHash('sha256').update(resolvedPagesDir).digest('hex').slice(0, 12)` and set `tokenScope = workspaceRoot ? `pages:ws:${dirHash}` : `pages:${dirHash}``. Store `workspaceRoot`, `tokenScope`, and `stateKey` on `pageRecord`.
    - In `httpServer` dispatcher (`lines 732-739`), `handleSaveStateRoute` (`line 580`), `handleMessageRoute` (`line 661`), `handlePageRoute` (`line 523`), and `handleSaveStateRoute` (`line 594, 601`): resolve `const pageRecord = pages.get(token)` and validate `tokenMatches(secret, pageRecord?.tokenScope ?? 'pages', file, token)` BEFORE accessing disk, passing `{ filePath: pageRecord.filePath, workspace: Boolean(pageRecord.workspaceRoot) }` to `readMcpState`/`writeMcpState`!

- [ ] **Step 5: Run tests to verify GREEN**
  Run: `node --test test/mcp.test.js test/broker.test.js`
  Expected: PASS.

- [ ] **Step 6: Commit Task 3**
  Run separately (`BypassSandbox: true`):
  `git add src/mcp-state.js src/mcp-broker-client.js src/mcp-broker.js test/mcp.test.js test/broker.test.js`
  `git commit -m "feat(broker,state): scope pageIds and isolate workspace state and tokens"`

---

### Task 4: MCP Server & Viewer Integration (`src/mcp.js`, `src/mcp-viewer/viewer.js`)

**Files:**
- Modify: `src/mcp.js:1-839`
- Modify: `src/mcp-viewer/viewer.js:50-190`
- Test: `test/mcp.test.js`, `test/mcp-viewer.test.js`

**Interfaces:**
- Consumes: `resolveStorageMode` (`src/config.js`), `resolveWorkspaceRoot`, `registerWorkspace`, `workspaceRootFromPagePath` (`src/workspaces.js`), `workspaceOutputPath`, `englishSlug`, `sessionDateStamp`, `resolveSessionDir`, `pagePath`, `patchHtmlPage` (`src/page-io.js`), `normalizePageId`, `pageIdFromFile`, `findPageById`, `resolveExplicitPage`, `listManagedPages`, `readMcpState`, `writeMcpState` (`src/mcp-state.js`).
- Produces:
  - Updated `am_render` schema (`session`, `file`, `project_dir` optional strings), updated `am_list_pages` schema (optional `project_dir`), updated `am_app_get_page`, `am_app_save_state`, `am_app_open_browser` schemas (optional `filePath` disambiguator).
  - Updated `SERVER_INSTRUCTIONS` encouraging short English `session` & `file` names + `project_dir`.
  - Updated `src/mcp-viewer/viewer.js` displaying `workspaceName` badge on recent pages and passing `filePath` in `am_app_get_page` / `am_app_save_state` / `am_app_open_browser`.

- [ ] **Step 1: Write failing MCP integration tests in `test/mcp.test.js` & `test/mcp-viewer.test.js`**
  Add failing tests in `test/mcp.test.js`:
  - Two consecutive `am_render` calls in a git repo (`storage = 'workspace'` explicitly configured in `AM_HOME` or unset `AM_HOME` helper) with `draft` in Chinese + `session: 'dsh-broker'` -> creates `<repo>/.answer-me-with-html/.gitignore` (`*\n`), `YYYY-MM-DD-dsh-broker/01-<file>.html` and `YYYY-MM-DD-dsh-broker/02-<file>.html`; 3rd call omitting `session` reuses `boundSessionByWorkspace` (`YYYY-MM-DD-dsh-broker/03-...html`)!
  - Passing `session: 'new-topic'` on 4th call creates `YYYY-MM-DD-new-topic/01-...` and updates `boundSessionByWorkspace` so 5th call without `session` goes to `02-...` in `YYYY-MM-DD-new-topic/`.
  - Untiled/non-ASCII-only drafts without `session` allocate `<date>-session` on 1st MCP server instance, then `<date>-session-2` on a fresh 2nd `createMcpServer` instance!
  - MCP `am_render({ replace: '2026-12-20-topic/01-arch', draft: ... })`: fixes `args.replace` `/` routing bug, overwrites `01-arch.html` in place (same filename, same `pageId`, preserves existing `mcp-state` comments)!
  - External MCP spawn (`cwd: homedir()`) with `project_dir: repoDir` (and separate test with mocked `server.server.listRoots()`): writes inside `<repoDir>/.answer-me-with-html/`, passes `codeDir: repoDir` so `src=src/foo.js` embeds cleanly, registers `repoDir` in `<amHome>/workspaces.json`, and allows post-restart `am_list_pages`, `am_app_get_page`, `am_app_save_state` without `project_dir`.
  - Duplicate `<session>/<name>` across Repo A and Repo B: `am_app_save_state({ pageId, filePath: repoAPagePath, patch })` updates Repo A's isolated state even after Repo B rendered a newer identically named page!
  - `storage: 'global'` forces flat `~/.answer-me-with-html/pages/<slug>-<stamp>.html`.
  Add check in `test/mcp-viewer.test.js`:
  - Empty picker shows `workspaceName` metadata badge and passes `filePath` to `am_app_get_page`.

- [ ] **Step 2: Run tests to verify RED**
  Run: `node --test test/mcp.test.js test/mcp-viewer.test.js`
  Expected: FAIL (`session`/`project_dir` ignored, pages written globally or `args.replace` errors).

- [ ] **Step 3: Implement workspace session resolution, MCP roots, in-place replace, and cross-repo disambiguation in `src/mcp.js` & `src/mcp-viewer/viewer.js`**
  - In `src/mcp.js`:
    - Lazy cached `getMcpRoots()`: calls `server.server.listRoots()` once with a `500ms` timeout when `getClientCapabilities()?.roots` is present; catch errors gracefully -> `[]`.
    - Per-server `boundSessionByWorkspace = new Map()`.
    - Helper `resolveWorkspaceContext(config, { projectDir, draftPath } = {})`: returns `{ storageMode: resolveStorageMode(activeEnv, config), workspaceRoot }` (when `storageMode === 'workspace'`, calls `resolveWorkspaceRoot({ projectDir, draftPath, mcpRoots, cwd, env: activeEnv })`, else `null`).
    - Mode B (`args.panel`): compute `workspaceRoot` via `resolveWorkspaceContext` (accepting optional `args.project_dir`); if explicit target omits path, `listManagedPages` resolves latest; pass `codeDir: workspaceRootFromPagePath(target.filePath, activeEnv)?.workspaceRoot ?? workspaceRoot ?? cwd`; preserve `savePage({ inPlace: true })`; refresh `mcp-state` passing `{ filePath: savedCap.val.file, workspace: Boolean(targetWs) }`; register workspace & pass `workspaceRoot` into `registerAndMaybeOpen`.
    - Mode A (`args.draft` / `args.draft_path`):
      - Fix `args.replace` detection helper `looksLikePagePath(raw)`: `raw.endsWith('.html') || raw.includes('\\') || /^[.~/]/.test(raw) || /^[A-Za-z]:/.test(raw)`. If not matching, pass `{ page_id: args.replace }` to `resolveExplicitPage(args, activeEnv, config, cwd, { workspaceRoot })`.
      - Pass `codeDir: workspaceRoot ?? cwd` into `renderDoc`.
      - Target output path selection:
        - If `replaced` resolves to a workspace session file (`workspaceRootFromPagePath(replaced, activeEnv)`): overwrite **`replaced` in place** (`{ inPlace: true }`) preserving `01-` filename slot and `mcp-state`!
        - Else if `storageMode === 'workspace' && workspaceRoot`: call `workspaceOutputPath(workspaceRoot, { title: nameSource(result.meta), file: args.file ?? result.meta.file, session: args.session ?? result.meta.session, boundSessionDir: boundSessionByWorkspace.get(workspaceRoot), env: activeEnv, fail })`; update `boundSessionByWorkspace.set(workspaceRoot, out.sessionDir)` whenever rendered cleanly; if `workspaceOutputPath` returns `null` (read-only), notice and fall back to global `outputPath('pages', ...)`.
        - Else: classic `outputPath('pages', nameSource(result.meta), ...)`.
      - Register workspace in `workspaces.json` when written inside a workspace; pass `{ filePath, workspace: Boolean(wsInfo) }` to `readMcpState`/`writeMcpState`; pass `workspaceRoot` to `client.registerPage`.
    - Mode C (`args.page` / `args.page_id`), `am_list_pages`, `am_app_list_pages`, `am_app_get_page`, `am_app_save_state`, `am_app_open_browser`: pass `{ workspaceRoot, filePath }` cleanly so opening/saving works across repos!
    - Update `SERVER_INSTRUCTIONS`, `am_render` descriptions/args (`session`, `file`, `project_dir`), and `am_list_pages` (`project_dir`).
  - In `src/mcp-viewer/viewer.js`: show `workspaceName` badge if present and forward `filePath` in `openPageById`, `saveState`, and `openBrowser` when `payload.filePath` is present.

- [ ] **Step 4: Run tests to verify GREEN**
  Run: `node --test test/mcp.test.js test/mcp-viewer.test.js`
  Expected: PASS.

- [ ] **Step 5: Commit Task 4**
  Run separately (`BypassSandbox: true`):
  `git add src/mcp.js src/mcp-viewer/viewer.js test/mcp.test.js test/mcp-viewer.test.js`
  `git commit -m "feat(mcp,viewer): wire workspace session grouping, roots detection, and cross-repo disambiguation"`

---

### Task 5: CLI Integration, `am serve` Workspace Routes, Docs, Bundle Rebuild, & Full Verification (`src/cli.js`, `src/serve-core.js`, `src/serve.js`, `skills/...`)

**Files:**
- Modify: `src/cli.js:1-100, 260-325, 364-394, 566-650, 795-880`
- Modify: `src/serve-core.js:1-255`
- Modify: `src/serve.js:1-455`
- Modify: `skills/answer-me-with-html/SKILL.md`, `skills/answer-me-with-html/references/settings.md`
- Rebuild: `skills/answer-me-with-html/scripts/am.mjs`, `skills/answer-me-with-html/scripts/am-mcp.mjs` (via `npm run build`)
- Test: `test/cli.test.js`, `test/serve.test.js`, `test/bundle.test.js`, `test/reply-browser.test.js` (`AM_E2E=1`)

**Interfaces:**
- Consumes: `resolveStorageMode`, `pagesDir` (`src/config.js`); `resolveWorkspaceRoot`, `workspaceKey`, `workspaceForKey`, `workspaceRootFromPagePath`, `registerWorkspace` (`src/workspaces.js`); `workspaceOutputPath`, `pagePath`, `patchHtmlPage` (`src/page-io.js`).
- Produces:
  - CLI flags `--session <name>`, `--file <name>`, `--workspace <dir>` in `src/cli.js` (`render`, `patch`, `serve`) and updated `USAGE` / `am help`.
  - Scoped capability URLs for workspace session pages in `src/serve-core.js` & `src/serve.js`:
    - `GET /wp/<token>/<wsKey>/<session>/<file>`
    - `GET /we/<token>/<wsKey>/<session>/<file>`
    - `PUT /wr/<token>/<wsKey>/<session>/<file>` (+ `OPTIONS`)
    - Token HMAC scope: `ws:${wsKey}/${session}` checked BEFORE any disk lookup!
    - `serveLink(home, file, pages, { env } = {})` returns `/wp/...` link when `file` lies inside a serveable workspace and `am serve` is running (including optional `serve.json` metadata or `workspaces.json` + `--workspace`).

- [ ] **Step 1: Write failing tests in `test/cli.test.js` & `test/serve.test.js`**
  Add to `test/cli.test.js`:
  - `am render` in git repo with `--session auth-flow --file login` (and `storage` workspace mode) creates `<repo>/.answer-me-with-html/.gitignore` (`*\n`) and `YYYY-MM-DD-auth-flow/01-login.html`; 2nd call creates `02-...html`; `--replace` on `01-login.html` overwrites slot `01` in place (`!exists` `02-`); `--workspace` renders to external repo with `codeDir` pointing to that repo; `-o custom.html` writes exact `-o` path untouched; `am config set storage global` restores flat `pages/` mode.
  Add to `test/serve.test.js`:
  - Start server with `startServer({ home, port: 0, workspaceDirs: [repoDir] })` (and also verify dynamic lookup via `workspaces.json` when `workspaceDirs` is omitted!):
    - `serveLink` produces `/wp/<token>/<wsKey>/<session>/<file>` URL;
    - Valid `GET /wp/...` returns 200 HTML with `/we/...` & `/wr/...` injected;
    - Tampered token, mismatched `<wsKey>`, mismatched `<session>`, directory traversal (`%2e%2e`), non-document `Sec-Fetch-Dest: script`, or symlinked `.html` file returns `404`;
    - `PUT /wr/...` saves state and `GET /wp/...` restores it across requests;
    - `GET /we/...` opens SSE live reload stream for the workspace file and pushes reload on touch.

- [ ] **Step 2: Run tests to verify RED**
  Run: `node --test test/cli.test.js test/serve.test.js`
  Expected: FAIL (unrecognized CLI options / 404 on `/wp/`).

- [ ] **Step 3: Implement `src/serve-core.js` & `src/serve.js` workspace capability routes and `serveLink`**
  - In `src/serve-core.js`:
    - Add `WORKSPACE_PAGE_PREFIX = 'wp'`, `WORKSPACE_EVENTS_PREFIX = 'we'`, `WORKSPACE_SAVE_PREFIX = 'wr'` + helpers `validWsKey(s)` (`/^[a-f0-9]{12}$/`), `validSegment(s)` (`^[A-Za-z0-9][A-Za-z0-9._-]*$` with `!s.includes('..')`), `resolveWorkspacePage(wsRoot, session, file)` (verifying non-symlink `.answer-me-with-html`, non-symlink `session` dir, regular non-symlink `.html` file inside), and `workspacePageLink(info, wsKey, session, file)` / `workspaceEventLink(info, wsKey, session, file)` using scope `ws:${wsKey}/${session}`.
    - Extend `liveStreams(home, pages)` (or add `openInDir(dir, file, res, headers)` / keyed dir watcher map) so workspace SSE streams watch each session directory cleanly without breaking existing `open(file, res, headers)`!
  - In `src/serve.js`:
    - Accept `workspaceDirs = []`, `env = process.env`, and `cwd = process.cwd()` in `startServer` and `runServe` (passed from `cmdServe` using `{ env, io }`); when `workspaceDirs` is non-empty, store normalized `workspaces: workspaceDirs.map(resolve)` in `serve.json` (and treat that list as the active `--workspace` allowlist); when `workspaceDirs` is empty, dynamically consult `workspaceForKey(wsKey, env)` + `resolveWorkspaceRoot({ cwd, env })` per request so running servers pick up newly rendered repos via `workspaces.json` without restart.
    - Handle 6-part routes `/<wp|we|wr>/<token>/<wsKey>/<session>/<file>` cleanly alongside existing 4-part routes, checking `hostAllowed`, `validWsKey`, `validSegment(session)`, `validFileName(file)`, and `tokenMatches(secret, `ws:${wsKey}/${session}`, file, token)` BEFORE calling `resolveWorkspacePage`.
    - Update `serveLink(home, file, pages, { env } = {})` to return global `/p/` or `/v/` link OR workspace `/wp/` link (`workspaceRootFromPagePath(file, env)` when permitted by `info.workspaces` if set, otherwise any valid workspace root)!

- [ ] **Step 4: Implement CLI updates in `src/cli.js`**
  - Add `session`, `file`, `workspace` to `parseArgs` options + `USAGE`.
  - In `cmdRender`: resolve `{ storageMode, workspaceRoot }` using `resolveStorageMode` and `resolveWorkspaceRoot({ projectDir: opts.workspace, draftPath: from?.file, cwd, env: ctx.env })`. Pass `workspaceRoot` into `pagePath(opts.replace, ctx, pages, { workspaceRoot })`. If `replaced` is a workspace session file (`workspaceRootFromPagePath(replaced, ctx.env)`), set `file = replaced` (`inPlace: true`!) unless `-o` was given; else if `!opts.out && storageMode === 'workspace' && workspaceRoot`, compute `file = workspaceOutputPath(...)` (registering `workspaceRoot` via `registerWorkspace`); else use classic `outputPath('pages', ...)`. Pass `codeDir: workspaceRoot ?? cwd` into `renderDoc`.
  - In `cmdPatch`: detect `workspaceRootFromPagePath(file, ctx.env)?.workspaceRoot` and pass `codeDir: detectedWs ?? (opts.workspace ? resolveWorkspaceRoot(...) : null) ?? cwd` into `renderDoc`, and register workspace if applicable.
  - In `cmdServe`: parse optional `opts.workspace` into `workspaceDirs = opts.workspace ? [resolveWorkspaceRoot({ projectDir: opts.workspace, cwd: io?.cwd ?? process.cwd(), env }) ?? resolve(io?.cwd ?? process.cwd(), opts.workspace)] : []` and pass into `runServe`.

- [ ] **Step 5: Update skill documentation & rebuild bundles**
  - Update `skills/answer-me-with-html/SKILL.md` (Section 2 CLI options `--session` / `--file` / `--workspace`, Section `am_render` guidance for short English `session` & `file`, and output directory note explaining workspace `.answer-me-with-html/` vs `am config set storage global`) and `skills/answer-me-with-html/references/settings.md` (document `storage` key).
  - Run `npm run build` (`BypassSandbox: false`) so `skills/answer-me-with-html/scripts/am.mjs` and `skills/answer-me-with-html/scripts/am-mcp.mjs` include all changes!

- [ ] **Step 6: Run targeted tests, full test suite, and live browser E2E verification**
  - Run `node --test test/cli.test.js test/serve.test.js test/bundle.test.js` (`BypassSandbox: false`).
  - Run full suite: `npm test` (`BypassSandbox: false`).
  - Run browser E2E: `set AM_E2E=1; node --test test/reply-browser.test.js` (PowerShell `$env:AM_E2E='1'; node --test test/reply-browser.test.js` with `BypassSandbox: true`).

- [ ] **Step 7: Commit Task 5**
  Run separately (`BypassSandbox: true`):
  `git add src/cli.js src/serve-core.js src/serve.js skills/answer-me-with-html/SKILL.md skills/answer-me-with-html/references/settings.md skills/answer-me-with-html/scripts/am.mjs skills/answer-me-with-html/scripts/am-mcp.mjs test/cli.test.js test/serve.test.js`
  `git commit -m "feat(cli,serve,skills): add workspace session flags, /wp serve routes, and rebuilt bundles"`
