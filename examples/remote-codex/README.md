# 远程 Codex 与手机配对

手机端从主机的「设置 → 手机配对」生成一次性二维码。反向代理应指向 DSH Web 服务，在本地 Web profile 的 connection 配置中填写实际外部 HTTPS 原点和受信任主机。例如：

```yaml
- id: connection
  config:
    publicOrigin: https://dsh.example.org
    trustedHosts: [localhost:3090, dsh.example.org]
```

受信任的主机名需与浏览器实际使用的 Host 一致。公开入口的 TLS、代理和 DNS 由部署方配置。手机配对的浏览器会话由 DSH 自己签发。

## 远程 Codex

在构建过的 DSH 检出目录内保留本示例的相对位置。将 profile.example.yml 复制为私有 overlay，把 /ABSOLUTE/DSH 替换为该检出的绝对路径。这个 overlay 注册隔离开发预设、受限工具、模型选择器和远程指令。默认只允许 remote-isolated，通过远端模型目录刷新可选择具体 Codex 模型。

Mac 侧将 config.example.json 复制为本目录的 config.json，填写绝对路径、本机 DevSpace 软件包路径和固定 SSH 配置。projects 的每条记录使用 alias、root 和单独生成的随机 token，将对应 token 放入服务器私有的 project-capabilities.json。项目路径必须是经过授权的规范化绝对路径。privacy.credentialFiles 指定在本机建立敏感内容指纹时读取的文件；customTermsPath 是含 locations、identifiers、secrets 数组的私有 JSON。为私有配置和目录设置仅本用户可读写的权限。

先在 privacy 目录运行 npm ci。为本机目录创建配套的 macOS sandbox-exec 策略 files.sb，仅授予 Node、依赖、网关运行文件和所授权项目需要的权限，限制网关到本机回环地址。创建 logs、tmp、sandbox-home 目录。supervise.py 检查隐私策略、启动沙箱文件服务并保持 SSH 反向隧道。dispatch.py 在网关或隐私检查未就绪时拒绝委派。

服务器端示例约定使用 /opt/dsh-remote-codex。在该目录提供自己的基础 compose.yaml（worker、proxy 服务）、受限出站代理配置 bridge/codex-squid.conf、隔离镜像 DSH_WORKER_IMAGE、Codex CLI 和独立登录目录。叠加 bridge.compose.yaml 和 codex.compose.yaml。将 remote-entrypoint.sh、remote-codex-host.py、remote-codex-inside.py、stdin_watch.py、tunnel-session.py 放入 bridge 目录。授权 SSH 别名分别供任务分发和模型列表读取。为容器的 local_project MCP 配置回环文件服务和 DSH_PROJECT_TOKEN。由部署方设置各卷的属主、Socket 权限及出站白名单。

运行 sync-codex-models.py 可以生成当前服务器的模型列表。测试隐私检查可使用 DSH_TEST_DEVSPACE_PACKAGE 指定已安装的 DevSpace 包目录，再执行 node --test privacy/checker.test.mjs。新部署需另外实测自己的 SSH、容器登录和手机公网入口。
