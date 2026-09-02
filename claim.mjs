#!/usr/bin/env node
// claim.mjs — dsh-file-claim 纯逻辑核心（零 DSH 依赖，Node >= 18）
//
// 移植自 dsh-chat-import 的 dev/bin/session.mjs（661 行零依赖 CLI，16 自测），
// 语义不变：同一工作区并行多 Agent 会话的文件认领/保护协议。本模块只含纯逻辑，
// 不依赖任何 DSH 宿主服务；宿主集成（工具/事件/拦截）在 index.mjs。
//
// 协议（与 dsh-chat-import 完全一致）：
//   - claim 独占认领：他人活跃占用时拒绝；会话崩溃后心跳过期（默认 2h）视为
//     stale，可用 --force 接管（被接管者丢掉的只有认领，文件内容不受影响）。
//   - sync 刷新心跳并更新备注；每次 commit/push 后应调用一次。
//   - release 释放认领；状态绝不触碰 .git/。
//   - pending 待合并区：他人活跃占用时，把「改好的新内容 + git HEAD base」写入
//     待合并区；持有者 release（解锁）时检查提示；pending apply 用 git merge-file
//     三路合并（current × base × pending），无冲突自动落盘、冲突写标记留条目、
//     base 缺失拒盲合、apply 要求无活跃占用。
//
// 存储（0.2.0 起，工作区边车文件模式——锁状态贴着被保护的文件走，不在工作区根
// 造命名空间目录，对标 claude-code-file-locks 的 .agentlock 边车惯例）：
//   - 认领边车：<目标>.dshclaim（目标 '.' 时为仓库根 .dshclaim），JSON
//     { version, path, tag, note, startedAt, lastSeenAt, pid }，与目标同目录。
//   - 待合并边车：<目标>.dshpending/ 目录，内含 { content, base, meta.json }。
//   - 审计：仓库根 .dsh-file-claim.audit.jsonl（工作区全局，追加式）。
//   - 互斥锁：仓库根 .dsh-file-claim.lock（瞬态，'wx' 独占创建）。
//   认领覆盖探测 = 精确 + 祖先逐级存在性检查 +（目标是目录时）子树边车扫描；
//   枚举类操作（status/sync/prune/release --all）递归扫描工作区，跳过 .git/ 与
//   node_modules/（写面守卫对这两处路径仍按精确/祖先探测生效，只是不出现在枚举里）。
//
// 身份默认取环境变量 DSH_SESSION_ID（DSH 注入，每个 Agent 会话唯一），
// 可用 --as <tag> 覆盖。测试用 ctx.repoRoot / ctx.now / ctx.mergeFile 注入。
//
// 用法速查：
//   node claim.mjs new
//   node claim.mjs sync --note "做什么"
//   node claim.mjs claim <path>... [--note ".."] [--force]
//   node claim.mjs release [<path>... | --all]
//   node claim.mjs status | who <path>...
//   node claim.mjs prune | drop <tag> [--force]
//   node claim.mjs audit [n]                       # 查看最近 n 条操作审计（默认 10）
//   node claim.mjs pending <path> <内容文件|-表示stdin>   # 写入待合并区
//   node claim.mjs pending list | show <path> | apply <path> | drop <path>

import { open, readFile, rename, stat, unlink, writeFile, mkdir, copyFile, readdir, appendFile, rmdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, relative, resolve, sep, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { rmSync, existsSync } from 'node:fs'

// 默认仓库根 = 本模块所在目录（CLI 直跑语义）；宿主集成时由 index.mjs 传 ctx.repoRoot。
const MODULE_ROOT = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]+$/, '')
const DEFAULT_STALE_MS = 2 * 60 * 60 * 1000 // 心跳 2 小时未刷新 → stale
const LOCK_TIMEOUT_MS = 10_000
const LOCK_POLL_MS = 100
const LOCK_STALE_MS = 60_000

const LOCK_FILE = '.dsh-file-claim.lock'
const AUDIT_FILE = '.dsh-file-claim.audit.jsonl'
const CLAIM_SUFFIX = '.dshclaim'
const PENDING_SUFFIX = '.dshpending'
// 旧中央注册表目录（≤0.1.7 平铺 / 未发布 0.2.0 的 .dsh/ 形态），迁移后不再读写。
const LEGACY_DIRS = ['.dsh-file-claim', join('.dsh', 'dsh-file-claim')]
// 枚举扫描跳过的目录（写面守卫对这两处仍按精确/祖先探测生效）。
const SKIP_DIRS = new Set(['.git', 'node_modules'])

