# Gemini Chat Manager & Auto Timestamp（Chrome 扩展 · alpha 分支）

基于 Manifest V3 的网页版 [Gemini](https://gemini.google.com/) 对话增强扩展，在原有自动加时间戳的基础上，补全了**真实时间戳抓取、本地归档、全文搜索与独立管理/导出面板**。

> 油猴单文件脚本版本位于 `main` 分支。

## 主要功能

1. **新对话自动添加时间戳 + 修复真实时间抓取**
   - 通过 `MAIN` 世界网络拦截器（`page-interceptor.js`）与初始脚本扫描，直接从 Gemini 接口响应中提取对话的真实 `createdAt` / `updatedAt` 时间戳，避免历史对话误打成当前时刻。
   - 支持多种预设模板与自定义模板，可通过官方重命名流程持久化保存标题。
2. **独立管理与批量导出面板（Dashboard）**
   - 类似扩展管理页的独立表格界面（`Browse Gemini Chats`），支持按 `TITLE`、`CREATED`、`UPDATED` 排序。
   - 支持 **Markdown / Plain Text / JSON / HTML** 四种导出格式，可自由勾选是否包含 `Chat`、`Thinking`（思维链）与 `Metadata`。
   - 支持单条导出，以及批量选中或 `Export All` 一键打包下载 `.zip`（内置零依赖 UTF-8 ZIP 打包器）。
   - 点击 `View` 可在面板内直接预览已同步的对话正文与思考过程。
3. **对话搜索**
   - 在管理面板顶部搜索框实时搜索对话标题、ID 与已同步的对话正文。
4. **对话归档**
   - 支持在页面右下角悬浮条或管理面板中一键归档/恢复对话，并在 Gemini 左侧边栏自动隐藏已归档条目。

## 目录结构

```text
├── manifest.json                 # Chrome MV3 扩展清单
├── icons/                        # 扩展图标 (16/48/128)
└── src/
    ├── background/
    │   └── service-worker.js     # 串行存储队列与打开管理面板
    ├── content/
    │   ├── page-interceptor.js   # MAIN 世界 fetch/XHR 抓包桥接
    │   ├── gemini-parser.js      # batchexecute 与 SSR 时间戳解析
    │   ├── content.js            # 路由监控、自动重命名、侧边栏归档隐藏与同步
    │   └── content.css           # 页面 Toast、悬浮条与归档隐藏样式
    ├── dashboard/                # 独立对话管理、搜索与导出大屏
    ├── popup/                    # 扩展弹窗快捷控制与设置面板
    └── shared/                   # 常量、时间工具、存储、导出器与 ZIP 打包
```

## Chrome 安装与使用

1. 打开 Chrome 扩展管理页：`chrome://extensions/`。
2. 打开右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选择本仓库根目录（`alpha` 分支）。
4. 打开或刷新 `https://gemini.google.com/`：
   - 点击浏览器工具栏扩展图标 → **「打开对话管理与导出面板」**（或页面内按 **`Alt + Shift + M`**）。
   - 按 **`Alt + Shift + T`** 可给当前对话手动补加时间戳。
