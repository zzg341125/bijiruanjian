# 曲阳便签

曲阳便签是一个本地优先、无广告的 Android 开源笔记应用。项目采用 Kotlin、Jetpack Compose、Room 和 Material 3。

> 业务代码为独立实现。当前启动图标、主页背景、标题栏和笔记卡片视觉素材来自用户提供的锤子便签 APK，用于用户指定的本地界面迁移；项目不包含其业务代码、广告 SDK、账号服务或付费后端。

## 截图

| 笔记列表 | 信纸编辑器 | 图片操作 |
| --- | --- | --- |
| ![笔记列表](docs/screenshot-quyang-home.jpg) | ![信纸编辑器](docs/screenshot-quyang-editor.png) | ![图片操作](docs/screenshot-editor-image-tools.png) |

## 功能

- 普通文本、Markdown、待办三种便签模式
- 标题、正文、标签、文件夹和自动保存
- 主页固定搜索框
- 首页完整采用锤子便签式木质背景、标题栏、搜索框、半露回形针卡片、相对时间与置顶/加星图标
- 长按笔记卡片打开移动、标签、副本、分享和删除等操作
- 编辑器撤销/重做历史
- 可视化格式工具栏：标题、居中、列表、粗体、引用和待办只显示效果，不暴露 Markdown 代码
- 信纸编辑器以标题为第一行，回车直接进入正文；格线行高随字号同步，并与文字一起滚动
- 编辑长内容时自动上移页面，正在输入的文字始终保持在键盘和格式栏上方
- 顶部分类菜单：全部、加星、文件夹、回收站及实时数量
- 置顶、加星、软删除、恢复和永久删除
- 标题与正文搜索，本地知识检索
- 图片按当前光标位置嵌入便签正文，以浮动图片卡片显示，并随文档预览和导出
- 每条便签最多插入 9 张图片，支持相册多选、相机拍照、说明文字、全屏预览、
  裁剪、另存相册、拖动排序和删除
- 任意文档附件
- 图片附件可嵌入 Markdown 记事和单文件 HTML
- 内置 OAF Office 编辑器，可离线打开、编辑并原位保存 docx/xlsx，不依赖 WPS 或 Microsoft 365
- 打开 Word/Excel 记事时直接进入 Office 编辑器，退出后直接回到便签列表
- Office 顶部菜单栏固定显示，文档阅读和编辑时都可直接操作
- 安装后使用锤子便签的木框信纸与红铅笔图标
- 导出正文、图片和内置图标合并的单文件 HTML
- 密码加密的完整备份：记事、文件夹、提醒、图片和附件统一导出为 `.qbak`
- 直接批量导入 Markdown、纯文本、DOCX、XLSX、PDF 和图片等文件
- WebDAV 前台每 10 分钟自动增量同步，每篇记事保存为独立的 Markdown 文件
- WebDAV 同步开始时显示“正在同步”，完成后显示“同步成功”或“同步失败”
- 自动创建「曲阳便签」WebDAV 专用目录，支持批量同步几十个 Markdown 文件
- Obsidian 式三方同步：本地、远端和上次记录对比，支持冲突与删除传播
- 超过一半的批量删除会被自动拦截，避免 WebDAV 异常导致本地笔记全部丢失
- GitHub Release 在线更新：每天自动检查，校验 SHA-256 与签名后打开系统安装界面
- 笔记提醒与系统通知
- 飞机按钮操作面板：复制文字、文字分享、图片分享、发送邮件
- PIN 应用锁
- 浅色/深色/跟随系统主题
- 暖棕/米黄主题、字号缩放
- Markdown/TXT 转为正文记事，Office、PDF 和图片转为可打开附件记事
- 从其他应用接收纯文本分享
- 主屏幕快捷方式：新建便签、搜索

## 构建

环境要求：

- JDK 21
- Android 10（API 29）或更新版本
- Android SDK Platform 35
- Android Build-Tools 35.0.0 或更新版本