export function staleMsOf(env) {
  const n = Number(env.DSH_SESSION_STALE_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_MS
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 路径 ----------

// 把用户输入（相对/绝对/Windows 或 POSIX 风格）归一化为仓库根相对路径，
// 统一用 '/' 分隔；越出仓库根返回 null。'.' 表示整仓库。
export function normPath(input, repoRoot) {
  const raw = String(input).trim().replace(/^"|"$/g, '')
  if (!raw) return null
  if (raw === '.') return '.'
  const abs = resolve(repoRoot, raw)
  if (abs !== repoRoot && !abs.startsWith(repoRoot + sep)) return null
  const rel = relative(repoRoot, abs).replace(/\\/g, '/')
  return rel === '' ? '.' : rel
}

// 两个认领是否重叠：'.' 覆盖一切；目录认领覆盖其下所有路径；大小写不敏感
// （Windows 文件系统不区分大小写）。
export function claimsOverlap(a, b) {
  if (a === '.' || b === '.') return true
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
}

export function pathConflict(claimed, wanted) {
  return claimed.some((c) => wanted.some((w) => claimsOverlap(c, w)))
}

// rel 的逐级祖先（含 '.'），如 'a/b/c.md' → ['a', 'a/b', '.']；'.' → []。
function ancestorsOf(rel) {
  if (rel === '.') return []
  const parts = rel.split('/')
  const out = []
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'))
  out.push('.')
  return out
}

// ---------- 边车路径与读写 ----------

export function claimSidecarPath(repoRoot, rel) {
  return rel === '.' ? join(repoRoot, CLAIM_SUFFIX) : join(repoRoot, rel + CLAIM_SUFFIX)
}

export function pendingSidecarDir(repoRoot, rel) {
  return join(repoRoot, rel + PENDING_SUFFIX)
}

// 读单个认领边车：无 → null；损坏 → 抛错（大声，不静默吞）。
export async function readClaim(repoRoot, rel) {
  const file = claimSidecarPath(repoRoot, rel)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  let d
  try {
    d = JSON.parse(raw)
  } catch {
    throw new Error('认领边车损坏：' + file)
  }
  if (!d || typeof d !== 'object' || typeof d.tag !== 'string') {
    throw new Error('认领边车损坏：' + file)
  }
  return d
}

async function writeClaim(repoRoot, rel, data) {
  const file = claimSidecarPath(repoRoot, rel)
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + randomBytes(4).toString('hex')
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  await rename(tmp, file)
}

async function removeClaim(repoRoot, rel) {
  const file = claimSidecarPath(repoRoot, rel)
  try {
    await unlink(file)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  await pruneEmptyDirs(repoRoot, dirname(file))
}

// 移除后清理空父目录（仅限仓库根内、且为空），避免为不存在的目标留下空壳目录。
async function pruneEmptyDirs(repoRoot, dir) {
  const rootResolved = resolve(repoRoot)
  let cur = resolve(dir)
  while (cur !== rootResolved && cur.startsWith(rootResolved + sep)) {
    try {
      await rmdir(cur) // 只删空目录；非空抛 ENOTEMPTY → 停止
    } catch {
      break
    }
    cur = dirname(cur)
  }
}

// 递归收集认领边车 [{ rel, data }]；跳过 .git/、node_modules/ 与 *.dshpending/ 目录。
async function walkClaimSidecars(walkRoot, baseRoot) {
  const out = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.endsWith(PENDING_SUFFIX)) continue
        await walk(full)
      } else if (e.name.endsWith(CLAIM_SUFFIX)) {
        const rel = relative(baseRoot, full).replace(/\\/g, '/').slice(0, -CLAIM_SUFFIX.length)
        const data = await readClaim(baseRoot, rel === '' ? '.' : rel)
        if (data) out.push({ rel: rel === '' ? '.' : rel, data })
      }
    }
  }
  await walk(walkRoot)
  return out
}

// 探测与 target 重叠的全部认领边车（精确 + 祖先 + 目录目标的子树），返回 [{ rel, data }]。
async function probeOverlapping(repoRoot, target) {
  const out = []
  const seen = new Set()
  for (const p of [target, ...ancestorsOf(target)]) {
    const data = await readClaim(repoRoot, p)
    if (data && !seen.has(p)) {
      out.push({ rel: p, data })
      seen.add(p)
    }
  }
  const fullTarget = target === '.' ? repoRoot : join(repoRoot, target)
  let isDir = false
  try {
    isDir = (await stat(fullTarget)).isDirectory()
  } catch {
    isDir = false
  }
  if (target === '.' || isDir) {
    for (const { rel, data } of await walkClaimSidecars(fullTarget, repoRoot)) {
      if (!seen.has(rel)) {
        out.push({ rel, data })
        seen.add(rel)
      }
    }
  }
  return out
}

// ---------- 会话身份与存活判定 ----------

// 进程存活检查（跨平台）：pid 存在返回 true（EPERM = 存在但无权限发信号，也算存活）。
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

// 孤儿边车：记录了 pid 且该进程已死 → 崩溃/强杀残留，**不等 staleMs 立即清除**。
// 进程级身份是对「异常中断快速自愈」的补充：认领时对冲突路径就地清扫，prune/sync 全量清扫；
// 无 pid 的旧记录仍走 stale 慢速兜底。
function isOrphan(data) {
  return Number.isInteger(data.pid) && data.pid > 0 && !isPidAlive(data.pid)
}

// 活跃判定：心跳未过期（与 0.1.7 一致，以 lastSeenAt 为准）。
function isActive(data, now, staleMs) {
  return now - (Number(data.lastSeenAt) || 0) <= staleMs
}

// 阻断判定：活跃（心跳未过期）且非孤儿（pid 已死 → 崩溃残留，立即失效不等 stale）。
function blocksAsActive(data, now, staleMs) {
  return !isOrphan(data) && isActive(data, now, staleMs)
}

export function resolveTag(argv, env) {
  const idx = argv.indexOf('--as')
  const v = idx !== -1 ? argv[idx + 1] : undefined
  if (v && !v.startsWith('-')) return v
  return env.DSH_SESSION_ID || null
}

function fmtTime(ts) {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function fmtDuration(ms) {
  const m = Math.round(ms / 60000)
  return m < 1 ? '不足 1 分钟' : m < 60 ? m + ' 分钟' : Math.round(m / 60) + ' 小时'
}

// ---------- 互斥锁（'wx' 独占创建，跨进程原子；仓库根 .dsh-file-claim.lock） ----------

async function acquireLock(repoRoot) {
  await mkdir(repoRoot, { recursive: true })
  const lockPath = join(repoRoot, LOCK_FILE)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx')
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
      await fh.close()
      return
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try {
        const st = await stat(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {}) // 上次进程崩溃残留的锁
          continue
        }
      } catch {
        continue // 锁刚被释放
      }
      if (Date.now() > deadline) {
        throw new Error('等待会话锁超时（' + lockPath + ' 被占用）')
      }
      await sleep(LOCK_POLL_MS)
    }
  }
}

async function releaseLock(repoRoot) {
  await unlink(join(repoRoot, LOCK_FILE)).catch(() => {})
}

async function withLock(repoRoot, fn) {
  await acquireLock(repoRoot)
  try {
    return await fn()
  } finally {
    await releaseLock(repoRoot)
  }
}

// ---------- 旧中央注册表读取（≤0.1.7 / 未发布 0.2.0，仅供守卫只读兼容与迁移） ----------

