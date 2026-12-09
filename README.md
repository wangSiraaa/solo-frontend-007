# 河道巡检台（本机可演示）

汛期临时站点使用的河段水位接收与人工复核工作台。纯 Node 内置模块实现后端，
原生 ES Module 实现前端，无运行时第三方依赖；测试与构建依赖见 `package.json`。

## 快速开始

```bash
npm install
npm run build          # 生产构建到 dist/（esbuild，剖面代码独立 chunk）
npm run start:prod     # 启动生产站点 http://127.0.0.1:5179
# 或开发模式（不打包，直接服务 public/）：
npm start
```

启动后可用控制接口跑一组验收样例：

```bash
# 20 河段、合计 10 条/秒、持续 90 秒（共 900 条观察）
curl -X POST http://127.0.0.1:5179/api/test/start \
  -H 'Content-Type: application/json' \
  -d '{"durationSec":90,"ratePerSec":10}'
```

## 验收测试

```bash
npm test               # 构建 + 全部 Playwright 用例（11 个）
```

无 root 的 Linux 环境若缺少 Chromium 系统库，可用 `scripts/fetchdeps.py`
把 arm64/amd64 运行库解包到用户目录，并通过 wrapper 注入 `LD_LIBRARY_PATH`
（本仓库验收环境即采用该方式，见 `playwright.config.js`）。

## 业务一致性设计

| 需求 | 实现 |
| --- | --- |
| 观察/复核只入账一次 | 客户端按 `obsId` / `reviewId` 幂等；服务端复核同 ID 返回 `duplicated` |
| 断线补发 | SSE 事件带 `id: <seq>`，浏览器重连自动回传 `Last-Event-ID`，服务端补发缺失观察 |
| 重复推送 | 服务端 `/api/test/duplicate` 原样重推，客户端计数不变、累计 `observationsDeduped` |
| 断线继续标记 | 离线复核进入 `pending` 队列并持久化到 localStorage，界面显示"待确认 N 条" |
| 重连追平 | `online`/SSE 重连后按同一 `reviewId` 重试，服务端去重；发出 `catchup-done` 事件记录耗时 |
| 刷新可查 | 复核结果与所选河段写入 localStorage，重载后恢复 |
| 慢请求竞态 | 剖面视图领取模块级单调 token，切换河段后迟到响应 token 不匹配即丢弃 |
| 剖面不重不漏 | 每河段仅首次打开拉历史；实时观察按 `obsId` 并入同一序列；关闭即移除监听与 DOM |

## 首屏与内存

- 剖面模块通过动态 `import()` 按需加载，独立 chunk 不在首屏依赖图；
- 首屏脚本（构建产物，未压缩正文）约 9.3 KiB，上限 160 KiB；
- 首屏 3 秒内无剖面脚本请求、无 `/api/history` 请求；
- 剖面覆盖层 `position:fixed` 不占文档流，列表筛选与复核控件位移 0 px（验收阈值 8 px）；
- 连续开合 10 次新增保留内存实测约 0.1 MiB（阈值 12 MiB），二次打开新增历史请求数为 0。

## 目录

```
src/        后端：HTTP/SSE、内存存储、样例生成、测试控制接口
public/     前端源码（store 数据层、app 列表、section 按需剖面）
dist/       生产构建产物
scripts/    构建脚本与无 root 依赖抓取
test/       Playwright 验收（业务一致性 / 剖面 / 首屏内存）
```
