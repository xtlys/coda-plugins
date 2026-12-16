# 计算中心

Coda 的只读监控页。首页展示 GPU、节点资源、散热、环境和历史趋势。点击节点名称、状态或资源摘要查看节点详情，点击 GPU 行查看单卡详情。按 Esc、点关闭按钮或点卡片外部可返回。可见页面每 10 秒读取一次，连接中断后保留上次读数并标记过期。

## 运行条件

将本插件装在运行采集服务的 Coda 后端。该服务需在同机提供 Unix 套接字 `/run/node-deck/panel.sock`，并允许插件进程访问。仅安装插件不会产生读数。

- 仅接受空间客户端发起的 `GET /status?window=…`。上游 Host 固定为 `node-deck`，不转发客户端凭据。支持的时间窗口为 900、3600、21600、86400 和 604800 秒。
- 服务返回 `now`、`bucket`、`nodes` 和可选的 `climate`。时间以秒为单位。节点按 `id` 区分，每项可带 `ts`、`online`、`expected`、`sample` 和 `history`。节点名仅使用 ASCII 字母、数字、连字符和下划线。
- `sample` 提供 GPU、CPU、内存、系统盘和传感器读数。历史点依次包含时间、GPU 功耗、最高核心温度、GPU 负载、显存占用率、CPU 负载、水泵转速。缺测项用 `null`。上游应只提供允许空间成员查看的信息。

## 验证

在仓库根目录使用支持 `contributes.views` 的 Coda 宿主及 Node.js 24 或更新版本。浏览器测试另需 Python Playwright 和 Chromium，可用 `CHROMIUM_PATH` 指定可执行文件。测试使用临时套接字与模拟读数。

```sh
coda plugin check views/node-deck-nas
node --test test/plugins/node-deck-nas/panel.test.mjs
python3 test/plugins/node-deck-nas/browser.py
```