export async function loadRegistry(stateDir) {
  await mkdir(stateDir, { recursive: true })
  try {
    const raw = await readFile(join(stateDir, 'registry.json'), 'utf8')
    const reg = JSON.parse(raw)
    if (!reg || typeof reg !== 'object' || typeof reg.sessions !== 'object') {
      throw new Error('registry.json 结构损坏')
    }
    return reg
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, sessions: {} }
    throw e
  }
}

// 仍含 registry.json 的旧中央目录（迁移标记改名后即不再返回）。
export function legacyRegistryDirs(repoRoot) {
  return LEGACY_DIRS.map((d) => join(repoRoot, d)).filter((d) => existsSync(join(d, 'registry.json')))
}

// 一次性迁移：旧中央目录 → 边车形态。持仓库根锁；registry.json 改名 registry.json.migrated
// 作幂等标记（旧目录其余内容保留，供人工核对后删除）。返回写入的认领边车数。
export async function migrateLegacyDir(repoRoot, legacyDir, now) {
  return withLock(repoRoot, async () => {
    const regPath = join(legacyDir, 'registry.json')
    if (!existsSync(regPath)) return { count: 0 }
    const reg = JSON.parse(await readFile(regPath, 'utf8'))
    let count = 0
    for (const [tag, s] of Object.entries(reg.sessions || {})) {
      for (const c of s.claims || []) {
        const n = normPath(c, repoRoot)
        if (n === null) continue
        await writeClaim(repoRoot, n, {
          version: 1,
          path: n,
          tag,
          note: s.note || '',
          startedAt: s.startedAt || now,
          lastSeenAt: s.lastSeenAt || now,
          pid: s.pid,
        })
        count++
      }
    }
    await migrateLegacyPending(repoRoot, legacyDir)
    await migrateLegacyAudit(repoRoot, legacyDir, now)
    await rename(regPath, regPath + '.migrated')
    return { count }
  })
}

async function migrateLegacyPending(repoRoot, legacyDir) {
  const root = join(legacyDir, 'pending')
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        await walk(full)
      } else if (e.name === 'meta.json') {
        const rel = relative(root, dir).replace(/\\/g, '/')
        const dest = pendingSidecarDir(repoRoot, rel)
        await mkdir(dest, { recursive: true })
        await copyFile(full, join(dest, 'meta.json'))
        await copyFile(join(dir, 'content'), join(dest, 'content')).catch(() => {}) // 缺 content/base 不阻断迁移
        await copyFile(join(dir, 'base'), join(dest, 'base')).catch(() => {})
      }
    }
  }
  await walk(root)
}

async function migrateLegacyAudit(repoRoot, legacyDir, now) {
  const src = join(legacyDir, 'audit.jsonl')
  let lines = []
  try {
    lines = (await readFile(src, 'utf8')).split('\n').filter(Boolean)
  } catch {
    lines = []
  }
  const migratedBy = legacyDir ? legacyDir.replace(/\\/g, '/').split('/').pop() : ''
  const marker = JSON.stringify({ at: now, tag: '', type: 'migrate', path: migratedBy })
  await appendFile(join(repoRoot, AUDIT_FILE), [...lines, marker].join('\n') + '\n', 'utf8')
}

// ---------- 操作审计（.dsh-file-claim.audit.jsonl，append 一行一个事件） ----------
//
// 记录业务变更（claim/release/接管/pending 写·apply·drop/prune/drop/迁移），供追溯与
// 崩溃后核对。心跳（sync）不记——避免噪音。审计是附加记录，不参与协议语义；
// 写入失败不阻断操作（append 单行原子，失败只会丢这一条）。
// 文件超过 auditMaxBytes（默认 1MB）时轮转：保留最近一半条目 + 新条目，防止无限增长
// （调用方持有独占锁，读-截断-写安全）。

const DEFAULT_AUDIT_MAX_BYTES = 1024 * 1024

