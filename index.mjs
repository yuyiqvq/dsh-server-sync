import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

// dsh-server-sync v1.2 —— 能共存的合并，不能共存的才问
//
// 三类数据，三种规则：
//   ① 追加型（logs/）        —— **合并**：远端内容并进本地，不覆盖、不丢弃
//   ② 只增不改（sessions/）  —— **各留一份**：同名不同内容时，把远端那份存成本地
//                               的 .remote-<设备> 副本，本地那份不动。对话永远不会被覆盖
//   ③ 单例（人格/配置/插件） —— **问**：两边都改过就停下来，你选保留哪边；
//                               选完按"删掉输的那边，再把赢的那份拷过去"执行
//
// 判定"两边都改过"靠每次同步后存的本地快照（路径 → mtime/大小）作基线。

export const name = 'server-sync'
export const inject = ['webServer']

const API_PREFIX = '/api/server-sync'

const DEFAULTS = {
  host: 'YOUR_SERVER_HOST',
  user: 'root',
  keyPath: '~/.ssh/id_ed25519',
  remoteRoot: '/opt/dsh-sync',
  autoSyncOnLoad: true,
  autoSyncDelayMs: 8000,
  timeoutMs: 300000,
  autoResolveConflicts: false,
  maxConflicts: 30,
  // ① 追加合并：行级拼接，不覆盖
  appendMerge: ['logs/'],
  // ② 各留一份：同名不同内容 → 远端存成 .remote-<设备>，本地不动
  keepBoth: ['sessions/'],
  exclude: [
    'node_modules', 'cache', '__pycache__', 'attachments', 'dsh-session-sync',
    'plugin-acorn.cjs', '.dshw-usage.json',
    '.credentials.yaml', '.bridge_headers', '.bridge_token', '.bridge_status',
    '*.pem', '*.key', 'id_rsa*', '*.bak', '*.bak-*', '*.tmp',
    '.sync-state.json', '*.remote-*',
  ],
  extraRoots: [],   // 额外要同步的目录（绝对路径）
}

function log(...a) { console.log('[server-sync]', ...a) }

function accountId() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  try {
    const text = fs.readFileSync(path.join(home, '.credentials.yaml'), 'utf8')
    const m = text.match(/deepseek-account-platform\/default:[\s\S]*?token:\s*(\S+)/)
    if (m && m[1]) return 'acc-' + createHash('sha256').update(m[1]).digest('hex').slice(0, 12)
  } catch { /* 未登录 */ }
  try {
    const dev = fs.readFileSync(path.join(home, '.anonymous-user-id'), 'utf8').trim()
    if (dev) return 'dev-' + createHash('sha256').update(dev).digest('hex').slice(0, 12)
  } catch { /* ignore */ }
  return 'dev-unknown'
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || '') + (err?.killed ? '\n(timed out)' : ''),
      })
    })
  })
}

function matchPrefix(rel, prefixes) {
  return prefixes.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p))
}

function snapshotLocal(home, excludes) {
  const out = {}
  const skipDir = new Set(['node_modules', 'cache', '__pycache__', 'attachments',
    'dsh-session-sync', '.git', '.pnpm'])
  const skipFile = (name) => excludes.some((p) => {
    if (p.includes('*')) {
      const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      return re.test(name)
    }
    return name === p
  })
  const walk = (dir, rel) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) {
        if (skipDir.has(e.name)) continue
        walk(path.join(dir, e.name), r)
      } else if (e.isFile()) {
        if (skipFile(e.name)) continue
        try {
          const st = fs.statSync(path.join(dir, e.name))
          out[r] = { mtimeMs: Math.round(st.mtimeMs), size: st.size }
        } catch { /* ignore */ }
      }
    }
  }
  walk(home, '')
  return out
}

function loadJson(f, fb) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return fb }
}
function saveJson(f, v) {
  try {
    const tmp = f + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(v), 'utf8')
    fs.renameSync(tmp, f)
  } catch { /* ignore */ }
}

function parseWouldTransfer(text) {
  const out = []
  for (const line of text.split('\n')) {
    const m = line.match(/^>f[^ ]*\s+(.+)$/)
    if (!m) continue
    const p = m[1].trim()
    if (!p || p.endsWith('/')) continue
    if (p.includes(' is newer') || p.includes('file list')) continue
    out.push(p)
  }
  return out
}

