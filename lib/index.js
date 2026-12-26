/**
 * dsh-session-lifecycle — host half.
 *
 * Owns two things:
 *   1. a session trash that follows DSH's own teardown order before moving a
 *      session directory out of `$DSH_HOME/sessions`;
 *   2. a lightweight handoff that writes `.dsh/handoffs/*.md`, creates a fresh
 *      session, and only injects the document path into the new conversation.
 *
 * It only consumes host services; no DSH core module is replaced.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { defineTool } from './define-tool.js'

export const name = 'dsh-session-lifecycle'
export const inject = [
  'agents',
  'sessionController',
  'sessionPersistence',
  'sessions',
  'tools',
  'workspaceRegistry',
]

const ROUTE = '/dsh-session-lifecycle/api'
const VERSION = '0.1.0'
const INDEX_VERSION = 1
const MAX_BODY = 64 * 1024
const OVERWRITE_CHUNK = 256 * 1024
const DEFAULT_RETENTION_DAYS = 7
const DEFAULT_THRESHOLDS = {
  rounds: { watch: 10, soft: 20, urgent: 30 },
  steps: { watch: 400, soft: 700, urgent: 1000 },
  contextRatio: { watch: 0.4, soft: 0.6, urgent: 0.85 },
  contextTokens: { watch: 48000, soft: 100000, urgent: 160000 },
}
const DEFAULT_CONTEXT_WINDOW = 128000
const LEVEL_RANK = { normal: 0, watch: 1, soft: 2, urgent: 3 }

const HOME = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const SESSIONS_ROOT = join(HOME, 'sessions')
const PROJECTION_ROOT = join(HOME, 'storages', 'session_projcache', 'sessions')
const TRASH_ROOT = join(HOME, 'session-trash')

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {string} label @param {unknown} error */
function warn(label, error) {
  console.warn(`[dsh-session-lifecycle] ${label}: ${errorMessage(error)}`)
}

/**
 * Bound a host call. A stuck agent/persistence operation must not wedge the
 * menu or a startup cleanup pass forever.
 * @template T
 * @param {Promise<T> | T} value
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(value, ms, label) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
    timer.unref?.()
    Promise.resolve(value).then(
      (result) => { clearTimeout(timer); resolvePromise(result) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** @param {unknown} id */
function assertSessionId(id) {
  if (!isNonEmptyString(id) || !/^[A-Za-z0-9._-]{1,160}$/u.test(id)) {
    throw Object.assign(new Error('会话标识不合法'), { code: 'bad-request' })
  }
  return id
}

/** @param {unknown} id */
function assertEntryId(id) {
  if (!isNonEmptyString(id) || !/^[A-Za-z0-9._-]{1,220}$/u.test(id)) {
    throw Object.assign(new Error('回收站条目标识不合法'), { code: 'bad-request' })
  }
  return id
}

/** @param {string} path */
function insideSessions(path) {
  const rel = relative(resolve(SESSIONS_ROOT), resolve(path))
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

/** @param {string} path */
async function pathExists(path) {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** @param {string} path */
async function treeSize(path) {
  let total = 0
  /** @type {string[]} */
  const stack = [path]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(child)
        continue
      }
      if (!entry.isFile()) continue
      try { total += (await stat(child)).size } catch { /* raced with removal */ }
    }
  }
  return total
}

/**
 * Move a directory, tolerating a transient Windows lock.
 * @param {string} from @param {string} to
 */
async function moveDirectory(from, to) {
  await mkdir(dirname(to), { recursive: true })
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code
      if (code === 'EXDEV') {
        await import('node:fs/promises').then(({ cp }) => cp(from, to, { recursive: true }))
        await rm(from, { recursive: true, force: true })
        return
      }
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 8) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 200 + attempt * 150))
        continue
      }
      throw error
    }
  }
}

/**
 * Overwrite every regular file with random bytes, fsync, unlink, then remove
 * the empty tree. Used for "彻底删除" and expired trash.
 * @param {string} path @param {boolean} overwrite
 */
async function shredTree(path, overwrite = true) {
  if (!(await pathExists(path))) return
  /** @type {string[]} */
  const files = []
  /** @type {string[]} */
  const dirs = [path]
  while (dirs.length > 0) {
    const current = dirs.pop()
    if (current === undefined) continue
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) dirs.push(child)
      else if (entry.isFile()) files.push(child)
    }
  }
  if (overwrite) {
    for (const file of files) {
      try {
        const { size } = await stat(file)
        if (size <= 0) {
          await rm(file, { force: true })
          continue
        }
        const handle = await open(file, 'r+')
        try {
          let written = 0
          while (written < size) {
            const length = Math.min(OVERWRITE_CHUNK, size - written)
            await handle.write(randomBytes(length), 0, length, written)
            written += length
          }
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rm(file, { force: true })
      } catch (error) {
        warn(`覆写文件失败 ${file}`, error)
        await rm(file, { force: true }).catch(() => {})
      }
    }
  }
  await rm(path, { recursive: true, force: true })
}

/** @param {string} file */
async function readJsonFile(file) {
  const text = await readFile(file, 'utf8')
  return JSON.parse(text)
}

/** @param {string} file @param {unknown} value */
async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code
    if (code !== 'EPERM' && code !== 'EEXIST') throw error
    await rm(file, { force: true })
    await rename(temporary, file)
  }
}

/** @param {string} root @param {string} leaf */
function joinInside(root, leaf) {
  const path = resolve(join(root, leaf))
  const rel = relative(resolve(root), path)
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw Object.assign(new Error('路径越界'), { code: 'unsafe-path' })
  }
  return path
}