```bash
./gradlew assembleDebug
```

调试 APK 输出：

```text
app/build/outputs/apk/debug/app-debug.apk
```

单元测试：

```bash
./gradlew testDebugUnitTest
```

## 数据与隐私

- 笔记默认仅保存在应用私有数据库。
- 应用不含广告、遥测或账号 SDK。
- 导出操作由 Android 系统文件选择器授权。
- PIN 以带随机盐的 PBKDF2 哈希保存，不保存明文。
- WebDAV 地址、用户名和密码保存在应用私有数据中；密码按用户要求以明文保存。
- 附件复制到应用私有目录，不请求宽泛存储权限。

### 坚果云 WebDAV

在坚果云“账户信息 → 安全选项 → 第三方应用管理”中创建应用并获取专用应用密码。
应用内填写坚果云账号和应用密码，地址使用 `https://dav.jianguoyun.com/dav/`。
曲阳便签会自动创建并同步到该地址下的「曲阳便签」目录，不会扫描或覆盖网盘根目录
中的其他文件。

如果已有 Markdown 目录，也可以直接填写具体目录，例如
`https://dav.jianguoyun.com/dav/biji/`。此时应用会原样读取和写入 `biji` 目录，
不会再额外创建子目录。

## Windows 客户端

`windows-client/` 是曲阳便签的 Windows 桌面版，包含便签列表、搜索、文件夹、
回收站、Markdown 存储、信纸编辑、撤销/重做、7 色文字、图片插入、HTML/JSON 导入导出和设置。
WebDAV 支持连接测试、手动同步及前台每 10 分钟自动双向同步；地址、用户名和密码
保存在本机设置中，密码按用户要求以明文保存。

本地构建：

```powershell
cd windows-client
npm install
npm run build:win
```

GitHub Release 会同时提供 Android APK、Windows 便携版 EXE 和对应校验文件。
详见 [Windows 客户端说明](windows-client/README.md)。

## 发布签名

仓库不包含发布证书。请自行生成并安全保管 keystore，再通过 `KEYSTORE_FILE`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD` 环境变量配置签名。正式发布前还应执行：

```bash
./gradlew lintDebug testDebugUnitTest assembleRelease
```

当前 Release 产物为未签名包；GitHub Actions 默认构建可安装的 Debug APK。

## 自动发布

推送版本标签会触发 `.github/workflows/release.yml`：

```bash
git tag v0.11.44
git push origin v0.11.44
```

Action 会自动测试、执行 Lint、构建并签名 Release APK、验签、生成 SHA-256，然后创建带 APK 的 GitHub Release。

首次使用前，在 GitHub 仓库的 `Settings → Secrets and variables → Actions` 中配置：

| Secret | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | release keystore 的单行 Base64 |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 密码 |
| `ANDROID_KEY_ALIAS` | key alias |
| `ANDROID_KEY_PASSWORD` | key 密码 |

必须长期保存同一个 release keystore，否则后续 APK 无法覆盖安装。

## 当前边界

应用不依赖云账号、付费服务、远程 AI 或外部 Office 软件。Word 和 Excel 文件由内置 OAF
编辑器离线打开，修改后直接写回原附件，保留原文件名并继续随 WebDAV 同步。复杂宏、
外链数据和部分高级 Office 版式可能无法完整编辑；需要保真的最终排版仍建议在桌面版
Office 中检查。知识检索在设备本地执行，在线备份使用用户自己的 WebDAV 服务器。每篇
记事以独立 Markdown 文件保存，同步使用 ETag 和内容哈希避免重复下载，图片会以数据
URI 嵌入对应记事。详见 [功能对照](docs/FEATURE_PARITY.md)。

## 许可证

[MIT](LICENSE)

内置 Office 编辑器基于 Apache License 2.0 的
[OAF](oaf-office/README.md)，许可证全文见
[LICENSE-OAF.txt](oaf-office/LICENSE-OAF.txt)。