export function apply(ctx, config = {}) {
  const cfg = Object.assign({}, DEFAULTS, config)
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const account = cfg.account || accountId()
  const remoteDir = cfg.remoteRoot + '/' + account
  const remote = cfg.user + '@' + cfg.host + ':' + remoteDir
  const statePath = path.join(home, '.sync-state.json')
  const hostTag = os.hostname().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'device'
  const sshArgs = (args) => ['-i', cfg.keyPath, '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=15'].concat(args)

  let last = { at: 0, error: null, ms: 0, pending: 0 }
  let running = null
  let lastConflicts = []

  function rsyncBase(noUpdate) {
    const args = ['-az', noUpdate ? '--ignore-times' : '--update', '--no-perms', '--no-owner', '--no-group',
      '-e', 'ssh -i ' + cfg.keyPath + ' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=15',
      '--timeout', '120']
    for (const ex of cfg.exclude) args.push('--exclude=' + ex)
    return args
  }

  /** 从远端取单个文件到本地临时路径 */
  async function fetchRemote(rel) {
    const tmp = path.join('/tmp', 'dsh-sync-fetch', String(Date.now()) + '-' + Math.random().toString(36).slice(2, 6))
    fs.mkdirSync(tmp, { recursive: true })
    const target = path.join(tmp, path.basename(rel))
    const r = await run('rsync', ['-az', '-e', 'ssh -i ' + cfg.keyPath + ' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null',
      remote + '/' + rel, target], cfg.timeoutMs)
    return r.ok ? target : null
  }

  /** ① 追加合并：把远端日志里本地没有的行并进来（远端整段追加） */
  async function mergeAppend(rel) {
    const localPath = path.join(home, rel)
    const remoteFile = await fetchRemote(rel)
    if (!remoteFile) return false
    try {
      const remoteText = fs.readFileSync(remoteFile, 'utf8')
      const localText = fs.existsSync(localPath) ? fs.readFileSync(localPath, 'utf8') : ''
      const localLines = new Set(localText.split('\n').filter(Boolean))
      const extra = remoteText.split('\n').filter((l) => l && !localLines.has(l))
      if (!extra.length) return false
      const merged = localText + (localText.endsWith('\n') || !localText ? '' : '\n') + extra.join('\n') + '\n'
      fs.writeFileSync(localPath, merged, 'utf8')
      return true
    } catch { return false } finally {
      try { fs.rmSync(path.dirname(remoteFile), { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  /** ② 各留一份：远端那份存成本地 .remote-<设备> */
  async function keepRemoteCopy(rel) {
    const remoteFile = await fetchRemote(rel)
    if (!remoteFile) return false
    const dest = path.join(home, rel + '.remote-' + hostTag)
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(remoteFile, dest)
      return true
    } catch { return false } finally {
      try { fs.rmSync(path.dirname(remoteFile), { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  /** ③ 删掉一边（选择执行前用） */
  async function deleteRemote(rel) {
    const r = await run('ssh', sshArgs([cfg.user + '@' + cfg.host,
      'rm -f ' + JSON.stringify(remoteDir + '/' + rel)]), 30000)
    return r.ok
  }

  /** 探测冲突：只对"单例"文件判定 */
  async function detectConflicts() {
    const baseline = (loadJson(statePath, {}) || {}).files || {}
    const pullDry = await run('rsync', rsyncBase().concat(['--dry-run', '--itemize-changes', remote + '/', home + '/']), cfg.timeoutMs)
    const pushDry = await run('rsync', rsyncBase().concat(['--dry-run', '--itemize-changes', home + '/', remote + '/']), cfg.timeoutMs)
    const pullList = parseWouldTransfer(pullDry.stdout)
    const pushList = parseWouldTransfer(pushDry.stdout)
    const conflicts = []
    const seen = new Set()

    const consider = (rel, side) => {
      if (matchPrefix(rel, cfg.appendMerge)) return
      if (matchPrefix(rel, cfg.keepBoth)) return
      if (seen.has(rel)) return
      const base = baseline[rel]
      if (!base) return
      const abs = path.join(home, rel)
      let st
      try { st = fs.statSync(abs) } catch { return }
      const changed = Math.round(st.mtimeMs) !== base.mtimeMs || st.size !== base.size
      if (!changed) return
      seen.add(rel)
      conflicts.push({ path: rel, side: side, localSize: st.size })
    }
    for (const rel of pullList) consider(rel, 'pull')
    for (const rel of pushList) consider(rel, 'push')
    return conflicts.slice(0, Number(cfg.maxConflicts) || 30)
  }

  async function doSync(trigger, decisions) {
    if (running) return running
    running = (async () => {
      const started = Date.now()
      try {
        const mk = await run('ssh', sshArgs([cfg.user + '@' + cfg.host, 'mkdir -p ' + remoteDir]), 30000)
        if (!mk.ok) throw new Error('远端不可达：' + mk.stderr.slice(0, 160))

        // ── 先做"可共存数据"的合并（不覆盖、不等待选择）──
        const pullDry0 = await run('rsync', rsyncBase().concat(['--dry-run', '--itemize-changes', remote + '/', home + '/']), cfg.timeoutMs)
        const incoming = parseWouldTransfer(pullDry0.stdout)
        let merged = 0
        let kept = 0
        for (const rel of incoming) {
          if (matchPrefix(rel, cfg.appendMerge)) { if (await mergeAppend(rel)) merged += 1; continue }
          if (matchPrefix(rel, cfg.keepBoth)) { if (await keepRemoteCopy(rel)) kept += 1; continue }
        }

        // ── 单例冲突判定 ──
        if (!decisions) {
          const conflicts = await detectConflicts()
          lastConflicts = conflicts
          if (conflicts.length > 0 && cfg.autoResolveConflicts !== true) {
            last = { at: Date.now(), error: null, ms: Date.now() - started, trigger: trigger, pending: conflicts.length }
            log('发现 ' + conflicts.length + ' 个冲突，暂停等选择（已合并日志 ' + merged + ' 处）')
            return Object.assign({}, last, { conflicts: conflicts, merged: merged, kept: kept })
          }
        }

        const keepLocal = []
        const keepRemote = []
        if (decisions) {
          for (const rel of Object.keys(decisions)) {
            if (decisions[rel] === 'local') keepLocal.push('/' + rel)
            if (decisions[rel] === 'remote') keepRemote.push('/' + rel)
          }
        }

        // 普通同步：可共存目录已经处理过，这里照样传（--update 不会破坏合并结果）
        const pull = await run('rsync', rsyncBase().concat(keepLocal.map((p) => '--exclude=' + p), [remote + '/', home + '/']), cfg.timeoutMs)
        const push = await run('rsync', rsyncBase().concat(keepRemote.map((p) => '--exclude=' + p), [home + '/', remote + '/']), cfg.timeoutMs)

        // ── 按选择执行：**删掉输的那边，再把赢的拷过去** ──
        const forceFiles = async (paths, source, target, tag) => {
          if (!paths.length) return
          const listFile = '/tmp/.dsh-sync-force-' + tag + '.txt'
          try {
            fs.writeFileSync(listFile, paths.map((x) => x.replace(/^\//, '')).join('\n') + '\n', 'utf8')
          } catch { return }
          await run('rsync', rsyncBase(true).concat(['--files-from=' + listFile, '--no-relative', source, target]), cfg.timeoutMs)
          try { fs.unlinkSync(listFile) } catch { /* ignore */ }
        }
        for (const rel of keepLocal) await deleteRemote(rel)   // 服务器那份删掉
        for (const rel of keepRemote) {                        // 本地那份删掉
          try { fs.unlinkSync(path.join(home, rel)) } catch { /* ignore */ }
        }
        await forceFiles(keepLocal, home + '/', remote + '/', 'push')
        await forceFiles(keepRemote, remote + '/', home + '/', 'pull')

        for (const root of cfg.extraRoots || []) {
          if (!fs.existsSync(root)) continue
          const dir = remoteDir + '/extra' + root
          await run('ssh', sshArgs([cfg.user + '@' + cfg.host, 'mkdir -p ' + dir]), 30000)
          await run('rsync', rsyncBase().concat([root + '/', cfg.user + '@' + cfg.host + ':' + dir + '/']), cfg.timeoutMs)
        }

        saveJson(statePath, { at: Date.now(), account: account, files: snapshotLocal(home, cfg.exclude) })

        const error = push.ok ? (pull.ok ? null : pull.stderr.slice(0, 200)) : push.stderr.slice(0, 200)
        last = { at: Date.now(), error: error, ms: Date.now() - started, trigger: trigger, pending: 0 }
        lastConflicts = []
        log('同步完成（' + trigger + '）：拉 ' + (pull.ok ? 'ok' : 'fail') + ' / 推 ' + (push.ok ? 'ok' : 'fail')
          + '，合并日志 ' + merged + '、留存副本 ' + kept + '，' + last.ms + 'ms')
        return Object.assign({}, last, { conflicts: [], merged: merged, kept: kept })
      } catch (e) {
        last = { at: Date.now(), error: String(e && e.message || e).slice(0, 300), ms: Date.now() - started, trigger: trigger, pending: 0 }
        log('同步失败：', last.error)
        return Object.assign({}, last, { conflicts: [] })
      } finally {
        running = null
      }
    })()
    return running
  }

  if (cfg.autoSyncOnLoad) {
    ctx.effect(() => {
      const t = setTimeout(() => { void doSync('startup') }, Number(cfg.autoSyncDelayMs) || 8000)
      return () => clearTimeout(t)
    }, 'server-sync.auto-on-load')
  }

  ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const route = (req.url || '/').split('?')[0].slice(API_PREFIX.length) || '/'
      const send = (code, obj) => {
        res.statusCode = code
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(obj))
      }
      const readBody = () => new Promise((resolve) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve({}) }
        })
        req.on('error', () => resolve({}))
      })
      try {
        if (route === '/status' && req.method === 'GET') {
          return send(200, {
            account: account, device: os.hostname(), remote: remote,
            lastAt: last.at || null, lastError: last.error || null, lastMs: last.ms || 0,
            pending: last.pending || 0, conflicts: lastConflicts, syncing: Boolean(running),
            autoOnLoad: Boolean(cfg.autoSyncOnLoad), autoResolve: Boolean(cfg.autoResolveConflicts),
            appendMerge: cfg.appendMerge, keepBoth: cfg.keepBoth,
          })
        }
        if (route === '/sync' && (req.method === 'POST' || req.method === 'GET')) {
          const r = await doSync('button', null)
          return send(200, {
            ok: !r.error && (!r.conflicts || r.conflicts.length === 0),
            error: r.error, ms: r.ms, at: r.at, account: account,
            conflicts: r.conflicts || [], merged: r.merged || 0, kept: r.kept || 0,
          })
        }
        if (route === '/resolve' && req.method === 'POST') {
          const body = await readBody()
          const decisions = body && typeof body.decisions === 'object' ? body.decisions : {}
          const count = Object.keys(decisions).length
          if (!count) return send(400, { error: '没有收到选择' })
          const r = await doSync('resolve', decisions)
          return send(200, { ok: !r.error, error: r.error, ms: r.ms, resolved: count, conflicts: r.conflicts || [] })
        }
        return send(404, { error: '未知接口 ' + route })
      } catch (e) {
        return send(500, { error: String(e && e.message || e).slice(0, 200) })
      }
    },
  })

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.tools.register({
      name: 'sync_now',
      description: '同步到服务器。日志类会自动合并、会话类各留一份，只有单例文件（人格/配置/插件）'
        + '两边都改过时才停下来问用户：保留本地还是服务器。',
      parameters: {},
      async execute() {
        const r = await doSync('manual', null)
        if (r.error) return { ok: false, error: r.error, account: account }
        if (r.conflicts && r.conflicts.length) {
          return {
            ok: false, needChoice: true, account: account,
            conflicts: r.conflicts.map((c) => c.path),
            note: '选 local = 删掉服务器那份、上传本地；选 remote = 删掉本地、下载服务器那份',
          }
        }
        return { ok: true, account: account, at: r.at, ms: r.ms, merged: r.merged, kept: r.kept }
      },
    })
    toolCtx.tools.register({
      name: 'sync_resolve',
      description: '按用户选择解决冲突。decisions 形如 {"AGENT.md":"local"}：'
        + 'local = 删掉服务器那份并上传本地；remote = 删掉本地那份并下载服务器。',
      parameters: { decisions: { type: 'object', description: '路径 → local|remote' } },
      async execute(args) {
        const decisions = (args && args.decisions) || {}
        if (!Object.keys(decisions).length) return { ok: false, error: '没有选择' }
        const r = await doSync('resolve', decisions)
        return { ok: !r.error, error: r.error, resolved: Object.keys(decisions).length }
      },
    })
    toolCtx.tools.register({
      name: 'sync_status',
      description: '看同步状态：账号、远端路径、上次同步、待决冲突。',
      parameters: {},
      async execute() {
        return {
          ok: true, account: account, device: os.hostname(), remote: remote,
          lastAt: last.at || null, lastError: last.error || null,
          pending: last.pending || 0, conflicts: lastConflicts,
        }
      },
    })
  })
}
