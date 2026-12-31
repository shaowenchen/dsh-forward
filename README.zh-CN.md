# dsh-forward

[English](./README.md) | 简体中文

通过公网中继（relay）暴露本地 DeepSeek Harness（dsh）Web UI，唯一的凭证就是 dsh 自带的 token。

```
browser --HTTPS--> relay --outbound WebSocket--> dsh-forward plugin --> dsh web (127.0.0.1:3080)
```

- 无状态中继：`token -> tunnel` 映射仅保存在内存中，无需配置，也不落盘任何数据。
- 一个 token 对应一个 dsh：同一个中继上的不同 token 会路由到不同的 dsh 实例。
- 逐字节转发原始 dsh 页面：HTML、JS、`/api/*`、SSE、上传和 WebSocket。
- URL 形式与本地 dsh 一致：`http://<relay>/?token=<dsh_token>`。
- 旧版 / iOS 14 界面也可以直接走 GET 参数入口：`https://<relay>/legacy/?token=<dsh_token>`（中继把带 token 的 `/legacy` 与 `/legacy/` 路由到对应隧道；legacy 登录页随后完成根路径 token 交换并写入 Cookie）。

## 目录结构

```
package.json       可安装的 dsh bundle（插件入口 + 中继元数据）
index.js           bundle 入口：重新导出 plugin/lib 中的插件
client.js          插件设置页（注册 Forward 域名表单）
cordis.patch.yml   bundle 层：插入 dsh-forward 插件行
locale/            插件显示元数据（英文、中文）
icon.svg           插件图标
plugin/            插件源码（lib/、bin/）及旧版插件 README
server/            中继服务端（Node.js，ws）
scripts/           install.sh（旧版便捷封装）
test/              端到端与 bundle 测试（node --test）
```

仓库根目录**就是**可安装的包。`plugin/` 保留为可读的源码目录，并包含在包内；`server/` 单独部署，不属于插件包。

## 安装插件

直接从 GitHub 安装最新版本（默认 `master` 分支），无需 npm registry 或 npm 账号：

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

如需固定到某个提交，在后面追加 `#<commit>`：

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward#2432fc5
```

安装后重启 dsh。未来的版本也可通过 tarball 路径或 URL 安装：`dsh plugin --profile web add <tarball path or URL>`。

### 本地更新

本插件已废弃本地 `link:`/`file:` 安装。要应用本地改动，先把改动提交并推送到 `github.com/shaowenchen/dsh-forward`，再从 GitHub 更新 profile：

```bash
git push
dsh plugin --profile web update dsh-forward
# 或者重新从 GitHub 安装：
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

只修改本地目录不会更新已安装的 profile。

## 配置

配置中继域名。在 dsh Web UI 中打开 **插件 > Forward > 设置**，在「中继域名」中填写中继域名或地址（只填 `relay.example.com` 这类域名时默认使用 `https://`）；也可以覆盖 profile 的 `cordis.patch.yml` 中 bundle 对应的配置行：

```yaml
- id: dsh-forward
  name: dsh-forward
  config:
    dsh-forward-server: https://relay.example.com
```

设置页写入的是 `dsh-forward-server` 字段；其余选项（例如 `token`）仍通过配置行设置。

bundle 自带的层会用 `dsh-forward-server: ''` 插入该配置行；在设置中继之前，插件会保持未激活状态并给出警告。带 `id` 的 patch 行会替换该行的整个 `config`，因此要同时重写其他需要的键（例如 `token`）。修改 profile patch 后重启 dsh；插件随后会自动发现本地 dsh token 和 Web 地址，主动向中继发起出站连接、注册隧道，并自行重连/重新注册。

完整插件选项见 [`plugin/README.md`](plugin/README.md)。

## 用法

在浏览器中打开 `https://relay.example.com/?token=<dsh token>`。中继会按与本地 dsh 相同的 URL 形式，转发原始 dsh 页面——HTML、JS、`/api/*`、SSE、上传和 WebSocket。

## 升级

```bash
dsh plugin --profile web update dsh-forward
# 或者重新执行安装命令：
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

`dsh plugin --profile web update dsh-forward` 会按安装时记录的来源刷新 GitHub 安装的包。固定到某个提交的安装（`#<commit>`）会一直停留在该提交，直到你再次执行 `add`。

本地改动必须先 push 到 GitHub 再执行 `update`；本地 `link:`/`file:` 安装已废弃，不会通过这条流程生效。

## 卸载

```bash
dsh plugin --profile web remove dsh-forward
```

如果 profile 的 `cordis.patch.yml` 中有手写的 `dsh-forward` insert 块，也要一并删除；否则该配置行会继续引用一个已不再安装的包。然后重启 dsh。

### 从旧的 `file:` 安装方式升级

旧版本是把 `plugin/` 复制到 `~/.dsh/plugins/dsh-forward`，再执行 `dsh plugin --profile web add file:~/.dsh/plugins/dsh-forward` 安装的。迁移到标准 bundle 的步骤如下：

1. `dsh plugin --profile web remove dsh-forward`
2. `dsh plugin --profile web add github:shaowenchen/dsh-forward`
3. 如果 profile 的 `cordis.patch.yml` 中有旧的、手写的 `dsh-forward` insert 块，将其删除；现在由 bundle 自己提供该配置行。
4. 如果旧副本还在，执行 `rm -rf ~/.dsh/plugins/dsh-forward`。

配置键 `dsh-forward-server` 保持不变，因此可以把旧的中继 URL 直接复制到 bundle 配置行的 `config` 中。

## 运行中继

镜像由 CI 构建并发布到 Docker Hub，因此主机只需要拉取并运行：

```bash
docker run -p 8080:8080 shaowenchen/dsh-forward:latest
```

如果想自行构建镜像：

```bash
docker build -t dsh-forward .
docker run -p 8080:8080 dsh-forward
```

也可以不用 Docker 直接运行：

```bash
npm install --prefix server
node server/index.js            # 127.0.0.1:8080
```

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `HOST` | 设置了 `PORT` 时为 `0.0.0.0`，否则为 `127.0.0.1` | 监听地址 |
| `PUBLIC_URL` | 自动推断 | 用于 cookie/重定向的公开源 |
| `BROWSER_HEARTBEAT_INTERVAL_MS` | `25000` | 浏览器 WebSocket 保活 ping 间隔；`0` 表示禁用 |
| `LOG_LEVEL` | `info` | 日志级别 |

`GET /healthz` 返回 `{"status":"ok","version":"...","commit":"...","tunnels":N}`。

如有需要，可在前面部署一个负责 TLS 终止的反向代理；请保留 `Host` 和 `Upgrade` 请求头。

## 安全

- 完整 token 永不写入日志；中继不会在磁盘上存储任何内容。
- 没有有效 token 或会话 cookie 的请求会被 `401` 拒绝。
- dsh 始终只监听回环地址；插件只向中继发起出站连接。

## 开发与测试

```bash
npm install
npm test
```

`npm test` 会运行中继端到端测试和 bundle 测试（入口导出、Config schema、插件生命周期、manifest 检查）。插件选项和独立入口见 [`plugin/README.md`](plugin/README.md)。

## 许可证

MIT
