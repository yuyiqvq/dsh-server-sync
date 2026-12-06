/**
 * dsh-server-sync —— 浏览器半侧（手写 bundle，不依赖构建工具）。
 *
 * 设置里的「同步」页：账号/设备/上次同步 + 大按钮「立即同步」。
 * 遇到冲突时，页面会列出冲突文件，每个文件两个按钮：保留本地 / 用服务器那份，
 * 选完点「应用选择」才会真正写盘。
 */

window.__ModuleLoader__.load({
  id: 'dsh-server-sync',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement
    var Component = React.Component
    var useEffect = React.useEffect
    var useState = React.useState
    var useCallback = React.useCallback

    var API = '/api/server-sync'

    function readJson(res) {
      return res.text().then(function (text) {
        var data = null
        try { data = text === '' ? null : JSON.parse(text) } catch (e) { data = null }
        if (!res.ok) {
          var err = new Error((data && data.error) || ('HTTP ' + res.status))
          throw err
        }
        return data
      })
    }
    function apiGet(p) { return fetch(API + p, { cache: 'no-store' }).then(readJson) }
    function apiPost(p, body) {
      return fetch(API + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(readJson)
    }

    function fmtTime(ts) {
      if (!ts) return '还没同步过'
      try { return new Date(ts).toLocaleString('zh-CN') } catch (e) { return String(ts) }
    }

    class Boundary extends Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error: error } }
      render() {
        if (this.state.error) {
          return h('div', { style: { padding: 16, color: '#ff8a9a', fontSize: 13, lineHeight: 1.7 } },
            '同步面板出错了：' + String((this.state.error && this.state.error.message) || this.state.error))
        }
        return this.props.children
      }
    }

    var K = { color: 'var(--dsh-text-secondary, #8b93a7)' }
    var V = { color: 'var(--dsh-text-primary, #e6e8ee)', textAlign: 'right', wordBreak: 'break-all' }
    var ROW = { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '7px 0', fontSize: 13 }

    function SyncSection() {
      var s1 = useState(null); var status = s1[0]; var setStatus = s1[1]
      var s2 = useState(false); var busy = s2[0]; var setBusy = s2[1]
      var s3 = useState(null); var error = s3[0]; var setError = s3[1]
      var s4 = useState(null); var result = s4[0]; var setResult = s4[1]
      var s5 = useState([]); var conflicts = s5[0]; var setConflicts = s5[1]
      var s6 = useState({}); var decisions = s6[0]; var setDecisions = s6[1]

      var load = useCallback(function () {
        apiGet('/status').then(function (d) {
          setStatus(d)
          if (d && d.conflicts && d.conflicts.length && !conflicts.length) {
            setConflicts(d.conflicts)
          }
          setError(null)
        }).catch(function (e) { setError(e.message) })
      }, [conflicts.length])

      useEffect(function () {
        load()
        var t = setInterval(load, 5000)
        return function () { clearInterval(t) }
      }, [load])

      var doSync = useCallback(function () {
        setBusy(true); setResult(null); setError(null)
        apiPost('/sync').then(function (d) {
          if (d.conflicts && d.conflicts.length) {
            setConflicts(d.conflicts)
            setDecisions({})
            setResult(null)
          } else {
            setConflicts([])
            setResult(d)
          }
          return load()
        }).catch(function (e) { setError(e.message) })
          .then(function () { setBusy(false) })
      }, [load])

      var choose = function (p, side) {
        var next = Object.assign({}, decisions)
        next[p] = side
        setDecisions(next)
      }
      var chooseAll = function (side) {
        var next = {}
        for (var i = 0; i < conflicts.length; i++) next[conflicts[i].path] = side
        setDecisions(next)
      }
      var applyChoice = function () {
        if (!Object.keys(decisions).length) return
        setBusy(true); setError(null)
        apiPost('/resolve', { decisions: decisions }).then(function (d) {
          setConflicts(d.conflicts || [])
          setResult({
            ok: d.ok,
            error: d.error,
            ms: d.ms,
            resolved: d.resolved,
          })
          setDecisions({})
          return load()
        }).catch(function (e) { setError(e.message) })
          .then(function () { setBusy(false) })
      }

      var lastAt = status && status.lastAt
      var ok = status && !status.lastError

      var conflictBlock = conflicts.length ? h('div', {
        style: { marginTop: 18, border: '1px solid #7a5a2b', borderRadius: 12, padding: '12px 14px', background: 'rgba(255,184,108,0.06)' },
      }, [
        h('div', { key: 'h', style: { fontSize: 14, fontWeight: 600, color: '#ffb86c', marginBottom: 4 } },
          '有 ' + conflicts.length + ' 个文件两边都改过'),
        h('div', { key: 'd', style: { fontSize: 12.5, color: K.color, marginBottom: 12, lineHeight: 1.7 } },
          '选哪边就只留哪边：另一边会被删掉，再用留下的那份覆盖。没选的文件不动，同步会继续等着。'),
        h('div', { key: 'all', style: { display: 'flex', gap: 8, marginBottom: 10 } }, [
          h('button', { key: 'l', onClick: function () { chooseAll('local') }, style: btnMini }, '全部要本地'),
          h('button', { key: 'r', onClick: function () { chooseAll('remote') }, style: btnMini }, '全部要服务器'),
        ]),
        h('div', { key: 'list', style: { maxHeight: 260, overflow: 'auto' } }, conflicts.map(function (c) {
          var picked = decisions[c.path]
          return h('div', {
            key: c.path,
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderTop: '1px solid rgba(255,255,255,0.06)' },
          }, [
            h('span', { key: 'p', style: { flex: 1, fontSize: 12.5, color: '#d6dae6', wordBreak: 'break-all' } }, c.path),
            h('button', {
              key: 'l',
              onClick: function () { choose(c.path, 'local') },
              style: Object.assign({}, btnMini, picked === 'local' ? btnOn : null),
            }, '要本地'),
            h('button', {
              key: 'r',
              onClick: function () { choose(c.path, 'remote') },
              style: Object.assign({}, btnMini, picked === 'remote' ? btnOn : null),
            }, '要服务器'),
          ])
        })),
        h('button', {
          key: 'apply',
          onClick: busy ? undefined : applyChoice,
          disabled: busy || !Object.keys(decisions).length,
          style: Object.assign({}, btnPrimary, { marginTop: 12, opacity: (!Object.keys(decisions).length || busy) ? 0.5 : 1 }),
        }, busy ? '处理中…' : '应用选择（' + Object.keys(decisions).length + ' 个）'),
      ]) : null

      return h('div', { style: { padding: '4px 2px 24px', maxWidth: 760 } }, [
        h('div', { key: 't', style: { fontSize: 16, fontWeight: 600, marginBottom: 4 } }, '服务器同步'),
        h('div', { key: 'd', style: { fontSize: 12.5, color: K.color, marginBottom: 16, lineHeight: 1.7 } },
          '把本机的会话记录、插件、日志和记忆同步到自己的服务器。按 DSH 账号分组；两边都改过的文件会让你选保留哪边。'),

        h('div', {
          key: 'card',
          style: { border: '1px solid var(--dsh-border, #2a2f3a)', borderRadius: 12, padding: '6px 14px' },
        }, [
          h('div', { key: 'a', style: ROW }, [h('span', { key: 1, style: K }, '账号'), h('span', { key: 2, style: V }, status ? String(status.account || '—') : '读取中…')]),
          h('div', { key: 'b', style: ROW }, [h('span', { key: 1, style: K }, '这台设备'), h('span', { key: 2, style: V }, status ? String(status.device || '—') : '—')]),
          h('div', { key: 'c', style: ROW }, [h('span', { key: 1, style: K }, '服务器目录'), h('span', { key: 2, style: V }, status ? String(status.remote || '—') : '—')]),
          h('div', { key: 'e', style: ROW }, [h('span', { key: 1, style: K }, '上次同步'), h('span', { key: 2, style: V }, fmtTime(lastAt))]),
          h('div', { key: 'f', style: ROW }, [
            h('span', { key: 1, style: K }, '状态'),
            h('span', { key: 2, style: Object.assign({}, V, { color: status && status.lastError ? '#ff8a9a' : '#4ade80' }) },
              status ? (status.lastError ? String(status.lastError).slice(0, 60) : (conflicts.length ? '等待你决定冲突' : (lastAt ? '正常' : '等待首次同步'))) : '—'),
          ]),
        ]),

        h('div', { key: 'act', style: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 14, flexWrap: 'wrap' } }, [
          h('button', {
            key: 'btn', onClick: busy ? undefined : doSync, disabled: busy,
            style: Object.assign({}, btnPrimary, { opacity: busy ? 0.6 : 1 }),
          }, busy ? '同步中…' : '立即同步'),
          h('span', { key: 'hint', style: { fontSize: 12, color: K.color } },
            busy ? '正在传输，别关页面' : '打开 DSH 时会自动同步一次'),
        ]),

        conflictBlock,

        result ? h('div', {
          key: 'r',
          style: { marginTop: 14, fontSize: 13, color: result.ok ? '#4ade80' : '#ff8a9a' },
        }, result.ok
          ? '同步完成 · 用时 ' + Math.round((result.ms || 0) / 1000) + ' 秒' + (result.resolved ? '（处理了 ' + result.resolved + ' 个冲突）' : '')
          : '同步失败：' + String(result.error || '未知错误')) : null,

        error ? h('div', { key: 'err', style: { marginTop: 12, fontSize: 13, color: '#ff8a9a' } },
          '读状态失败：' + error) : null,
      ])
    }

    var btnPrimary = {
      padding: '9px 20px', borderRadius: 9, fontSize: 13.5, fontWeight: 600, cursor: 'pointer',
      border: '1px solid var(--dsh-accent, #6ea8fe)',
      background: 'var(--dsh-accent, #6ea8fe)', color: '#0f1115',
    }
    var btnMini = {
      padding: '4px 10px', borderRadius: 7, fontSize: 12, cursor: 'pointer',
      border: '1px solid #3a4152', background: 'transparent', color: '#c3c9d8',
    }
    var btnOn = { background: 'rgba(110,168,254,0.25)', borderColor: '#6ea8fe', color: '#e6e8ee' }

    function apply(ctx) {
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'server-sync',
          order: 47,
          locale: 'dsh-server-sync',
          label: function () { return '同步' },
        }, function (props) {
          return h(Boundary, null, h(SyncSection, props || {}))
        })
      })
    }

    module.exports = { name: 'server-sync', inject: ['slots'], apply: apply }
    return module.exports
  },
})