export async function appendAudit(ctx, entry) {
  try {
    const file = join(ctx.repoRoot, AUDIT_FILE)
    const st = await stat(file).catch(() => null)
    if (st && st.size > (ctx.auditMaxBytes || DEFAULT_AUDIT_MAX_BYTES)) {
      const raw = await readFile(file, 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      const keep = lines.slice(-Math.max(1, Math.floor(lines.length / 2)))
      const tmp = file + '.tmp'
      await writeFile(tmp, keep.join('\n') + '\n' + JSON.stringify(entry) + '\n', 'utf8')
      await rename(tmp, file)
      return null
    }
    await appendFile(file, JSON.stringify(entry) + '\n', 'utf8')
    return null
  } catch (e) {
    return '审计写入失败（不影响操作）：' + (e && e.message ? e.message : String(e))
  }
}

// 读最近 count 条审计（倒序，最新在前）；文件不存在返回 []。
export async function readAudit(repoRoot, count = 10) {
  try {
    const raw = await readFile(join(repoRoot, AUDIT_FILE), 'utf8')
    const all = raw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    return all.slice(-count).reverse()
  } catch {
    return []
  }
}

function fmtAuditEntry(e) {
  const who = e.tag ? ' ' + e.tag : ''
  const what = e.paths && e.paths.length ? ' ' + e.paths.join(', ') : e.path ? ' ' + e.path : ''
  return '  ' + fmtTime(e.at) + who + ' ' + e.type + what + (e.detail ? '（' + e.detail + '）' : '')
}

// ---------- 只读守卫 ----------

// 返回 targets 中被「其他活跃会话」认领的路径描述列表（[] = 放行）。只读，绝不写盘、
// 绝不触发迁移：边车精确/祖先/子树探测 + 未迁移旧中央 registry 一并计算。守卫自身
// 的读取错误一律吞掉（fail-open，不因本插件破坏正常写入）。
export async function guardHits(repoRoot, targets, { tag, now, staleMs }) {
  const hits = []
  for (const t of targets) {
    const n = normPath(t, repoRoot)
    if (!n) continue
    const holders = []
    try {
      for (const { data } of await probeOverlapping(repoRoot, n)) {
        if (data.tag !== tag && blocksAsActive(data, now, staleMs)) holders.push(data.tag)
      }
    } catch {
      // 边车不可读 → 该目标放行
    }
    for (const dir of legacyRegistryDirs(repoRoot)) {
      try {
        const reg = await loadRegistry(dir)
        for (const [s, sess] of Object.entries(reg.sessions || {})) {
          if (s !== tag && pathConflict(sess.claims, [n]) && now - (sess.lastSeenAt || 0) <= staleMs) holders.push(s)
        }
      } catch {
        // 旧 registry 不可读 → 放行
      }
    }
    const uniq = [...new Set(holders)]
    if (uniq.length) hits.push(n + '（' + uniq.join('、') + '）')
  }
  return hits
}

// ---------- 命令（ctx: { repoRoot, tag, now, env, staleMs }） ----------

function cmdNew() {
  return { code: 0, lines: ['s-' + randomBytes(4).toString('hex')] }
}

// 只读；边车经原子 rename 写入，读到的永远是完整版本，无需拿锁。
async function cmdStatus(ctx) {
  const all = await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot)
  const byTag = new Map()
  for (const { rel, data } of all) {
    if (!byTag.has(data.tag)) byTag.set(data.tag, [])
    byTag.get(data.tag).push({ rel, data })
  }
  const lines = []
  const tags = [...byTag.keys()]
  if (tags.length === 0) {
    lines.push('当前没有登记的会话。')
  }
  for (const t of tags.sort()) {
    const sides = byTag.get(t).sort((a, b) => a.rel.localeCompare(b.rel))
    const lastSeenAt = Math.max(...sides.map((s) => s.data.lastSeenAt || 0))
    const startedAt = Math.min(...sides.map((s) => s.data.startedAt || lastSeenAt))
    const note = sides.map((s) => s.data.note).find(Boolean) || ''
    const stale = ctx.now - lastSeenAt > ctx.staleMs
    const me = t === ctx.tag ? '（本会话）' : ''
    lines.push('会话 ' + t + ' ' + me + (stale ? ' [stale]' : ' [活跃]'))
    lines.push('  开始于 ' + fmtTime(startedAt) + '，最近心跳 ' + fmtDuration(ctx.now - lastSeenAt) + ' 前')
    if (note) lines.push('  备注：' + note)
    lines.push('  认领：' + sides.map((s) => s.rel).join(', '))
  }
  const pending = await listPendingEntries(ctx.repoRoot)
  if (pending.length > 0) {
    lines.push('')
    lines.push('待合并区（' + pending.length + ' 项，用 pending apply/show/drop 处理）：')
    for (const p of pending) lines.push('  - ' + fmtPendingMeta(p.rel, p.meta))
  }
  const recent = await readAudit(ctx.repoRoot, 3)
  if (recent.length > 0) {
    lines.push('')
    lines.push('最近审计（audit [n] 查看全部）：')
    for (const e of recent) lines.push(fmtAuditEntry(e))
  }
  return { code: 0, lines }
}

async function cmdAudit(ctx, countArg) {
  const n = countArg ? Math.min(50, Math.max(1, Number(countArg) || 10)) : 10
  const entries = await readAudit(ctx.repoRoot, n)
  if (entries.length === 0) return { code: 0, lines: ['暂无审计记录。'] }
  return { code: 0, lines: ['最近审计（' + entries.length + ' 条）：', ...entries.map(fmtAuditEntry)] }
}

async function cmdSync(ctx, opts) {
  return withLock(ctx.repoRoot, async () => {
    // 单次扫描：全量清死 pid 孤儿边车 + 刷新本会话边车心跳/备注。
    const dead = []
    const mine = []
    for (const { rel, data } of await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot)) {
      if (isOrphan(data)) {
        await removeClaim(ctx.repoRoot, rel)
        if (!dead.includes(data.tag)) dead.push(data.tag)
      } else if (data.tag === ctx.tag) {
        mine.push({ rel, data })
      }
    }
    const lines = []
    if (dead.length > 0) {
      lines.push('已清理孤儿会话（进程已退出）：' + dead.join('、'))
      await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'orphan-sweep', paths: dead })
    }
    // 无可刷新边车（无认领）时不登记会话。
    for (const { rel, data } of mine) {
      await writeClaim(ctx.repoRoot, rel, {
        ...data,
        lastSeenAt: ctx.now,
        pid: process.pid,
        note: opts.note !== undefined ? opts.note : data.note,
      })
    }
    return cmdStatus(ctx)
  })
}

