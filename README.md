# dsh-server-sync

把本机 DSH 的全量数据同步到自己的服务器，**按 DSH 账号分组**：
同一个账号的不同设备，读写的都是同一份远端数据。

## 能力

- **打开 DSH 自动同步一次**（`autoSyncOnLoad`，默认启动 8 秒后，后台跑，不阻断）
- **设置页有「同步」入口**：显示账号 / 设备 / 远端目录 / 上次同步结果，一个「立即同步」按钮
- **模型工具**：`sync_now`（同步一次）、`sync_status`（看状态）
- **手动命令行同步**：`node -e` 调用或直接 `rsync`（见下）

## 同步什么

`~/.dsh/` 下除下列之外的全部内容：

- `sessions/` 会话记录
- `storages/`、`logs/`
- `AGENT.md` 人格
- `plugin-src/` 插件源码
- `profiles/*/cordis.yml`、`cordis.patch.yml`、`package.json`

外加 `extraRoots`（默认工作区 memory 目录）。

**排除**（安全 + 体积）：`node_modules`、`cache`、`attachments`、
`dsh-session-sync`（本身是另一个镜像）、
以及**所有凭证**：`.credentials.yaml`、`.bridge_token`、`*.pem`、`*.key`。

## 账号怎么算

读 `~/.dsh/.credentials.yaml` 里 `deepseek-account-platform` 的 token，
取 `sha256` 前 12 位作为账号指纹 → 远端目录 `/opt/dsh-sync/acc-xxxxxxxxxxxx/`。
同一账号各设备 token 一致 → 落在同一个目录。

拿不到 token 时退回 `~/.dsh/.anonymous-user-id`（per-device）。

## 冲突策略

`rsync -az --update` 双向：

1. 先拉：远端比本地新的文件覆盖本地
2. 再推：本地比远端新的文件覆盖远端

**不传播删除** —— 宁可留垃圾，也不误删对话记录。

## 手动跑

```bash
node -e "import('/root/.dsh/plugin-src/dsh-server-sync/index.mjs').then(async m=>{
  const tools=new Map();
  m.apply({effect:f=>f(),webServer:{register(){}},inject:(s,cb)=>cb({tools:{register:t=>tools.set(t.name,t)}})}, {autoSyncOnLoad:false});
  console.log(await tools.get('sync_now').execute({}));
})"
```

## 已知限制

- 首次同步要传 ~40MB，之后是增量
- 二进制大文件（附件）不在范围内，避免把服务器塞满
- 两端同时改同一文件时，按 mtime 判新旧；时间不准的设备可能覆盖较新的内容
