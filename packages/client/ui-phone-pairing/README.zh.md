---
description: "在设置中生成一次性手机配对链接，并管理已注册的浏览器设备。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-phone-pairing

[English](README.md) | 中文

## 概述

**设置 → 手机配对**可在运行 DSH 的电脑上生成一次性链接和二维码。已配对的浏览器可以查看设备并撤销其访问权限。二维码由浏览器本地绘制；令牌不会发送到外部图片服务。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

Web bundle 以序号 46 加载此设置分区。鉴权、配对链接、已注册设备和撤销操作由 Connection 管理；本包没有主机侧行为。

输入设备名称，选择有效期，然后生成链接。Connection 提供多个地址时，请选择手机能访问的地址。通过 Connection 的 `publicOrigin` 和 `alternatePublicOrigins` 配置中继、局域网或 VPN 访问地址。如果没有可访问的地址，扫描回环地址无法连接手机。

链接只能使用一次，并在所选期限后过期。分区显示二维码、复制操作和剩余时间。令牌保存在组件内存中，直到分区关闭；过期后隐藏可见链接。远程浏览器隐藏生成表单；Connection 也会强制执行仅主机可生成链接的规则。

设备列表显示注册时间、到期时间和撤销状态。**撤销**需要勾选确认，并会立即使设备的 cookie 和活动连接失效。刷新会重新读取设备和可用地址。刷新失败时保留已读取的设备行，并在原位置显示错误；操作结果通过应用共享的浮动提示显示。

<a id="understand-the-implementation"></a>
## 了解实现

`index.ts` 管理 `PairingDirectory`、中止控制器和临时提示存储。设置插槽接收查询钩子及具体操作；根浮层可在设置关闭后继续显示操作提示。插件卸载会中止请求并忽略迟到的查询结果。较早发起的查询不能覆盖较新的结果。

`api.ts` 验证 HTTP 回复，并相对于文档所在的主机挂载目录解析路由。`ctx.connection.isLoopback` 控制表单可见性；访问权限仍由主机鉴权决定。二维码编码器支持字节模式、M 纠错等级、版本 1–10，并保留四模块静区。超过编码容量的链接仍可通过文本和复制操作使用。

<a id="further-exploration"></a>
## 延伸阅读

- [Connection](../connection/README.zh.md) 管理配对、会话注册和可信代理配置。
- [Web 客户端架构](../../../docs/subsystems/web-client.zh.md) 介绍插槽注入与查询归属。

未发布运行时不变量伴生件：本分区呈现 Connection 数据，不管理可独立观察的主机关系。

<a id="model-experience"></a>
## 模型体验

无，因为设备配对与撤销只改变浏览器身份验证。

#### KV Cache 影响

无；本包不组装提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 未使用的链接不能在到期前取消。客户端证书仍由部署方管理。设备变化会在插件激活、撤销后及点击刷新时读取；分区不订阅其他浏览器产生的变化。

<a id="dev-note"></a>
### 开发备注

测试覆盖查询替换和卸载、线上数据验证、插槽归属、配对过期及勾选确认后的撤销操作。界面使用适合窄屏的设备行和语义主题变量，支持电脑与手机布局。