async function cmdClaim(ctx, opts, paths) {
  if (paths.length === 0) {
    return { code: 1, lines: ['用法：claim <path>... [--note ".."] [--force]'] }
  }
  const normed = []
  for (const p of paths) {
    const n = normPath(p, ctx.repoRoot)
    if (n === null) return { code: 1, lines: ['拒绝认领 ' + p + '：路径越出仓库根'] }
    normed.push(n)
  }
  return withLock(ctx.repoRoot, async () => {
    const lines = []
    const orphanSwept = new Set()
    const blockers = new Map() // tag → { rels:Set, active:bool }
    for (const n of normed) {
      for (const { rel, data } of await probeOverlapping(ctx.repoRoot, n)) {
        if (data.tag === ctx.tag) continue
        if (isOrphan(data)) {
          await removeClaim(ctx.repoRoot, rel)
          orphanSwept.add(data.tag)
          continue
        }
        const b = blockers.get(data.tag) || { rels: new Set(), active: false }
        b.rels.add(rel)
        b.active = b.active || isActive(data, ctx.now, ctx.staleMs)
        blockers.set(data.tag, b)
      }
    }
    if (orphanSwept.size > 0) {
      const swept = [...orphanSwept]
      lines.push('已清理孤儿会话（进程已退出）：' + swept.join('、'))
      await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'orphan-sweep', paths: swept })
    }
    const activeBlockers = [...blockers.entries()].filter(([, b]) => b.active)
    if (activeBlockers.length > 0) {
      const who = activeBlockers.map(([t, b]) => t + '（' + [...b.rels].join(', ') + '）').join('；')
      return {
        code: 1,
        lines: [
          ...lines,
          '认领失败：' + normed.join(', ') + ' 正被活跃会话占用 —— ' + who,
          '请先 status 看占用详情；等对方 release，或对方 stale 后用 --force 接管。',
        ],
      }
    }
    const staleBlockers = [...blockers.entries()].filter(([, b]) => !b.active)
    if (staleBlockers.length > 0 && !opts.force) {
      return {
        code: 1,
        lines: [
          ...lines,
          '认领失败：' + normed.join(', ') + ' 被 stale 会话占用（' + staleBlockers.map(([t]) => t).join('、') + '）。',
          '确认对方已不在工作后可加 --force 接管。',
        ],
      }
    }
    for (const [t, b] of staleBlockers) {
      for (const rel of b.rels) await removeClaim(ctx.repoRoot, rel)
      lines.push('[接管] 已从 stale 会话 ' + t + ' 收回 ' + normed.join(', '))
    }
    // 写本会话边车（幂等合并）
    for (const n of normed) {
      const existing = await readClaim(ctx.repoRoot, n)
      const isMine = existing && existing.tag === ctx.tag
      await writeClaim(ctx.repoRoot, n, {
        version: 1,
        path: n,
        tag: ctx.tag,
        note: opts.note !== undefined ? opts.note : isMine ? existing.note : '',
        startedAt: isMine ? existing.startedAt : ctx.now,
        lastSeenAt: ctx.now,
        pid: process.pid,
      })
    }
    const mine = (await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot))
      .filter((s) => s.data.tag === ctx.tag)
      .map((s) => s.rel)
      .sort((a, b) => a.localeCompare(b.rel))
    lines.push('已认领：' + mine.join(', '), '其他会话不得修改这些文件；完成后 release。')
    const warn = await appendAudit(ctx, {
      at: ctx.now,
      tag: ctx.tag,
      type: staleBlockers.length > 0 ? 'takeover' : 'claim',
      paths: normed,
      detail: staleBlockers.length > 0 ? '接管 stale: ' + staleBlockers.map(([t]) => t).join('、') : undefined,
    })
    if (warn) lines.push('⚠️ ' + warn)
    return { code: 0, lines }
  })
}

async function cmdRelease(ctx, opts, paths) {
  return withLock(ctx.repoRoot, async () => {
    const lines = []
    const dead = []
    const mine = []
    for (const { rel, data } of await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot)) {
      if (isOrphan(data)) {
        await removeClaim(ctx.repoRoot, rel)
        if (!dead.includes(data.tag)) dead.push(data.tag)
      } else if (data.tag === ctx.tag) {
        mine.push({ rel, data })
      }
    }
    if (dead.length > 0) {
      lines.push('已清理孤儿会话（进程已退出）：' + dead.join('、'))
      await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'orphan-sweep', paths: dead })
    }
    if (mine.length === 0) {
      return { code: 0, lines: dead.length ? lines : ['本会话没有认领可释放。'] }
    }
    let toRelease = []
    if (paths.length > 0) {
      const normed = []
      for (const p of paths) {
        const n = normPath(p, ctx.repoRoot)
        if (n === null) return { code: 1, lines: ['拒绝释放 ' + p + '：路径越出仓库根'] }
        normed.push(n)
      }
      toRelease = mine.filter((s) => normed.some((n) => n === s.rel)).map((s) => s.rel)
    } else if (opts.all) {
      toRelease = mine.map((s) => s.rel)
    } else {
      return { code: 0, lines: ['未指定释放范围：release <path>... 或 release --all'] }
    }
    for (const rel of toRelease) await removeClaim(ctx.repoRoot, rel)
    const remaining = mine.filter((s) => !toRelease.includes(s.rel)).map((s) => s.rel)
    lines.push(
      '已释放：' + (toRelease.length ? toRelease.join(', ') : '（无匹配认领）'),
      remaining.length ? '剩余认领：' + remaining.join(', ') : '认领已清空。',
    )
    // 解锁检查：本次释放的路径（或指向本会话的）有待合并内容 → 自动尝试无冲突合并并提示。
    const pendingLines = await pendingUnlockCheck(ctx, toRelease, ctx.tag)
    if (pendingLines.length > 0) lines.push('', ...pendingLines)
    const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'release', paths: toRelease })
    if (warn) lines.push('⚠️ ' + warn)
    return { code: 0, lines }
  })
}

async function cmdWho(ctx, paths) {
  if (paths.length === 0) return { code: 1, lines: ['用法：who <path>...'] }
  const lines = []
  for (const p of paths) {
    const n = normPath(p, ctx.repoRoot)
    if (n === null) {
      lines.push(p + '：路径越出仓库根')
      continue
    }
    const holders = []
    for (const { data } of await probeOverlapping(ctx.repoRoot, n)) holders.push(data.tag)
    const uniq = [...new Set(holders)]
    lines.push(n + '：' + (uniq.length ? '被 ' + uniq.join('、') + ' 认领' : '无人占用'))
  }
  return { code: 0, lines }
}

async function cmdPrune(ctx) {
  return withLock(ctx.repoRoot, async () => {
    const stale = new Set()
    const orphan = new Set()
    for (const { rel, data } of await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot)) {
      if (isOrphan(data)) {
        await removeClaim(ctx.repoRoot, rel)
        orphan.add(data.tag)
      } else if (!isActive(data, ctx.now, ctx.staleMs)) {
        await removeClaim(ctx.repoRoot, rel)
        stale.add(data.tag)
      }
    }
    const staleArr = [...stale]
    const orphanArr = [...orphan]
    const lines = []
    if (staleArr.length > 0) lines.push('已清理 stale 会话：' + staleArr.join('、'))
    if (orphanArr.length > 0) lines.push('已清理孤儿会话（进程已退出）：' + orphanArr.join('、'))
    if (lines.length === 0) lines.push('没有 stale 会话。')
    if (staleArr.length > 0 || orphanArr.length > 0) {
      const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'prune', paths: [...staleArr, ...orphanArr] })
      if (warn) lines.push('⚠️ ' + warn)
    }
    return { code: 0, lines }
  })
}

