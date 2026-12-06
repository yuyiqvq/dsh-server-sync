# dsh-server-sync 部署与使用说明

> 版本：1.2.0
> 作用：把本机 DSH 的数据同步到自己的服务器，按 DSH 账号分组。
> **能共存的数据自动合并，只有会互相覆盖的文件才问你。**

---

## 一、下载

**永久地址**（GitHub Release）：

```
https://github.com/yuyiqvq/dsh-server-sync/releases/download/v1.2.0/dsh-server-sync-1.2.0.tar.gz
```

```bash
curl -LO https://github.com/yuyiqvq/dsh-server-sync/releases/download/v1.2.0/dsh-server-sync-1.2.0.tar.gz
sha256sum -c <<'EOF'
feba6cdec55585f45090b43ce6eafc7536b60e9db7eecb9e8ea83164541e9664  dsh-server-sync-1.2.0.tar.gz
EOF
```

源码与文档：`https://github.com/yuyiqvq/dsh-server-sync`

---

## 二、三类数据，三种规则（本版核心）

| 类别 | 范围 | 规则 |
|---|---|---|
| **可共存** | `logs/` | **合并**：远端有、本地没有的行，追加到本地。谁都不丢 |
| **只增不改** | `sessions/` | **各留一份**：同名不同内容时，远端存成本地 `.remote-<设备>` 副本，本地原文件不动 |
| **单例** | `AGENT.md`、配置、插件源码 | **冲突才问**：两边都改过就停下来，你选保留哪边 |

普通文件（只有一边改过）仍然谁新用谁，不打扰你。

### 为什么这样分

- **日志**：两台设备各自产生的记录本来就不该互相覆盖，拼起来才对。
- **会话**：每个会话是独立带 id 的目录，理论上不会撞名；万一撞了（同一会话在两台机器上被打开过），
  **两份都要留**——压缩过的 JSONL 没法按行合并，覆盖就等于丢对话。
- **人格/配置/插件**：同一份只能有一个版本，必须问。

---

## 三、冲突怎么问你

同步时会弹出：

```
有 2 个文件两边都改过
[全部要本地] [全部要服务器]

AGENT.md                      [要本地] [要服务器]
plugin-src/a/index.mjs        [要本地] [要服务器]

              [应用选择（2 个）]
```

**选择即执行**：

| 选 | 动作 |
|---|---|
| **要本地** | **删掉服务器那份**，再把本地这份传上去 |
| **要服务器** | **删掉本地那份**，再把服务器这份下载下来 |

不是"覆盖"，是**先删后拷**——不会留下半新半旧的混合文件，也不会两份并存。

没选的文件**不动**，同步继续等着。

### 影响

- 选「要本地」→ 服务器上那份消失，其他设备下次同步会拿到你这版
- 选「要服务器」→ 本机这份被替换，**你本地的改动会丢**（所以要你亲自选）

---

## 四、同步什么 / 绝不同步什么

**会同步**（相对 `~/.dsh/`）：`sessions/`、`storages/`、`logs/`、`AGENT.md`、
`plugin-src/`、profile 配置，以及 `extraRoots` 指定的目录。

**永不同步**：

```
node_modules/   cache/   attachments/   dsh-session-sync/
.credentials.yaml   .bridge_token   .bridge_headers   .bridge_status
*.pem   *.key   id_rsa*   *.bak   *.tmp
.sync-state.json   *.remote-*
```

> `.credentials.yaml` 里是账号 token，传上去等于把账号借给别人用。

---

## 五、安装（五步）

### 1. 解压

```bash
mkdir -p ~/.dsh/plugin-src
tar xzf dsh-server-sync-1.2.0.tar.gz -C ~/.dsh/plugin-src/
```

### 2. 登记依赖

```bash
PROFILE=~/.dsh/profiles/web        # 按实际 profile 名改

python3 - "$PROFILE" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]) / 'package.json'
d = json.loads(p.read_text(encoding='utf-8'))
d.setdefault('dependencies', {})['dsh-server-sync'] = \
    'link:' + str(pathlib.Path.home() / '.dsh/plugin-src/dsh-server-sync')
p.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding='utf-8')
print('依赖已写入')
PY

ln -sfn ~/.dsh/plugin-src/dsh-server-sync "$PROFILE/node_modules/dsh-server-sync"
```