/** @param {unknown} raw */
function mergeThresholds(raw) {
  const result = {
    rounds: { ...DEFAULT_THRESHOLDS.rounds },
    steps: { ...DEFAULT_THRESHOLDS.steps },
    contextRatio: { ...DEFAULT_THRESHOLDS.contextRatio },
    contextTokens: { ...DEFAULT_THRESHOLDS.contextTokens },
  }
  if (raw === null || typeof raw !== 'object') return result
  for (const key of /** @type {const} */ (['rounds', 'steps', 'contextRatio', 'contextTokens'])) {
    const source = /** @type {Record<string, unknown>} */ (raw)[key]
    if (source === null || typeof source !== 'object') continue
    for (const level of /** @type {const} */ (['watch', 'soft', 'urgent'])) {
      const value = /** @type {Record<string, unknown>} */ (source)[level]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key][level] = value
    }
  }
  return result
}

/** @param {unknown} value */
function contentText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts = []
  for (const block of value) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

function oneLine(text, limit) {
  return text.replace(/\s+/gu, ' ').trim().slice(0, limit)
}

/** Drop host-injected reminders and tool notices from handoff summaries. */
function isMeaningfulUserText(text) {
  const value = text.trim()
  if (value === '' || value.includes('<system-reminder>')) return false
  if (/^Background (subagent|job) /u.test(value)) return false
  if (/^Time sampled /u.test(value)) return false
  if (/^This session has a fresh persistent PTC environment/u.test(value)) return false
  return true
}