async function cmdDrop(ctx, opts, target) {
  return withLock(ctx.repoRoot, async () => {
    const mine = (await walkClaimSidecars(ctx.repoRoot, ctx.repoRoot)).filter((s) => s.data.tag === target)
    if (mine.length === 0) return { code: 0, lines: ['没有会话 ' + target + '。'] }
    const active = mine.some((s) => isActive(s.data, ctx.now, ctx.staleMs))
    if (target !== ctx.tag && active && !opts.force) {
      return { code: 1, lines: [target + ' 仍活跃，drop 需要 --force（会丢弃其认领记录）。'] }
    }
    for (const { rel } of mine) await removeClaim(ctx.repoRoot, rel)
    const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'drop', path: target })
    return { code: 0, lines: warn ? ['已移除会话 ' + target + '。', '⚠️ ' + warn] : ['已移除会话 ' + target + '。'] }
  })
}

// ---------- 待合并区（pending 边车）----------
//
// 场景：会话 B 想改一个被活跃会话 A 认领的文件（如 README.md）。按协议 B 不能
// 直接改；与其干等，B 可以把「改好的新内容」写进待合并边车（<路径>.dshpending/），
// A release（解锁）时会自动检查并提示待合并内容，随后由 B（或任一会话）
// 用 `pending apply` 做三路合并落盘。
//
// 存储结构（边车，与被保护文件同目录）：
//   <relpath>.dshpending/content     待合并的新文件内容
//   <relpath>.dshpending/base        写入时 git HEAD 版本的内容（三路合并的公共祖先）
//   <relpath>.dshpending/meta.json   { pender, claimedBy, at, baseSha }

export async function loadPendingMeta(repoRoot, rel) {
  try {
    return JSON.parse(await readFile(join(pendingSidecarDir(repoRoot, rel), 'meta.json'), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}

// 递归收集 pending 边车 [{ rel, meta }]，按路径排序；无则返回 []。
export async function listPendingEntries(repoRoot) {
  const out = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name.endsWith(PENDING_SUFFIX)) {
          const rel = relative(repoRoot, full).replace(/\\/g, '/').slice(0, -PENDING_SUFFIX.length)
          try {
            out.push({ rel, meta: JSON.parse(await readFile(join(full, 'meta.json'), 'utf8')) })
          } catch {
            // 破损的 pending 边车跳过（不阻断枚举）
          }
          continue
        }
        if (SKIP_DIRS.has(e.name)) continue
        await walk(full)
      }
    }
  }
  await walk(repoRoot)
  out.sort((a, b) => a.rel.localeCompare(b.rel))
  return out
}

function fmtPendingMeta(rel, meta) {
  return rel + '（来自 ' + meta.pender + '，写入 ' + fmtTime(meta.at) + (meta.baseSha ? '，base ' + meta.baseSha.slice(0, 7) : '') + '）'
}

// 解锁检查：release 后调用。对被释放路径（或指向释放会话）的 pending 条目**自动尝试**
// 无冲突三路合并：成功落盘并清除；失败（占用/缺 base/冲突/文件缺失）保留并提示手动。
async function pendingUnlockCheck(ctx, released, releasedBy) {
  const all = await listPendingEntries(ctx.repoRoot)
  const hits = all.filter(
    (p) => p.meta.claimedBy === releasedBy || released.some((r) => p.rel === r || p.rel.startsWith(r + '/')),
  )
  if (hits.length === 0) return []
  const lines = ['⚠️ 解锁检查：以下待合并内容已处理 ——']
  for (const p of hits) {
    const r = await mergePendingEntry(ctx, p.rel)
    if (r.ok) {
      const warn = await appendAudit(ctx, {
        at: ctx.now,
        tag: ctx.tag,
        type: 'pending-apply',
        path: p.rel,
        detail: 'release 自动合并',
      })
      lines.push('  - ' + p.rel + '：已自动三路合并落盘（来自 ' + p.meta.pender + '）' + (warn ? '（⚠️ ' + warn + '）' : ''))
    } else {
      const why =
        r.reason === 'conflicts'
          ? '合并冲突（已写冲突标记）'
          : r.reason === 'no-base'
            ? '缺 base'
            : r.reason === 'no-file'
              ? '当前文件不存在'
              : r.reason === 'occupied'
                ? '仍被占用（' + r.detail + '）'
                : r.reason === 'merge-failed'
                  ? '合并失败：' + r.detail
                  : '条目不存在'
      lines.push('  - ' + fmtPendingMeta(p.rel, p.meta) + '：自动合并未执行（' + why + '）')
      lines.push('    → pending apply ' + p.rel + ' / pending show ' + p.rel + ' / pending drop ' + p.rel)
    }
  }
  return lines
}

