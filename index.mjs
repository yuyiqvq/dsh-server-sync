import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

// dsh-server-sync v1.1 —— 带冲突询问的同步
//
// 三种结果：
//   ① 没冲突 → 直接同步（先拉后推，新的赢）
//   ② 有冲突 → **停下来问**，把冲突列出来
//   ③ 选了   → 按选择重跑（选"本地"的这次不拉，选"远端"的这次不推）
//
// 怎么判定真冲突：光看 mtime 不够。远端较新的文件，如果本地也改过
// （本地 mtime/大小和上次同步基线对不上），那就是两边都动了同一份 —— 必须问。
// 所以每次成功同步后存一份本地快照，作为下一次的基线。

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
  exclude: [
    'node_modules', 'cache', '__pycache__', 'attachments', 'dsh-session-sync',
    'plugin-acorn.cjs', '.dshw-usage.json',
    '.credentials.yaml', '.bridge_headers', '.bridge_token', '.bridge_status',
    '*.pem', '*.key', 'id_rsa*', '*.bak', '*.bak-*', '*.tmp',
    '.sync-state.json',
  ],
  extraRoots: [],   // 额外要同步的目录，按需填绝对路径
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

/** 本地快照：相对路径 → {mtimeMs, size}，遵守排除规则 */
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

/** 解析 rsync --dry-run --itemize-changes：取出会被传输的相对路径 */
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

  /** 探测冲突：只 dry-run，不动文件 */
  async function detectConflicts() {
    const baseline = (loadJson(statePath, {}) || {}).files || {}
    const pullDry = await run('rsync', rsyncBase().concat(['--dry-run', '--itemize-changes', remote + '/', home + '/']), cfg.timeoutMs)
    const pushDry = await run('rsync', rsyncBase().concat(['--dry-run', '--itemize-changes', home + '/', remote + '/']), cfg.timeoutMs)

    const pullList = parseWouldTransfer(pullDry.stdout)
    const pushList = parseWouldTransfer(pushDry.stdout)
    const conflicts = []
    const seen = new Set()

    for (const rel of pullList) {
      let st
      try { st = fs.statSync(path.join(home, rel)) } catch { continue }
      const base = baseline[rel]
      if (!base) continue
      const changed = Math.round(st.mtimeMs) !== base.mtimeMs || st.size !== base.size
      if (!changed) continue
      if (seen.has(rel)) continue
      seen.add(rel)
      conflicts.push({ path: rel, side: 'pull', localSize: st.size })
    }
    for (const rel of pushList) {
      const base = baseline[rel]
      if (!base) continue
      let st
      try { st = fs.statSync(path.join(home, rel)) } catch { continue }
      const changed = Math.round(st.mtimeMs) !== base.mtimeMs || st.size !== base.size
      if (!changed) continue
      if (seen.has(rel)) continue
      seen.add(rel)
      conflicts.push({ path: rel, side: 'push', localSize: st.size })
    }
    return conflicts.slice(0, Number(cfg.maxConflicts) || 30)
  }

  /**
   * 同步。
   * @param {string} trigger
   * @param {object|null} decisions {路径: 'local'|'remote'}
   */
  async function doSync(trigger, decisions) {
    if (running) return running
    running = (async () => {
      const started = Date.now()
      try {
        const mk = await run('ssh', sshArgs([cfg.user + '@' + cfg.host, 'mkdir -p ' + remoteDir]), 30000)
        if (!mk.ok) throw new Error('远端不可达：' + mk.stderr.slice(0, 160))

        if (!decisions) {
          const conflicts = await detectConflicts()
          lastConflicts = conflicts
          if (conflicts.length > 0 && cfg.autoResolveConflicts !== true) {
            last = { at: Date.now(), error: null, ms: Date.now() - started, trigger: trigger, pending: conflicts.length }
            log('发现 ' + conflicts.length + ' 个冲突，暂停等选择')
            return Object.assign({}, last, { conflicts: conflicts })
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
        const pullEx = keepLocal.map((p) => '--exclude=' + p)
        const pushEx = keepRemote.map((p) => '--exclude=' + p)

        const pull = await run('rsync', rsyncBase().concat(pullEx, [remote + '/', home + '/']), cfg.timeoutMs)
        const push = await run('rsync', rsyncBase().concat(pushEx, [home + '/', remote + '/']), cfg.timeoutMs)

        // ②' 用户选择要"赢"的那一边，必须强制覆盖 —— 上面两步都带 --update，
        //     只会让"更新的"赢；而冲突的语义是"我要这份，不管谁更新"。
        const force = async (paths, source, target, tag) => {
          if (!paths.length) return
          const listFile = '/tmp/.dsh-sync-force-' + tag + '.txt'
          try { fs.writeFileSync(listFile, paths.map((x) => x.replace(/^\//, '')).join('\n') + '\n', 'utf8') } catch { return }
          await run('rsync', rsyncBase(true).concat(['--files-from=' + listFile, '--no-relative',
            source, target]), cfg.timeoutMs)
          try { fs.unlinkSync(listFile) } catch { /* ignore */ }
        }
        await force(keepLocal, home + '/', remote + '/', 'push')
        await force(keepRemote, remote + '/', home + '/', 'pull')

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
        log('同步完成（' + trigger + '）：拉 ' + (pull.ok ? 'ok' : 'fail') + ' / 推 ' + (push.ok ? 'ok' : 'fail') + '，' + last.ms + 'ms')
        return Object.assign({}, last, { conflicts: [] })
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
            account: account,
            device: os.hostname(),
            remote: remote,
            lastAt: last.at || null,
            lastError: last.error || null,
            lastMs: last.ms || 0,
            pending: last.pending || 0,
            conflicts: lastConflicts,
            syncing: Boolean(running),
            autoOnLoad: Boolean(cfg.autoSyncOnLoad),
            autoResolve: Boolean(cfg.autoResolveConflicts),
          })
        }
        if (route === '/sync' && (req.method === 'POST' || req.method === 'GET')) {
          const r = await doSync('button', null)
          return send(200, {
            ok: !r.error && (!r.conflicts || r.conflicts.length === 0),
            error: r.error, ms: r.ms, at: r.at, account: account,
            conflicts: r.conflicts || [],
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
      description: '把本机 DSH 数据同步到服务器。遇到两边都改过的文件会停下来，把冲突列给用户选。',
      parameters: {},
      async execute() {
        const r = await doSync('manual', null)
        if (r.error) return { ok: false, error: r.error, account: account }
        if (r.conflicts && r.conflicts.length) {
          return { ok: false, needChoice: true, account: account, conflicts: r.conflicts.map((c) => c.path) }
        }
        return { ok: true, account: account, at: r.at, ms: r.ms }
      },
    })
    toolCtx.tools.register({
      name: 'sync_resolve',
      description: '按用户选择解决同步冲突。decisions 形如 {"sessions/x.json":"local"}，local=保留本机，remote=用服务器覆盖。',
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
      description: '看同步状态：账号、远端路径、上次同步、待决冲突数。',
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