export function apply(ctx, config = {}) {
  const cfg = config !== null && typeof config === 'object' ? config : {}
  const retentionDays = (() => {
    const raw = Number(cfg.retentionDays ?? process.env.DSH_SESSION_TRASH_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS)
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RETENTION_DAYS
  })()
  const thresholds = mergeThresholds(cfg.thresholds)
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000

  /** @type {Map<string, { rounds: number, steps: number, baselineRounds: number, baselineSteps: number, usage: any, completed: number, armedAt: number }>} */
  const stats = new Map()
  /** @type {Set<string>} */
  const handedOff = new Set()
  /** @type {Set<string>} */
  const skipAutoOnce = new Set()
  /** @type {Array<{ sessionId: string, at: number }>} */
  const pendingOpens = []
  const locks = new Map()

  // ------------------------------------------------------------------ paths

  function projectionFileOf(sessionId) {
    return join(PROJECTION_ROOT, `${sessionId}.json`)
  }

  async function sessionDirOf(sessionId) {
    try {
      const snapshot = await ctx.sessionPersistence.stat(sessionId)
      const path = snapshot?.location?.path
      if (isNonEmptyString(path) && existsSync(path)) return dirname(path)
    } catch { /* cold or already gone */ }
    try {
      const projects = await readdir(SESSIONS_ROOT, { withFileTypes: true })
      for (const project of projects) {
        if (!project.isDirectory()) continue
        const projectPath = join(SESSIONS_ROOT, project.name)
        let children
        try { children = await readdir(projectPath, { withFileTypes: true }) } catch { continue }
        for (const child of children) {
          if (!child.isDirectory()) continue
          if (child.name !== sessionId && child.name !== `session-${sessionId}`) continue
          const candidate = join(projectPath, child.name)
          if (existsSync(join(candidate, 'session.v4.jsonl.zstd'))) return candidate
        }
      }
    } catch { /* no sessions root */ }
    return undefined
  }

  function workspaceOf(sessionId) {
    try {
      for (const entity of ctx.workspaceRegistry.list()) {
        const ids = entity?.record?.sessionIds
        if (Array.isArray(ids) && ids.includes(sessionId)) return entity
      }
    } catch { /* registry not ready */ }
    return undefined
  }

  async function titleOf(sessionId) {
    try {
      const document = await readJsonFile(projectionFileOf(sessionId))
      const value = document?.record?.rows?.title?.val
      if (isNonEmptyString(value)) return value
    } catch { /* no checkpoint */ }
    try {
      const session = ctx.sessions.get(sessionId)
      const cwd = session?.header?.cwd
      if (isNonEmptyString(cwd)) return basename(cwd)
    } catch { /* no live session */ }
    return ''
  }

  // ------------------------------------------------------------- trash index

  /** @returns {Promise<{ version: number, entries: any[] }>} */
  async function readIndex() {
    const file = join(TRASH_ROOT, 'index.json')
    try {
      const parsed = await readJsonFile(file)
      const entries = Array.isArray(parsed) ? parsed : parsed?.entries
      if (!Array.isArray(entries)) throw new Error('index shape is not an array')
      return { version: INDEX_VERSION, entries }
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
        return { version: INDEX_VERSION, entries: [] }
      }
      // A broken index must not stop DSH from starting. Keep the bytes for
      // inspection and continue with an empty index; orphan records are inert.
      try {
        await rename(file, `${file}.corrupt-${Date.now()}`)
      } catch { /* nothing to move */ }
      warn('回收站索引损坏，已另存备份', error)
      return { version: INDEX_VERSION, entries: [] }
    }
  }

  async function writeIndex(index) {
    await writeJsonAtomic(join(TRASH_ROOT, 'index.json'), {
      version: INDEX_VERSION,
      entries: index.entries,
    })
  }

  /** @param {string} key @param {() => Promise<any>} operation */
  async function serialize(key, operation) {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(operation)
    const tracked = run.then(() => {}, () => {})
    locks.set(key, tracked)
    try {
      return await run
    } finally {
      // Only the owner of this lock may clear it; a successor has already
      // replaced the map value by the time this finally block runs.
      if (locks.get(key) === tracked) locks.delete(key)
    }
  }

  // --------------------------------------------------------------- teardown

  async function quiesce(sessionId) {
    const session = ctx.sessions.get(sessionId)
    let agent
    try { agent = ctx.agents.get(sessionId) } catch { agent = undefined }

    if (agent !== undefined) {
      if (typeof agent.cancel === 'function') {
        try { await withTimeout(agent.cancel({ kind: 'disposed' }), 15000, `停止会话 ${sessionId}`) }
        catch (error) { warn(`停止会话失败 ${sessionId}`, error) }
      }
      if (typeof agent.whenIdle === 'function') {
        try { await withTimeout(agent.whenIdle(), 15000, `等待会话 ${sessionId} 空闲`) }
        catch (error) { warn(`等待空闲失败 ${sessionId}`, error) }
      }
      try {
        const entry = ctx.agents.store?.get?.(sessionId)
        if (entry?.agent === agent && typeof ctx.agents.detachEntered === 'function') {
          ctx.agents.detachEntered(entry)
        } else {
          ctx.agents.store?.delete?.(sessionId)
        }
      } catch (error) { warn(`移除 Agent 注册失败 ${sessionId}`, error) }
    }

    if (session !== undefined) {
      try {
        if (typeof ctx.sessions.flush === 'function') {
          await withTimeout(ctx.sessions.flush(session), 15000, `刷新会话 ${sessionId}`)
        }
      } catch (error) { warn(`刷新会话失败 ${sessionId}`, error) }

      try {
        const entry = ctx.sessions.store?.get?.(sessionId)
        if (entry !== undefined && typeof entry.detach === 'function') {
          await withTimeout(entry.detach(), 15000, `分离会话 ${sessionId}`)
        }
      } catch (error) { warn(`分离会话失败 ${sessionId}`, error) }

      // The store detach releases its hooks; explicitly close the writable
      // data and any tracker handle the persistence layer still retains.
      try {
        if (typeof session.data?.close === 'function') {
          await withTimeout(session.data.close(), 10000, `关闭会话写入 ${sessionId}`)
        }
      } catch (error) { warn(`关闭会话写入失败 ${sessionId}`, error) }
    }

    /** @type {Set<any>} */
    const writers = new Set()
    try {
      const persistence = ctx.sessionPersistence
      const direct = persistence?.tracker?.writers?.get?.(sessionId)
      if (direct !== undefined) writers.add(direct)
      const handles = persistence?.tracker?.openHandles
      if (handles !== undefined && typeof handles[Symbol.iterator] === 'function') {
        for (const handle of handles) {
          if (handle?.id === sessionId && handle?.access === 'write') writers.add(handle)
        }
      }
    } catch { /* tracker is internal */ }
    for (const writer of writers) {
      if (typeof writer?.close !== 'function') continue
      try { await withTimeout(writer.close(), 10000, `关闭会话写入 ${sessionId}`) }
      catch (error) { warn(`关闭写入失败 ${sessionId}`, error) }
    }
    try {
      const retirement = ctx.sessionPersistence?.coordinator?.retirements?.get?.(sessionId)
      if (retirement !== undefined) await withTimeout(retirement, 15000, `等待持久化收尾 ${sessionId}`)
    } catch (error) { warn(`等待持久化收尾失败 ${sessionId}`, error) }
  }

  async function detachFromRegistry(sessionId) {
    try {
      if (typeof ctx.workspaceRegistry.unarchiveSession === 'function') {
        await withTimeout(ctx.workspaceRegistry.unarchiveSession(sessionId), 8000, '移出归档集合')
      }
    } catch (error) { warn(`移出归档集合失败 ${sessionId}`, error) }
    try {
      if (typeof ctx.workspaceRegistry.unpinSession === 'function') {
        await withTimeout(ctx.workspaceRegistry.unpinSession(sessionId), 8000, '移出置顶集合')
      }
    } catch (error) { warn(`移出置顶集合失败 ${sessionId}`, error) }

    let entities = []
    try { entities = ctx.workspaceRegistry.list() } catch { entities = [] }
    for (const entity of entities) {
      let ids = []
      try { ids = entity?.record?.sessionIds ?? [] } catch { ids = [] }
      if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
      if (typeof entity.detachSession !== 'function') continue
      try { await withTimeout(entity.detachSession(sessionId), 8000, '解除工作区登记') }
      catch (error) { warn(`解除工作区登记失败 ${sessionId}`, error) }
    }

    // Some newer registries keep the archive/pin sets only behind their state
    // helpers; use them as a belt-and-braces cleanup when available.
    try {
      const setState = typeof ctx.workspaceRegistry.setState === 'function'
      const requireState = typeof ctx.workspaceRegistry.requireState === 'function'
      if (!setState || !requireState) return
      const applyState = async () => {
        const state = ctx.workspaceRegistry.requireState()
        const archived = Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds : []
        const pinned = Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds : []
        if (!archived.includes(sessionId) && !pinned.includes(sessionId)) return
        await ctx.workspaceRegistry.setState({
          ...state,
          archivedSessionIds: archived.filter((id) => id !== sessionId),
          pinnedSessionIds: pinned.filter((id) => id !== sessionId),
        })
      }
      if (typeof ctx.workspaceRegistry.enqueueOperation === 'function') {
        await withTimeout(ctx.workspaceRegistry.enqueueOperation(applyState), 8000, '更新工作区状态')
      } else {
        await withTimeout(applyState(), 8000, '更新工作区状态')
      }
    } catch (error) { warn(`更新工作区状态失败 ${sessionId}`, error) }
  }

  /** @param {string} sessionId @param {string | undefined} keepCopyTo */
  async function dropProjection(sessionId, keepCopyTo) {
    const file = projectionFileOf(sessionId)
    let bytes
    if (keepCopyTo !== undefined) {
      try { bytes = await readFile(file) } catch { bytes = undefined }
    }
    try {
      const cache = ctx.sessionProjectionCache
      let table
      try { table = typeof cache?.requireTable === 'function' ? cache.requireTable() : cache?.table } catch { table = undefined }
      if (table !== undefined && typeof table.delete === 'function') {
        await withTimeout(table.delete(sessionId), 8000, '删除投影缓存')
      }
    } catch (error) { warn(`删除投影缓存失败 ${sessionId}`, error) }
    if (bytes !== undefined && keepCopyTo !== undefined) {
      try {
        await mkdir(dirname(keepCopyTo), { recursive: true })
        await writeFile(keepCopyTo, bytes)
      } catch (error) { warn(`备份投影缓存失败 ${sessionId}`, error) }
    }
    try { await rm(file, { force: true }) } catch (error) { warn(`删除投影缓存文件失败 ${sessionId}`, error) }
  }

  /** @param {string} sessionId @param {string} from */
  async function restoreProjection(sessionId, from) {
    if (!(await pathExists(from))) return
    try {
      await mkdir(dirname(projectionFileOf(sessionId)), { recursive: true })
      await copyFile(from, projectionFileOf(sessionId))
    } catch (error) { warn(`恢复投影缓存失败 ${sessionId}`, error) }
  }

  // --------------------------------------------------------------- operations

  /**
   * @param {string} sessionId
   * @param {{ keepCopy: boolean, overwrite: boolean }} options
   */
  async function removeSession(sessionId, options) {
    assertSessionId(sessionId)
    let directory = await sessionDirOf(sessionId)
    let trashed
    if (directory === undefined) {
      const found = await findEntry(sessionId)
      if (found.entry !== undefined) {
        trashed = found.entry
        directory = joinInside(TRASH_ROOT, join(found.entry.id, 'session'))
      }
    }
    if (directory === undefined) {
      throw Object.assign(new Error('找不到该会话的磁盘文件，可能已被删除'), { code: 'session-not-found' })
    }
    if (!insideSessions(directory) && trashed === undefined) {
      throw Object.assign(new Error('会话目录不在 sessions 根目录内，拒绝删除'), { code: 'unsafe-path' })
    }
    const title = trashed?.title ?? await titleOf(sessionId)
    const workspace = workspaceOf(sessionId) ?? (trashed?.workspaceId === undefined ? undefined : { id: trashed.workspaceId, record: { path: trashed.workspacePath, title: trashed.workspaceTitle } })
    const sizeBytes = await treeSize(directory)

    return serialize(`session:${sessionId}`, async () => {
      await quiesce(sessionId)
      await detachFromRegistry(sessionId)

      if (!options.keepCopy) {
        if (trashed !== undefined) {
          await shredTree(directory, options.overwrite)
          await rm(joinInside(TRASH_ROOT, join(trashed.id, 'projection.json')), { force: true })
          await rm(joinInside(TRASH_ROOT, trashed.id), { recursive: true, force: true })
          const index = await readIndex()
          index.entries = index.entries.filter((candidate) => candidate.id !== trashed.id)
          await writeIndex(index)
          return { mode: 'shred', sessionId, title, sizeBytes, overwrite: options.overwrite }
        }
        await dropProjection(sessionId, undefined)
        await shredTree(directory, options.overwrite)
        return { mode: 'shred', sessionId, title, sizeBytes, overwrite: options.overwrite }
      }

      const entryId = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${sessionId}`
      if (trashed !== undefined) {
        throw Object.assign(new Error('该会话已在回收站中'), { code: 'already-trashed' })
      }
      const recordDir = joinInside(TRASH_ROOT, entryId)
      const target = join(recordDir, 'session')
      const projectionCopy = join(recordDir, 'projection.json')
      if (await pathExists(target)) {
        throw Object.assign(new Error('回收站条目已存在，请重试'), { code: 'entry-exists' })
      }

      await dropProjection(sessionId, projectionCopy)
      await moveDirectory(directory, target)

      const entry = {
        id: entryId,
        sessionId,
        title,
        deletedAt: Date.now(),
        sizeBytes,
        originalDir: directory,
        workspaceId: workspace?.id,
        workspacePath: workspace?.record?.path ?? workspace?.path,
        workspaceTitle: workspace?.record?.title ?? workspace?.title,
        mode: 'trash',
      }
      try {
        const index = await readIndex()
        index.entries = index.entries.filter((candidate) => candidate.id !== entryId && candidate.sessionId !== sessionId)
        index.entries.push(entry)
        await writeIndex(index)
      } catch (error) {
        // Do not leave a moved directory with no index record.
        try { await moveDirectory(target, directory) } catch { /* best effort */ }
        throw error
      }
      return { mode: 'trash', entryId, sessionId, title, sizeBytes }
    })
  }

  /** @param {string} key */
  async function findEntry(key) {
    const index = await readIndex()
    return {
      index,
      entry: index.entries.find((candidate) => candidate.sessionId === key || candidate.id === key),
    }
  }

  /** @param {string} key */
  async function restore(key) {
    assertSessionId(key)
    return serialize(`restore:${key}`, async () => {
      const { index, entry } = await findEntry(key)
      if (entry === undefined) {
        throw Object.assign(new Error('回收站里没有这个会话'), { code: 'entry-not-found' })
      }
      const source = joinInside(TRASH_ROOT, join(entry.id, 'session'))
      if (!(await pathExists(source))) {
        throw Object.assign(new Error('回收站条目缺少会话文件'), { code: 'entry-incomplete' })
      }
      const destination = entry.originalDir
      if (!insideSessions(destination)) {
        throw Object.assign(new Error('记录的原始路径不安全，已停止恢复'), { code: 'unsafe-path' })
      }
      if (await pathExists(destination)) {
        throw Object.assign(new Error('原始目录已被占用，无法恢复'), { code: 'target-exists' })
      }
      if (ctx.sessions.get(entry.sessionId) !== undefined) {
        throw Object.assign(new Error('目标会话仍在运行，无法恢复'), { code: 'session-exists' })
      }
      try {
        const persisted = await ctx.sessionPersistence.stat(entry.sessionId)
        const path = persisted?.location?.path
        if (isNonEmptyString(path) && existsSync(path)) {
          throw Object.assign(new Error('已存在同 ID 会话文件，无法恢复'), { code: 'session-exists' })
        }
      } catch (error) {
        if (/** @type {any} */ (error)?.code === 'session-exists') throw error
      }
      if (workspaceOf(entry.sessionId) !== undefined) {
        throw Object.assign(new Error('工作区账目中已有同 ID 会话，无法恢复'), { code: 'session-exists' })
      }

      await moveDirectory(source, destination)
      await restoreProjection(entry.sessionId, joinInside(TRASH_ROOT, join(entry.id, 'projection.json')))

      let workspace
      try {
        workspace = entry.workspaceId !== undefined ? ctx.workspaceRegistry.get(entry.workspaceId) : undefined
      } catch { workspace = undefined }
      if (workspace === undefined) {
        try {
          const parent = dirname(destination)
          workspace = ctx.workspaceRegistry.list().find((entity) =>
            (entity?.record?.path ?? entity?.path) === parent)
        } catch { workspace = undefined }
      }
      if (workspace !== undefined && typeof workspace.attachSession === 'function') {
        try {
          await withTimeout(workspace.attachSession(entry.sessionId), 10000, '恢复工作区登记')
        } catch (error) {
          // Put it back in the trash rather than leave a half-restored session.
          await moveDirectory(destination, source).catch(() => {})
          throw Object.assign(new Error(`恢复工作区登记失败：${errorMessage(error)}`), { code: 'attach-failed' })
        }
      }

      index.entries = index.entries.filter((candidate) => candidate.id !== entry.id)
      await writeIndex(index)
      await rm(joinInside(TRASH_ROOT, entry.id), { recursive: true, force: true })
      return {
        sessionId: entry.sessionId,
        title: entry.title ?? '',
        workspaceId: workspace?.id,
        workspaceFound: workspace !== undefined,
      }
    })
  }

  /** @param {string} key */
  async function purgeEntry(key) {
    assertSessionId(key)
    return serialize(`purge:${key}`, async () => {
      const { index, entry } = await findEntry(key)
      if (entry === undefined) {
        throw Object.assign(new Error('回收站里没有这个会话'), { code: 'entry-not-found' })
      }
      await shredTree(joinInside(TRASH_ROOT, entry.id), true)
      index.entries = index.entries.filter((candidate) => candidate.id !== entry.id)
      await writeIndex(index)
      return { sessionId: entry.sessionId, title: entry.title ?? '' }
    })
  }

  async function emptyTrash() {
    const index = await readIndex()
    let removed = 0
    for (const entry of index.entries) {
      try {
        await shredTree(joinInside(TRASH_ROOT, entry.id), true)
        removed += 1
      } catch (error) { warn(`清空条目失败 ${entry.id}`, error) }
    }
    await writeIndex({ version: INDEX_VERSION, entries: [] })
    return { removed }
  }

  async function cleanupExpired() {
    if (retentionMs <= 0) return { removed: 0 }
    const index = await readIndex()
    const cutoff = Date.now() - retentionMs
    const expired = index.entries.filter((entry) => typeof entry.deletedAt === 'number' && entry.deletedAt < cutoff)
    if (expired.length === 0) return { removed: 0 }
    for (const entry of expired) {
      try {
        await shredTree(joinInside(TRASH_ROOT, entry.id), true)
      } catch (error) { warn(`清理过期条目失败 ${entry.id}`, error) }
    }
    index.entries = index.entries.filter((entry) => !expired.some((candidate) => candidate.id === entry.id))
    await writeIndex(index)
    return { removed: expired.length }
  }

  async function listTrash() {
    await cleanupExpired()
    const index = await readIndex()
    const entries = []
    for (const entry of index.entries) {
      if (!(await pathExists(joinInside(TRASH_ROOT, join(entry.id, 'session'))))) continue
      entries.push({
        id: entry.id,
        sessionId: entry.sessionId,
        title: entry.title ?? '',
        deletedAt: entry.deletedAt,
        sizeBytes: entry.sizeBytes ?? 0,
        workspace: entry.workspaceTitle ?? '',
        workspacePath: entry.workspacePath ?? '',
        originalDir: entry.originalDir,
      })
    }
    entries.sort((left, right) => (right.deletedAt ?? 0) - (left.deletedAt ?? 0))
    return {
      entries,
      totalBytes: entries.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0),
      retentionDays,
      trashRoot: TRASH_ROOT,
    }
  }

  // ----------------------------------------------------------------- metrics

  function metricsFor(session) {
    let rounds = 0
    let steps = 0
    let usage = null
    let messages = 0
    try {
      for (const event of session.ownEvents()) {
        if (event.type === 'turn/start') rounds += 1
        else if (event.type === 'step/start') steps += 1
        else if (event.type === 'assistant/message' && event.data?.usage) usage = event.data.usage
        else if (event.type === 'user/message') messages += 1
      }
    } catch { /* detached */ }
    return { rounds, steps, usage, messages }
  }

  function contextWindowOf(session) {
    try {
      const window = session.requestContext()?.contextWindow
      if (typeof window === 'number' && window > 0) return window
    } catch { /* no request context yet */ }
    return DEFAULT_CONTEXT_WINDOW
  }

  function tokensOf(usage) {
    if (usage === null || typeof usage !== 'object') return 0
    return Math.max(0,
      (typeof usage.inputTokens === 'number' ? usage.inputTokens : 0)
      + (typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0))
  }

  function levelOf(value, levels) {
    if (value >= levels.urgent) return 'urgent'
    if (value >= levels.soft) return 'soft'
    if (value >= levels.watch) return 'watch'
    return 'normal'
  }

  function continuityOf(session) {
    const raw = metricsFor(session)
    const contextTokens = tokensOf(raw.usage)
    const contextWindow = contextWindowOf(session)
    const contextRatio = contextWindow > 0 ? Math.min(1, contextTokens / contextWindow) : 0
    const levels = {
      rounds: levelOf(raw.rounds, thresholds.rounds),
      steps: levelOf(raw.steps, thresholds.steps),
      contextRatio: levelOf(contextRatio, thresholds.contextRatio),
      contextTokens: levelOf(contextTokens, thresholds.contextTokens),
    }
    const level = Object.values(levels).reduce((worst, current) =>
      LEVEL_RANK[current] > LEVEL_RANK[worst] ? current : worst, 'normal')
    return {
      sessionId: session.id,
      rounds: raw.rounds,
      steps: raw.steps,
      messages: raw.messages,
      contextTokens,
      contextWindow,
      contextRatio,
      level,
      levels,
      thresholds,
    }
  }

  function ensureStats(session) {
    let entry = stats.get(session.id)
    if (entry === undefined) {
      const raw = metricsFor(session)
      entry = {
        rounds: raw.rounds,
        steps: raw.steps,
        baselineRounds: raw.rounds,
        baselineSteps: raw.steps,
        usage: raw.usage,
        completed: 0,
        armedAt: Date.now(),
      }
      stats.set(session.id, entry)
    }
    return entry
  }

  /** @param {any} entry */
  function levelFromStats(entry) {
    const session = ctx.sessions.get(entry.id)
    if (session === undefined) return 'normal'
    const contextTokens = tokensOf(entry.usage)
    const contextWindow = contextWindowOf(session)
    const contextRatio = contextWindow > 0 ? Math.min(1, contextTokens / contextWindow) : 0
    const rounds = entry.rounds - entry.baselineRounds
    const steps = entry.steps - entry.baselineSteps
    return {
      rounds: levelOf(rounds, thresholds.rounds),
      steps: levelOf(steps, thresholds.steps),
      contextRatio: levelOf(contextRatio, thresholds.contextRatio),
      contextTokens: levelOf(contextTokens, thresholds.contextTokens),
      contextRatioValue: contextRatio,
      contextTokensValue: contextTokens,
    }
  }

  // ----------------------------------------------------------------- handoff

  function handoffDirectory(cwd) {
    return join(cwd, '.dsh', 'handoffs')
  }

  function buildHandoff(session, metrics, reason) {
    const cwd = isNonEmptyString(session.header?.cwd) ? session.header.cwd : process.cwd()
    const events = (() => {
      try { return session.ownEvents() } catch { return [] }
    })()
    const users = []
    const assistants = []
    const toolCalls = new Map()
    const toolResults = []
    for (const event of events) {
      if (event.type === 'user/message') {
        const text = contentText(event.data?.message?.content ?? event.data?.content)
        if (isMeaningfulUserText(text)) users.push(text)
      } else if (event.type === 'assistant/message') {
        const text = contentText(event.data?.message?.content)
        if (text !== '') assistants.push(text)
      } else if (event.type === 'tool/call') {
        toolCalls.set(event.data?.callId, event.data?.name)
      } else if (event.type === 'tool/result') {
        const name = toolCalls.get(event.data?.message?.toolCallId) ?? 'tool'
        toolResults.push({ name, isError: event.data?.message?.isError === true })
      }
    }
    const goal = users[0] ?? '（会话中没有可提取的用户目标）'
    const lastAssistant = assistants.at(-1) ?? ''
    const decisions = []
    for (const text of assistants.slice(-12)) {
      for (const line of text.split(/\r?\n/u)) {
        if (/(决定|选择|采用|方案|结论|decision|decided|chose)/iu.test(line) && line.trim().length > 4) {
          decisions.push(oneLine(line, 260))
        }
      }
    }
    const uniqueDecisions = [...new Set(decisions)].slice(-5)
    const files = []
    const completed = []
    for (const event of events) {
      if (event.type !== 'tool/call') continue
      const raw = event.data?.arguments
      if (typeof raw !== 'string') continue
      try {
        const parsed = JSON.parse(raw)
        const candidate = parsed?.file_path ?? parsed?.path ?? parsed?.target ?? parsed?.source
        if (isNonEmptyString(candidate) && !candidate.startsWith('http')) {
          files.push(candidate)
          if (['edit', 'write', 'apply_patch'].includes(event.data?.name)) {
            completed.push(`- [x] 修改 \`${oneLine(candidate, 180)}\``)
          }
        }
      } catch { /* not a file tool */ }
    }
    const uniqueFiles = [...new Set(files)].slice(-12)
    const uniqueCompleted = [...new Set(completed)].slice(-10)
    const pending = users.at(-1) ?? '（无待办记录）'
    const verification = toolResults.slice(-8).map((result) =>
      `- ${result.isError ? '✗' : '✓'} ${result.name}`)

    return [
      `# 会话交接：${oneLine(goal.split(/\r?\n/u)[0] ?? goal, 80)}`,
      '',
      `- 交接时间：${new Date().toISOString()}`,
      `- 原会话：\`${session.id}\``,
      `- 原工作目录：\`${cwd}\``,
      `- 触发原因：${reason}`,
      `- 轮数：${metrics.rounds}；累计步数：${metrics.steps}；上下文：${metrics.contextTokens} / ${metrics.contextWindow}（${(metrics.contextRatio * 100).toFixed(1)}%）`,
      '',
      '## 目标',
      '',
      goal,
      '',
      '## 现状',
      '',
      `交接时已进行 ${metrics.rounds} 轮、${metrics.steps} 步。这里是最近一轮的收尾摘要，不是完整对话：`,
      '',
      lastAssistant === '' ? '（尚无助手输出）' : lastAssistant.slice(-1600),
      '',
      '## 已完成',
      '',
      uniqueCompleted.length === 0 ? '- （尚无已完成项）' : uniqueCompleted.join('\n'),
      '',
      '## 待办',
      '',
      `继续处理最后一条用户指令：${oneLine(pending, 600)}`,
      '',
      '如果最后一条指令已经处理完，请先检查关键文件与验证结果，再收尾。',
      '',
      '## 决策',
      '',
      uniqueDecisions.length === 0 ? '- （没有从历史中提取到显式决策）' : uniqueDecisions.map((line) => `- ${line}`).join('\n'),
      '',
      '## 关键文件',
      '',
      uniqueFiles.length === 0 ? '- （没有记录到文件路径）' : uniqueFiles.map((file) => `- \`${file}\``).join('\n'),
      '',
      '## 验证结果',
      '',
      verification.length === 0 ? '- （没有工具验证记录）' : verification.join('\n'),
      '',
      '---',
      '',
      '> 这是轻量交接包，不是聊天记录的搬运。新会话请先读取本文件，再继续工作。',
      '',
    ].join('\n')
  }

  /**
   * @param {any} session
   * @param {string} reason
   */
  async function performHandoff(session, reason) {
    if (session === undefined || session === null) throw new Error('没有可交接的会话')
    const key = `handoff:${session.id}`
    return serialize(key, async () => {
      const metrics = continuityOf(session)
      const cwd = isNonEmptyString(session.header?.cwd) ? session.header.cwd : process.cwd()
      const directory = handoffDirectory(cwd)
      await mkdir(directory, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
      const safeId = session.id.replace(/[^A-Za-z0-9._-]/gu, '_')
      const file = join(directory, `handoff-${stamp}-${safeId}.md`)
      const document = buildHandoff(session, metrics, reason)
      await writeFile(file, document, 'utf8')

      const workspace = workspaceOf(session.id)
      const created = await ctx.sessionController.create(
        workspace?.id === undefined ? { cwd } : { workspaceId: workspace.id },
      )
      const childId = created.sessionId
      handedOff.add(session.id)
      skipAutoOnce.add(childId)
      pendingOpens.push({ sessionId: childId, at: Date.now() })
      if (pendingOpens.length > 30) pendingOpens.splice(0, pendingOpens.length - 30)

      try {
        if (typeof ctx.sessionController.rename === 'function') {
          const shortTitle = oneLine(session.header?.title ?? '会话', 40)
          await withTimeout(ctx.sessionController.rename({ sessionId: childId, title: `接续：${shortTitle}` }), 8000, '命名交接会话')
        }
      } catch (error) { warn('命名交接会话失败', error) }

      const prompt = [
        '你是一个接续会话。请先读取交接文档，再继续工作：',
        '',
        `\`${file}\``,
        '',
        `交接原因：${reason}`,
        '文档里只有目标、现状、待办、决策、关键文件和验证结果；不要要求完整旧对话，也不要重复已经完成的工作。',
      ].join('\n')
      await ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: childId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, new AbortController().signal)
      return { sessionId: childId, from: session.id, path: file, reason, metrics }
    })
  }

  function maybeAutoHandoff(session) {
    if (session.id === undefined) return
    if (handedOff.has(session.id)) return
    if (skipAutoOnce.has(session.id)) {
      skipAutoOnce.delete(session.id)
      return
    }
    const entry = stats.get(session.id)
    if (entry === undefined) return
    const levels = levelFromStats({ ...entry, id: session.id })
    const worst = Object.entries(levels)
      .filter(([key]) => key !== 'contextRatioValue' && key !== 'contextTokensValue')
      .reduce((current, [, value]) => LEVEL_RANK[value] > LEVEL_RANK[current] ? value : current, 'normal')
    if (worst !== 'soft' && worst !== 'urgent') return
    handedOff.add(session.id)
    const reason = worst === 'urgent' ? 'urgent 阈值已到，收尾后交接' : 'soft 阈值已到，在安全停点交接'
    const timer = setTimeout(() => {
      const live = ctx.sessions.get(session.id)
      if (live === undefined) return
      void performHandoff(live, reason).catch((error) => {
        handedOff.delete(session.id)
        warn('自动交接失败', error)
      })
    }, 500)
    timer.unref?.()
  }

  // ------------------------------------------------------------------ tools

  const textOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'session_trash_list',
    description: '列出会话回收站中的条目：会话 ID、原工作区、删除时间、占用大小。',
    parameters: {},
    output: textOutput,
    timeoutMs: 30000,
    async execute() {
      return JSON.stringify(await listTrash(), null, 2)
    },
  })), 'dsh-session-lifecycle: trash list tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'session_restore',
    description: '按会话 ID 从回收站恢复一个会话；目标路径或同 ID 会话已存在时整条拒绝。',
    parameters: {
      sessionId: { type: 'string', required: true, description: '要恢复的会话 ID（也可传回收站条目 ID）' },
    },
    output: textOutput,
    timeoutMs: 120000,
    async execute(args) {
      const result = await restore(args.sessionId)
      pendingOpens.push({ sessionId: result.sessionId, at: Date.now() })
      return JSON.stringify(result, null, 2)
    },
  })), 'dsh-session-lifecycle: restore tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'session_handoff_now',
    description: '立即把当前会话交接出去：写交接文档、创建新会话并打开它，旧会话保留。',
    parameters: {},
    output: textOutput,
    timeoutMs: 180000,
    async execute(_args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('当前工具不在会话上下文中')
      const result = await performHandoff(session, '用户手动触发交接')
      return JSON.stringify(result, null, 2)
    },
  })), 'dsh-session-lifecycle: handoff tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'session_continuity_status',
    description: '返回当前会话的轮数、累计步数、上下文占比、token 数与连续性等级。',
    parameters: {},
    output: textOutput,
    timeoutMs: 15000,
    async execute(_args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('当前工具不在会话上下文中')
      return JSON.stringify(continuityOf(session), null, 2)
    },
  })), 'dsh-session-lifecycle: continuity tool')

  // ------------------------------------------------------------------ events

  ctx.on('session/event', (session, event) => {
    try {
      const entry = ensureStats(session)
      if (event.type === 'turn/start') entry.rounds += 1
      else if (event.type === 'step/start') entry.steps += 1
      else if (event.type === 'assistant/message' && event.data?.usage) entry.usage = event.data.usage
      else if (event.type === 'turn/end') {
        entry.completed += 1
        maybeAutoHandoff(session)
      }
    } catch (error) {
      warn('会话指标更新失败', error)
    }
  })

  // Startup cleanup must not delay host boot. Run after the first tick.
  const startupTimer = setTimeout(() => {
    void cleanupExpired().catch((error) => warn('启动清理失败', error))
  }, 2500)
  startupTimer.unref?.()

  // ------------------------------------------------------------------- HTTP

  /** @param {import('node:http').IncomingMessage} req */
  async function readBody(req) {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      if (size > MAX_BODY) throw Object.assign(new Error('请求体过大'), { code: 'bad-request' })
      chunks.push(bytes)
    }
    if (size === 0) return {}
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text === '') return {}
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('请求体必须是 JSON 对象'), { code: 'bad-request' })
    }
    return parsed
  }

  /** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
  function send(res, status, payload) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }

  /** @param {import('node:http').ServerResponse} res @param {any} error */
  function sendFailure(res, error) {
    const code = typeof error?.code === 'string' ? error.code : 'internal'
    const status = code === 'bad-request' ? 400
      : code === 'session-not-found' || code === 'entry-not-found' ? 404
        : code === 'target-exists' || code === 'session-exists' || code === 'unsafe-path'
          || code === 'entry-incomplete' || code === 'attach-failed' ? 409
          : code === 'entry-exists' ? 409 : 500
    send(res, status, { ok: false, error: errorMessage(error), code })
  }

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function handleRoute(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.startsWith(ROUTE) ? url.pathname.slice(ROUTE.length) || '/' : '/'
      const method = req.method ?? 'GET'

      if (method === 'GET' && path === '/health') {
        return send(res, 200, {
          ok: true,
          version: VERSION,
          home: HOME,
          trashRoot: TRASH_ROOT,
          retentionDays,
          thresholds,
        })
      }
      if (method === 'GET' && path === '/list') {
        return send(res, 200, { ok: true, result: await listTrash() })
      }
      if (method === 'GET' && path === '/pending-open') {
        const now = Date.now()
        while (pendingOpens.length > 0 && now - pendingOpens[0].at > 60000) pendingOpens.shift()
        const next = pendingOpens.shift()
        return send(res, 200, { ok: true, result: next === undefined ? null : { sessionId: next.sessionId } })
      }
      if (method !== 'POST') {
        return send(res, 405, { ok: false, error: '只支持 GET / POST', code: 'bad-request' })
      }
      const body = await readBody(req)
      if (path === '/trash') {
        assertSessionId(body.sessionId)
        return send(res, 200, { ok: true, result: await removeSession(body.sessionId, { keepCopy: true, overwrite: false }) })
      }
      if (path === '/purge') {
        assertSessionId(body.sessionId)
        return send(res, 200, { ok: true, result: await removeSession(body.sessionId, { keepCopy: false, overwrite: true }) })
      }
      if (path === '/restore') {
        assertSessionId(body.sessionId)
        const result = await restore(body.sessionId)
        pendingOpens.push({ sessionId: result.sessionId, at: Date.now() })
        return send(res, 200, { ok: true, result })
      }
      if (path === '/purge-entry') {
        assertSessionId(body.sessionId)
        return send(res, 200, { ok: true, result: await purgeEntry(body.sessionId) })
      }
      if (path === '/empty') {
        return send(res, 200, { ok: true, result: await emptyTrash() })
      }
      return send(res, 404, { ok: false, error: '未知接口', code: 'not-found' })
    } catch (error) {
      sendFailure(res, error)
    }
  }

  ctx.inject(['webServer'], (child) => {
    child.effect(() => child.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: handleRoute,
    }), 'dsh-session-lifecycle: http api')
  })
}