// 对单个 pending 条目执行三路合并（须在 withLock 内调用）。返回：
//   { ok: true }                已合并落盘、条目清除（无冲突）
//   { ok: false, reason, detail? }  未完成合并（条目保留）
// reason: 'no-entry' | 'occupied' | 'no-file' | 'no-base' | 'conflicts'（已写冲突标记）| 'merge-failed'
async function mergePendingEntry(ctx, n) {
  const meta = await loadPendingMeta(ctx.repoRoot, n)
  if (!meta) return { ok: false, reason: 'no-entry' }
  const holders = []
  for (const { data } of await probeOverlapping(ctx.repoRoot, n)) {
    if (blocksAsActive(data, ctx.now, ctx.staleMs)) holders.push(data.tag)
  }
  if (holders.length > 0) return { ok: false, reason: 'occupied', detail: [...new Set(holders)].join('、') }
  const dir = pendingSidecarDir(ctx.repoRoot, n)
  const currentPath = join(ctx.repoRoot, n)
  let current
  try {
    current = await readFile(currentPath, 'utf8')
  } catch (e) {
    return { ok: false, reason: 'no-file', detail: e.code }
  }
  let base
  try {
    base = await readFile(join(dir, 'base'), 'utf8')
  } catch {
    base = null
  }
  if (base === null) return { ok: false, reason: 'no-base' }
  const other = await readFile(join(dir, 'content'), 'utf8')
  const merge = ctx.mergeFile || gitMergeFile
  // 三路合并需要真实文件路径；把 current/base/other 落到临时文件再调 merge。
  const tmp = join(tmpdir(), 'dsh-apply-' + randomBytes(4).toString('hex'))
  await mkdir(tmp, { recursive: true })
  try {
    const curF = join(tmp, 'current')
    const baseF = join(tmp, 'base')
    const otherF = join(tmp, 'other')
    await writeFile(curF, current, 'utf8')
    await writeFile(baseF, base, 'utf8')
    await writeFile(otherF, other, 'utf8')
    const res = await merge(curF, baseF, otherF)
    if (res.ok) {
      await writeFile(currentPath, res.content, 'utf8')
      await rmSync(dir, { recursive: true, force: true })
      return { ok: true }
    }
    if (res.conflicts) {
      await writeFile(currentPath, res.content, 'utf8')
      return { ok: false, reason: 'conflicts' }
    }
    return { ok: false, reason: 'merge-failed', detail: res.message || '未知错误' }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// git 三路合并（默认实现，可被 ctx.mergeFile 注入替换以便测试）。
export async function gitMergeFile(currentPath, basePath, otherPath) {
  const tmp = join(tmpdir(), 'dsh-merge-' + randomBytes(4).toString('hex'))
  await mkdir(tmp, { recursive: true })
  try {
    const cur = join(tmp, 'current')
    const base = join(tmp, 'base')
    const other = join(tmp, 'other')
    await copyFile(currentPath, cur)
    await copyFile(basePath, base)
    await copyFile(otherPath, other)
    const r = spawnSync('git', ['merge-file', '-p', cur, base, other], { encoding: 'utf8' })
    if (r.error) return { ok: false, content: '', message: 'git 调用失败：' + r.error.message }
    return {
      ok: r.status === 0,
      conflicts: r.status === 1,
      content: r.stdout || '',
      message: r.status > 1 ? (r.stderr || 'git merge-file 异常') : '',
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function gitHeadInfo(rel, repoRoot) {
  // 返回 { baseSha, base }：git HEAD 的 commit sha 与文件内容；失败返回空值（不阻断 pending）。
  try {
    const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
    if (sha.error || sha.status !== 0) return { baseSha: null, base: null }
    const show = spawnSync('git', ['show', 'HEAD:' + rel], { cwd: repoRoot, encoding: 'utf8' })
    if (show.error || show.status !== 0) return { baseSha: sha.stdout.trim() || null, base: null }
    return { baseSha: sha.stdout.trim() || null, base: show.stdout }
  } catch {
    return { baseSha: null, base: null }
  }
}

async function cmdPending(ctx, opts, sub, rest) {
  // 两种形式：
  //   写入：pending <path> <内容文件|->
  //   操作：pending list | show <path> | apply <path> | drop <path>
  if (sub === 'list') {
    const all = await listPendingEntries(ctx.repoRoot)
    if (all.length === 0) return { code: 0, lines: ['待合并区为空。'] }
    return { code: 0, lines: ['待合并内容（' + all.length + ' 项）：', ...all.map((p) => '  - ' + fmtPendingMeta(p.rel, p.meta))] }
  }

  if (sub === 'show' || sub === 'apply' || sub === 'drop') {
    if (!rest[0]) return { code: 1, lines: ['用法：pending ' + sub + ' <path>'] }
    const n = normPath(rest[0], ctx.repoRoot)
    if (n === null || n === '.') return { code: 1, lines: ['拒绝操作 ' + rest[0] + '：路径越出仓库根或为整仓库'] }

    if (sub === 'show') {
      const meta = await loadPendingMeta(ctx.repoRoot, n)
      if (!meta) return { code: 1, lines: [n + ' 没有待合并内容。'] }
      const content = await readFile(join(pendingSidecarDir(ctx.repoRoot, n), 'content'), 'utf8')
      return { code: 0, lines: [fmtPendingMeta(n, meta), '---', content, '---'] }
    }

    if (sub === 'drop') {
      return withLock(ctx.repoRoot, async () => {
        const meta = await loadPendingMeta(ctx.repoRoot, n)
        if (!meta) return { code: 1, lines: [n + ' 没有待合并内容。'] }
        await rmSync(pendingSidecarDir(ctx.repoRoot, n), { recursive: true, force: true })
        const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'pending-drop', path: n })
        return { code: 0, lines: warn ? ['已丢弃待合并内容：' + n + '（来自 ' + meta.pender + '）', '⚠️ ' + warn] : ['已丢弃待合并内容：' + n + '（来自 ' + meta.pender + '）'] }
      })
    }

    // apply：三路合并
    return withLock(ctx.repoRoot, async () => {
      const r = await mergePendingEntry(ctx, n)
      if (r.ok) {
        const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'pending-apply', path: n, detail: '已合并' })
        return { code: 0, lines: warn ? ['已合并：' + n + '（三路合并，无冲突，待合并内容已清除）。', '⚠️ ' + warn] : ['已合并：' + n + '（三路合并，无冲突，待合并内容已清除）。'] }
      }
      if (r.reason === 'no-entry') return { code: 1, lines: [n + ' 没有待合并内容。'] }
      if (r.reason === 'occupied') return { code: 1, lines: [n + ' 仍被活跃会话占用（' + r.detail + '），先等其 release 再合并。'] }
      if (r.reason === 'no-file') return { code: 1, lines: [n + ' 当前文件不存在（' + r.detail + '），无法合并。'] }
      if (r.reason === 'no-base') {
        return { code: 1, lines: [n + ' 缺少 base（写入时无 git HEAD 版本），无法自动合并——请 pending show 查看后手动处理，或 pending drop 丢弃。'] }
      }
      if (r.reason === 'conflicts') {
        const warn = await appendAudit(ctx, { at: ctx.now, tag: ctx.tag, type: 'pending-apply', path: n, detail: '冲突留标记' })
        return {
          code: 1,
          lines: warn
            ? ['合并冲突：' + n + ' —— 已写入冲突标记到工作树，请手动解决后执行 pending drop ' + n + ' 清理。', '⚠️ ' + warn]
            : ['合并冲突：' + n + ' —— 已写入冲突标记到工作树，请手动解决后执行 pending drop ' + n + ' 清理。'],
        }
      }
      return { code: 1, lines: ['合并失败：' + n + ' —— ' + (r.detail || '未知错误')] }
    })
  }

  // 写入形式：pending <path> <内容文件>（sub 是目标路径，rest[0] 是内容文件）
  const n = normPath(sub, ctx.repoRoot)
  if (n === null || n === '.') return { code: 1, lines: ['拒绝操作 ' + sub + '：路径越出仓库根或为整仓库'] }
  const contentFile = rest[0]
  if (!contentFile) return { code: 1, lines: ['用法：pending <path> <内容文件>（- 表示从 stdin 读）'] }
  return withLock(ctx.repoRoot, async () => {
    const active = []
    let anyStale = false
    for (const { data } of await probeOverlapping(ctx.repoRoot, n)) {
      if (data.tag === ctx.tag) continue
      if (blocksAsActive(data, ctx.now, ctx.staleMs)) active.push(data.tag)
      else anyStale = true
    }
    if (active.length === 0) {
      return {
        code: 1,
        lines: [n + ' 没有活跃会话占用——直接 claim 后修改即可，无需 pending。' + (anyStale ? '（对方已 stale，可 claim --force 接管）' : '')],
      }
    }
    let content
    try {
      content = contentFile === '-' ? await readFile(0, 'utf8') : await readFile(resolve(ctx.repoRoot, contentFile), 'utf8')
    } catch (e) {
      return { code: 1, lines: ['读取内容失败：' + (e && e.message ? e.message : String(e))] }
    }
    const dir = pendingSidecarDir(ctx.repoRoot, n)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'content'), content, 'utf8')
    const { baseSha, base } = await gitHeadInfo(n, ctx.repoRoot)
    if (base !== null) await writeFile(join(dir, 'base'), base, 'utf8')
    const meta = { pender: ctx.tag, claimedBy: active[0], at: ctx.now, baseSha }
    await writeFile(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
    const warn = await appendAudit(ctx, {
      at: ctx.now,
      tag: ctx.tag,
      type: 'pending-write',
      path: n,
      detail: '持有者 ' + active[0] + (baseSha ? '，base ' + baseSha.slice(0, 7) : ''),
    })
    return {
      code: 0,
      lines: [
        '已写入待合并区：' + n + '（持有者 ' + active[0] + '，' + (baseSha ? 'base ' + baseSha.slice(0, 7) : '无 base') + '）',
        '对方 release（解锁）时会提示；你也可以稍后执行：',
        '  pending apply ' + n + '（三路合并落盘）/ pending show ' + n + ' / pending drop ' + n,
        ...(warn ? ['⚠️ ' + warn] : []),
      ],
    }
  })
}

