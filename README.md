# dsh-server-sync

把本机 DeepSeek Harness（DSH）的全量数据同步到**自己的服务器**，按 DSH 账号分组，
多台设备共享同一份数据。**两边都改过的文件会停下来问你**保留哪一边。

- 打开 DSH 自动同步一次，设置页有「同步」入口和一个「立即同步」按钮
- 模型工具：`sync_now` / `sync_resolve` / `sync_status`
- 传输：`rsync over ssh`，双向 `--update`

## 它同步什么

`~/.dsh/` 下除下列之外的全部内容：`sessions/`（对话记录）、`storages/`、`logs/`、
`AGENT.md`（人格）、`plugin-src/`（插件）、profile 配置；
外加 `extraRoots` 指定的额外目录。

## 它绝不同步什么

```
node_modules/  cache/  attachments/  dsh-session-sync/
.credentials.yaml  .bridge_token  .bridge_headers  .bridge_status
*.pem  *.key  id_rsa*  *.bak  *.tmp
```

**凭证绝不上传**——`.credentials.yaml` 里是你的账号 token，
传上去等于把账号借给别人。

## 冲突怎么处理

```
① 没有基线（第一次）→ 直接同步
② 一边改过 → 新的覆盖旧的
③ 两边都改过 → 停下来，列出冲突，你选保留本地还是服务器
```

判定依据是每次同步后保存的本地快照（路径 → mtime/大小）。
远端较新的文件，如果本地 mtime 和基线对不上，说明本地也改过 → 冲突。

选择之后**强制覆盖**（`--ignore-times`），不受"谁更新"的影响——
因为你的意思是"我要这份"。

## 安装

见 [DEPLOY.md](DEPLOY.md)。

## 卸载

从 profile 的 `package.json` 依赖和 `cordis.patch.yml` 里去掉，
删掉 `~/.dsh/plugin-src/dsh-server-sync` 和 `node_modules` 里的软链，重启 DSH。