### 3. 写配置

追加到 `$PROFILE/cordis.patch.yml` 末尾。**必须用 `insert:` 形式**：

```yaml
- insert:
    - id: server-sync
      name: dsh-server-sync
      config:
        host: 你的服务器IP或域名
        user: root
        keyPath: /root/.ssh/你的密钥
        remoteRoot: /opt/dsh-sync
        autoSyncOnLoad: true
        autoSyncDelayMs: 8000
        autoResolveConflicts: false
        appendMerge: ["logs/"]
        keepBoth: ["sessions/"]
        extraRoots: []
```

### 4. 重启 DSH

重启后才会出现设置页「同步」入口和 `sync_now` 等工具。

### 5. 验证

```bash
node $(dirname $(which dsh))/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile web --dump-config | grep -A6 server-sync
```

---

## 六、日常使用

| 方式 | 怎么做 |
|---|---|
| 设置页 | 设置 → 同步 → 立即同步 |
| 跟模型说 | 「同步一下」→ `sync_now`（有冲突会问你） |
| 解决冲突 | 「要本地的」→ `sync_resolve` |
| 看状态 | 「同步到哪了」→ `sync_status` |

命令行：

```bash
node -e "import('/root/.dsh/plugin-src/dsh-server-sync/index.mjs').then(async m=>{
  const tools=new Map()
  m.apply({effect:f=>f(),webServer:{register(){}},inject:(s,cb)=>cb({tools:{register:t=>tools.set(t.name,t)}})},{autoSyncOnLoad:false})
  console.log(await tools.get('sync_now').execute({}))
})"
```

---

## 七、账号分组

```
~/.dsh/.credentials.yaml
  └─ deepseek-account-platform/default.token → sha256 前 12 位 → acc-xxxxxxxxxxxx
```

服务器目录：`/opt/dsh-sync/acc-xxxxxxxxxxxx/`

**同一账号的所有设备落在同一个目录**；未登录时退回设备 id（`dev-` 开头），不跨设备共享。

---

## 八、排错

| 现象 | 查什么 |
|---|---|
| 设置里没「同步」 | `--dump-config` 有没有 `server-sync`；重启过没有 |
| 报「远端不可达」 | `ssh -i key host 'echo ok'`；密钥权限 `chmod 600` |
| 日志没合并 | 确认 `appendMerge` 里写的路径带斜杠（`logs/`）|
| 会话出现 `.remote-xxx` 文件 | **正常**，说明同名会话两边都有，远端那份被留存了 |
| 冲突一直提示 | 你还没点「应用选择」 |
| `entry "server-sync" not found` | 配置必须用 `insert:` 包裹 |

---

## 九、卸载

```bash
PROFILE=~/.dsh/profiles/web

# ① 手动删掉 cordis.patch.yml 里那段 insert
# ② 删依赖
python3 - "$PROFILE" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]) / 'package.json'
d = json.loads(p.read_text(encoding='utf-8'))
d.get('dependencies', {}).pop('dsh-server-sync', None)
p.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding='utf-8')
PY

rm -f "$PROFILE/node_modules/dsh-server-sync"
rm -rf ~/.dsh/plugin-src/dsh-server-sync ~/.dsh/.sync-state.json
```

---

## 十、安全须知

1. 凭证已在代码里排除，仍建议复核服务器目录没有 `.credentials.yaml`
2. `chmod 700 /opt/dsh-sync`；密钥 `chmod 600`
3. 建议专用 SSH 账号，只授权 `/opt/dsh-sync`
4. 传输走 SSH，**无端到端加密**——服务器管理员能看到明文
5. `.sync-state.json` 记的是本机文件清单（路径/大小/时间），不含内容，且不上传

---

## 十一、版本历史

| 版本 | 变化 |
|---|---|
| 1.0.0 | 基础双向同步，按账号分组 |
| 1.1.0 | 冲突检测 + 询问 + 按选择强制覆盖 |
| **1.2.0** | **日志合并、会话各留一份**；冲突选择改为「删掉另一边再拷」；新增 `appendMerge` / `keepBoth` |