// ---------- 入口 ----------

// 解析 argv：选项可出现在任意位置；命令 = 第一个非选项 token。
export function parseArgs(argv) {
  const opts = { note: undefined, force: false, all: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--force') opts.force = true
    else if (a === '--all') opts.all = true
    else if (a === '--note') opts.note = argv[++i]
    else if (a === '--as') i++ // 身份在 resolveTag 单独解析
    else if (a.startsWith('-')) throw new Error('未知选项：' + a)
    else positional.push(a)
  }
  return { opts, positional }
}

// run(argv, ctx?) — 可测入口：ctx.repoRoot 注入仓库根（宿主集成传「当前会话工作区根」，
// 缺省取本模块目录），ctx.now 注入时钟（测试 stale），ctx.env 注入身份/超时环境变量。
export async function run(argv, ctx = {}) {
  const env = ctx.env || process.env
  const repoRoot = ctx.repoRoot || MODULE_ROOT
  const full = {
    repoRoot,
    mergeFile: ctx.mergeFile,
    tag: resolveTag(argv, env),
    now: ctx.now || Date.now(),
    env,
    staleMs: ctx.staleMs || staleMsOf(env),
    auditMaxBytes: ctx.auditMaxBytes,
  }
  const { opts, positional } = parseArgs(argv)
  const cmd = positional[0]
  const rest = positional.slice(1)
  // pending 的写/合并/丢弃是变更操作，需要身份；list/show 只读不需要。
  const needsTag = cmd === 'sync' || cmd === 'claim' || cmd === 'release' || (cmd === 'pending' && !['list', 'show'].includes(rest[0]))
  if (needsTag && !full.tag) {
    return { code: 1, lines: ['无法确定会话身份：请用 --as <tag> 指定，或设置 DSH_SESSION_ID'] }
  }
  try {
    switch (cmd) {
      case 'new': return cmdNew()
      case 'status': return cmdStatus(full)
      case 'sync': return cmdSync(full, opts)
      case 'claim': return cmdClaim(full, opts, rest)
      case 'release': return cmdRelease(full, opts, rest)
      case 'who': return cmdWho(full, rest)
      case 'prune': return cmdPrune(full)
      case 'drop': return cmdDrop(full, opts, rest[0])
      case 'audit': return cmdAudit(full, rest[0])
      case 'pending': return cmdPending(full, opts, rest[0], rest.slice(1))
      case undefined: return { code: 1, lines: ['无参数时运行 status。'] }
      default: return { code: 1, lines: ['未知命令：' + cmd] }
    }
  } catch (e) {
    return { code: 1, lines: ['错误：' + (e && e.message ? e.message : String(e))] }
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const { code, lines } = await run(argv.length === 0 ? ['status'] : argv, {})
  for (const l of lines) console.log(l)
  process.exitCode = code
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  main().catch((e) => {
    console.error('致命错误：' + (e && e.message ? e.message : String(e)))
    process.exitCode = 1
  })
}
