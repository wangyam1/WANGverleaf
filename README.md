# WANGverleaf

面向科研团队与多论文并行写作的自托管轻量级协作 LaTeX 平台，基于 [TexLite](https://github.com/SWUFE-DB-Group/TexLite) 深度增强，专为 **腾讯云轻量应用服务器（Lighthouse）/ CVM** 单机一键部署优化。

> **开源声明**：本仓库**仅包含平台框架源码与部署模板**，不包含任何论文内容、个人数据库、编译产物或私密配置。本项目遵循上游的 **GNU AGPL-3.0** 开源协议。

---

## 本机 × 腾讯云互动架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/architecture-light.svg" />
    <img alt="WANGverleaf 本机与腾讯云互动架构图" src="docs/architecture-light.svg" width="100%" />
  </picture>
</p>

---

## 核心特性

### 1. 极简团队协作与安全门禁
- **免账号 IP 实时协作**：基于 Yjs + CodeMirror 6 多人实时协同编辑，按访问者 IP 自动识别协作者身份，开箱即用。
- **免登录 URL 口令直通（7 天 Cookie + IP 双重持久化）**：通过环境变量 `TEXLITE_ACCESS_PASSWORD` 开启，**无账号登录表单界面**；访客只需在链接末尾携带 `?pwd=你的口令`（如 `http://你的服务器:5432/?pwd=你的口令`）访问一次，服务端自动签发 7 天 HttpOnly 签名 Cookie 并写入 SQLite IP 授权，即使校园网/手机 NAT 切换 IP 也不会掉线或弹出登录页。未授权访问对页面、API 与 WebSocket 全部拦截。

### 2. 论文版本演进与精准 Diff 高亮
- **多版本演进分支（`v1 → v2 → ...`）**：支持在网页端或通过命令行一键上传 ZIP 创建新版本快照并自动切换编译。
- **极简顶栏 + 悬停版本抽屉**：工作区顶栏收窄至 `32px`，左上角仅保留单行 `版本演进 vN/N ▾` 标签，鼠标悬停展开版本列表、差异统计与新版上传入口。
- **语义级差异高亮**：编辑区自动对比上一版本，支持行内增删高亮与折叠删除块展开查看。

### 3. 论文批注模式（红线下划 + 手动 / 语音输入）
- **顶栏中央红色「批注模式」开关**：开启后支持在 **PDF 预览** 或 **LaTeX 源码** 中直接划选任意文段，自动添加醒目红色下划线与编号角标（缩放/翻页后位置依然精准贴合）。
- **右侧极简输入悬窗**：划选文段后立即在右侧弹出小悬窗，支持**手动输入**与**语音输入**（HTTPS 环境下启用浏览器内置 Web Speech API 实时中英文听写，HTTP 环境可直接使用 `Mac 双击 Fn` / `Win+H` 系统听写）。
- **SQLite 持久保留与一键导出**：所有批注永久保存、支持标记「已改/待改」、一键跳转到对应 PDF 页码或源码行，并支持导出全部待改批注为 Markdown。

### 4. 跨版本项目日志（右上角统一归档）
- 每个项目右上角固定 **「日志」** 面板，**跨版本永久归档**所有操作并自动标记当时所在版本号：
  - **文件改动**：自动捕获网页端编辑保存（30 秒内同一文件连续输入智能合并为一条红绿 Diff 记录，含起止行号）以及新建/上传/重命名/删除文件；
  - **批注动态**：自动记录批注的新增、修改内容（保留原批注 → 新批注）、状态切换与删除留档；
  - **版本演进**：自动记录新版 ZIP 上传、快照创建与版本切换；
  - 支持按 **全部 / 改文件 / 批注 / 版本** 筛选、手动补记备忘、点击直接定位文件/PDF 页码，以及一键复制 Markdown 日志。

### 5. Dashboard 高清飞卡预览、护眼暗夜与手机端沉浸阅读
- **悬停高清 PDF 飞卡预览**：Dashboard 悬停项目卡片自动展开前 5 页高清 PDF 缩略图（基于 `pdftoppm` 磁盘缓存）与高清灯箱，支持多论文共享分组管理。
- **默认暗夜模式 + 论文黑纸白字图保色**：默认深色主题并支持顶栏一键明暗切换；工作区 PDF 与插图自动反色为黑底白字并保留科研图表色相（悬浮飞卡与下载 PDF 保持原始白纸）。
- **手机端沉浸阅读**：针对移动端重构紧凑顶栏与单行不换行 PDF 工具栏，右下角提供一键 **「沉浸阅读」** 全屏看论文模式与触屏划词批注。

### 6. 顶栏导航扩展：文献收集（EmpiricalWiki + 5.3-Flash 自动提取 Baseline）
- **结构化文献卡片 + 交互式知识图谱**：支持按集合/阅读年份/角色标签（`Baseline` / `Method` / `Survey` / `Dataset` / `Theory`）管理文献，一键批量解析 arXiv 链接，并由 **Zhipu `glm-5.3-flash`** 提炼 EmpiricalWiki 四维卡片（研究问题 / 核心方法 / 实验基线 / 关键结论与概念节点），自动绘制 **项目 ↔ 文献 ↔ 概念** 关联知识图谱。
- **上传论文自动提取 Baseline**：在网页或命令行上传新版本 ZIP 时，后台自动触发 `glm-5.3-flash` 扫描项目的实验与方法 `.tex` 及 `.bib` 文件，自动提取文中用到的 Baseline / Method 文献并入库（也可在文献收集页手动一键扫描任意项目），全程实时展示解析步骤。

### 7. 科研进展中心（双栏输出 + 文献与日志全景打通）
- **日志 + 版本 + 批注 + 文献自动汇总**：自动聚合选定时间窗口内的系统项目活动日志、版本演进快照、论文批注与新增文献，调用 **Zhipu `glm-5.3-flash`** 一次生成两栏互补报告：
  - **TL;DR 100字汉语速览**：一眼掌握近期推进节奏与核心产出，支持一键复制发群/发导师；
  - **不限字数深度科研进展报告**：分项目、方法演进、批注闭环与文献联动展开详尽 Markdown 分析，支持历史报告归档与一键直达「自动做PPT」。

### 8. 自动做 PPT 工坊（魔改 Claude Code CLI 四智能体协作 + 实时步骤可视化）
- **魔改 Claude Code CLI + Zhipu `glm-5.3-flash` 多智能体流水线**：通过 Anthropic 兼容接口将定制化 `@anthropic-ai/claude-code` 接入 `glm-5.3-flash`，以 4 个分工明确的定制子智能体在共享工作区内接力协作：
  1. **① 读稿架构师 (`analyst`)**：读取论文源码/图表/进展报告，规划核心脉络与大纲 `outline.json`；
  2. **② 幻灯片编剧 (`writer`)**：按所选学术 Skill 撰写每页分镜、对比卡片、指标与演讲备注 `slides.json`；
  3. **③ 视觉构建工程师 (`builder`)**：编写并运行 `python-pptx` 脚本嵌入论文实图，生成 16:9 可编辑 `deck.pptx`；
  4. **④ 排版审校官 (`reviewer`)**：检查页数、文本溢出、图表绑定与备注完整性，输出 `qa_report.json` 并按需返工。
- **4 套学术 PPT Skill 模式**：内置 `组会汇报 (xiaobei-skill风)`、`顶会论文精讲 (slides_maker风)`、`论文答辩 (thesis-defense风)`、`文献进展速览 (frontend-slides风)`。
- **全流程可视化与在线编辑**：前端实时展示 **四智能体协作状态条** 与 **每一步工具调用时间线**（读了哪个文件、跑了哪条命令、思考摘要与耗时一目了然）；支持 16:9 舞台预览、在线逐页编辑并自动重建 `.pptx`、全屏放映、下载 `.pptx` 及导出单文件离线 HTML。

---

## 腾讯云部署指南（Lighthouse / CVM）

本框架已在 **腾讯云轻量应用服务器（Ubuntu 22.04 LTS，4C4G / 2C4G）** 生产环境稳定运行，单 Node.js 进程 + SQLite，无 Docker / MongoDB / Redis 依赖。

### 推荐服务器规格
| 配置项 | 最低要求 | 推荐配置 | 说明 |
| :--- | :--- | :--- | :--- |
| 实例类型 | 腾讯云 Lighthouse / CVM | 轻量应用服务器 **2核 4G** 或 **4核 4G** | 2C2G 需开启 2GB Swap |
| 操作系统 | Ubuntu 22.04 LTS | **Ubuntu 22.04 / 24.04 LTS** | 官方 apt 源原生支持 TeX Live 与 poppler |
| 系统盘 | 30 GB SSD | **≥ 50 GB SSD** | TeX Live + 中文字体约占 4–6 GB |
| 带宽 | 3 Mbps | ≥ 5 Mbps | 满足大 PDF 预览与 ZIP 秒传 |

---

### 方式一：一键自动部署（推荐）

登录腾讯云服务器后执行以下命令：

```bash
# 1. 克隆代码到 /opt/wangverleaf
sudo git clone https://github.com/wangyam1/WANGverleaf.git /opt/wangverleaf
cd /opt/wangverleaf

# 2. 一键安装环境、编译并注册 systemd 守护进程
# 国内腾讯云机器建议附带 NPM_REGISTRY 使用 npmmirror 加速
# 如需启用 AI 文献提炼、科研进展总结与多智能体自动做 PPT，可附带 ZHIPU_API_KEY 与 INSTALL_PPT_TOOLS=1
sudo NPM_REGISTRY="https://registry.npmmirror.com" \
     ACCESS_PASSWORD="请改成你的强密码" \
     ACCESS_TTL_DAYS="7" \
     PORT="5432" \
     ZHIPU_API_KEY="" \
     ZHIPU_MODEL="glm-5.3-flash" \
     INSTALL_PPT_TOOLS="0" \
     bash deploy/tencent-cloud/install-ubuntu.sh
```

脚本会自动完成：
1. 检测并在内存紧张的机器上自动创建 `2GB /swapfile` 防编译 OOM；
2. 安装 `poppler-utils`（提供 `pdftoppm` 用于高清 PDF 卡片预览）、`zip/unzip`、编译工具链；
3. 安装完整 `TeX Live`（含 `xelatex`、`lualatex`、`latexmk`、IEEE/ACM 常用宏包与 `fonts-noto-cjk` 中文字体，如已自行安装可传 `INSTALL_TEXLIVE=0` 跳过）；
4. 自动安装 **Node.js 24+**，`npm ci && npm run build` 构建前后端；
5. 生成 `texlite.config.json`（默认监听 `0.0.0.0:5432`，数据存放于 `./data`）和 `run.sh`；
6. 注册并启动 `wangverleaf.service`（已配置 `MemoryMax=1400M` 与异常自动重启）。

---

### 方式二：手动分步部署

如果你希望自定义 Node.js（如 Miniconda / nvm）或 TeX Live 路径：

```bash
# 1. 安装基础依赖与 TeX Live
sudo apt-get update
sudo apt-get install -y curl git build-essential poppler-utils zip unzip \
  latexmk texlive-xetex texlive-latex-extra texlive-science \
  texlive-bibtex-extra texlive-publishers texlive-lang-chinese fonts-noto-cjk

# 2. 确保 Node.js >= 24
node -v

# 3. 克隆并构建
git clone https://github.com/wangyam1/WANGverleaf.git /opt/wangverleaf
cd /opt/wangverleaf
npm ci
npm run build

# 4. 准备配置与启动脚本
cp texlite.config.tencent.example.json texlite.config.json
cp deploy/tencent-cloud/run.sh.example run.sh
chmod 700 run.sh
# 编辑 run.sh，修改 TEXLITE_ACCESS_PASSWORD（留空则关闭密码门禁）
vim run.sh

# 5. 注册 systemd 服务（可按需修改 WorkingDirectory / User）
sudo cp deploy/tencent-cloud/wangverleaf.service.example /etc/systemd/system/wangverleaf.service
sudo systemctl daemon-reload
sudo systemctl enable --now wangverleaf
sudo systemctl status wangverleaf
```

---

### 腾讯云控制台放行端口（必做）

部署完成后，需要在腾讯云控制台放行服务端口（默认 `5432`，若配了 Nginx HTTPS 则放行 `80` 和 `443`）：

- **轻量应用服务器（Lighthouse）**：进入实例详情 → **防火墙** → **添加规则** → 协议选择 `TCP`，端口填写 `5432`（或 `80,443`），策略选择「允许」。
- **云服务器（CVM）**：进入实例详情 → **安全组** → **编辑规则** → **入站规则** → 添加 `TCP:5432`（来源 `0.0.0.0/0` 或限定实验室 IP 段）。

验证访问：
- 已设置访问密码：`http://<你的腾讯云公网IP>:5432/?pwd=<你的密码>`（首次验证通过后自动跳转首页，当前 IP 7 天免密）。
- 未设置访问密码：`http://<你的腾讯云公网IP>:5432/`。

---

### 配置域名与 HTTPS（强烈推荐，解锁网页内置语音批注）

现代浏览器仅在 **HTTPS**（或 `localhost`）下开放麦克风与 Web Speech API。如果你在腾讯云有已备案域名，强烈建议用 Nginx 反向代理并签发免费 Let's Encrypt 证书：

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo cp /opt/wangverleaf/deploy/tencent-cloud/nginx-https.conf.example /etc/nginx/sites-available/wangverleaf
# 将配置中的 overleaf.example.com 替换为你的域名，并先申请证书：
sudo certbot --nginx -d your-domain.com
sudo ln -sf /etc/nginx/sites-available/wangverleaf /etc/nginx/sites-enabled/wangverleaf
sudo nginx -t && sudo systemctl reload nginx
```

> **提示**：配置反向代理后，建议将 `texlite.config.json` 中的 `server.host` 改为 `"127.0.0.1"`，仅对外暴露 `80/443`。后端已内置对环回代理 `X-Forwarded-For` 的解析，不会丢失协作者的真实 IP。

---

## 命令行快速上传论文新版本

仓库内置通用上传脚本 [`scripts/upload-version.sh`](scripts/upload-version.sh)，可在本地写完 LaTeX（或配合 AI Coding Agent 改稿完毕）后一条命令自动排除临时文件、打包上传为新版本分支并触发在线编译：

```bash
chmod +x scripts/upload-version.sh

./scripts/upload-version.sh \
  http://<你的服务器IP>:5432 \
  <PROJECT_UUID> \
  /path/to/your-paper-dir \
  "v2: 修改引言与实验表" \
  main.tex \
  <访问密码(可选)>
```

其中 `<PROJECT_UUID>` 可直接从浏览器打开项目时的 URL `/projects/<PROJECT_UUID>` 复制。

---

## 日常运维与数据备份

```bash
# 查看服务状态与实时日志
sudo systemctl status wangverleaf
tail -f /opt/wangverleaf/server.log

# 更新代码后重新构建并重启
cd /opt/wangverleaf
git pull
npm ci && npm run build
sudo systemctl restart wangverleaf

# 完整备份所有项目源码、版本快照、批注与项目日志（全在 data/ 目录内）
tar -czf wangverleaf-backup-$(date +%Y%m%d).tar.gz -C /opt/wangverleaf data texlite.config.json
```

---

## 目录说明

- `src/client/`：React + CodeMirror 6 + PDF.js 前端（含 `PdfCardFanPreview.tsx`、`VersionEvolutionBar.tsx`、`PaperAnnotationUI.tsx`、`ProjectActivityLogDrawer.tsx`、`LiteratureHubPage.tsx`、`ResearchProgressPage.tsx`、`AutoPptPage.tsx`）
- `src/server/`：Fastify + SQLite + Yjs 协同服务端（含 `accessGate.ts`、`pdfThumbnails.ts`、`projectActivityLog.ts`、`zhipuClient.ts`、`routes/projectBranches.ts`、`routes/paperAnnotations.ts`、`routes/researchHub.ts`、`routes/autoPpt.ts`）
- `deploy/tencent-cloud/`：腾讯云 Ubuntu 一键部署脚本、systemd 模板、启动脚本模板与 Nginx HTTPS 反代配置
- `scripts/upload-version.sh`：本地论文目录一键打包上传新版本脚本
- `texlite.config.tencent.example.json`：适配腾讯云单机部署的配置模板

---

## 常见问题（FAQ）

1. **为什么 PDF 卡片悬停没有缩略图？**
   请确认服务器已安装 `poppler-utils`（运行 `which pdftoppm` 验证），并且项目已成功编译出 PDF。
2. **为什么开启批注模式后点「语音输入」提示权限受限？**
   Chrome/Edge 在非 HTTPS 的 IP 网址上默认禁用麦克风接口。解决方法二选一：
   - 配置 Nginx + HTTPS 域名（推荐，永久彻底解决）；
   - 或临时使用系统自带听写（Mac 双击 `Fn` / Windows 按 `Win + H`），或在 Chrome 打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure` 将你的 `http://<IP>:5432` 加入白名单。
3. **2核 2G 腾讯云服务器编译大型论文会 OOM 吗？**
   请务必启用 2GB 以上 Swap（一键脚本已自动开启），并在 `texlite.config.json` 中将 `latex.maxCompileJobs` 设为 `1`。
4. **如何避免误把论文提交到 Git？**
   `.gitignore` 已默认忽略 `data/`、`texlite.config.json`、`run.sh`、`server.log`、`*.db` 与 `*.zip`。请始终将论文存放在 `data/` 下。

---

## 致谢与许可

- 本项目基于开源项目 **[SWUFE-DB-Group/TexLite](https://github.com/SWUFE-DB-Group/TexLite)** 开发，原始架构文档与运维手册保留在 [`DESIGN.md`](DESIGN.md)、[`OPERATIONS.md`](OPERATIONS.md) 与 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 遵循 **GNU Affero General Public License v3.0 (AGPL-3.0)**，详见 [`LICENSE`](LICENSE)。
