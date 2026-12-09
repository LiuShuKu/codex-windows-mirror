# Codex Windows x64 安装包同步

从 OpenAI 官方版本清单发现 Windows 稳定版，在微软商店目录核对应用身份、架构、大小、SHA-256，取得当次分发地址。新版本通过完整文件校验后进入本仓库的 GitHub Release。项目独立运行，使用 Node.js 24.16 或更高的 24.x 版本，无第三方 npm 依赖。

## 同步行为

GitHub Actions 每 6 小时在整点后第 17 分钟检查一次，也可以在 Actions 中手动运行 **Sync official Codex for Windows x64**。定时任务使用仓库默认分支，GitHub 可能延迟执行。

- 如果最新 Release 的清单、远端附件摘要和官方记录一致，任务跳过大文件下载。
- 发现新版时，流式下载 MSIX 至临时文件，计算 SHA-256，确认字节数与摘要后上传草稿。
- 草稿中的 MSIX 和 JSON 清单均经 GitHub 回报的摘要及大小复核，才将草稿设为最新。发布后重新读取 latest 做复验。
- 下载失败或校验失败时保留既有 Release。中断上传后，下次运行复用同一草稿中已验证的附件。上游回退、同版本出现不同摘要或草稿内容冲突时，任务报告失败，留给维护者核对。

## 在本机验收

```powershell
node --test
node --use-system-ca --use-env-proxy scripts/sync.mjs probe
node --use-system-ca --use-env-proxy scripts/sync.mjs verify
```

`probe` 只读取产品清单与商店目录。`verify` 获取临时文件地址、下载整个安装包、验证大小和 SHA-256，结束后删除本次临时目录。这两个命令均可在没有 GitHub 账号的机器上运行。微软分发接口用独立的微软公开根证书校验。其他请求使用 Node 的受信任 CA。网络必须可达 OpenAI、微软商店及对应分发 CDN。

## 在 GitHub 启用

在此仓库根目录执行。示例创建私有仓库；组织仓库可将仓库名换成有建仓权限的 `组织名/codex-windows-mirror`。工作流使用 GitHub 自动提供的仓库令牌。

```powershell
gh auth login --hostname github.com --web
gh repo create codex-windows-mirror --private --source . --remote origin --push
gh workflow run sync.yml
gh run list --workflow sync.yml --limit 3
```

首轮结束后查看 Releases。预期每版有 `Codex-Windows-x64.msix` 和 `manifest.json` 两个附件。清单包含版本、架构、文件名、字节数、SHA-256 与 tag。消费方应先读取清单，再按清单中的 tag 下载对应版本的附件，避免更新窗口中取到不同版本的文件。临时的微软分发地址不写入清单。

典型公开下载路径如下。私有仓库的 Releases 需要获准的 GitHub 身份，客户匿名下载需要另行配置公开分发渠道。面向客户分发时应核对官方安装包的再分发条件。首版没有引入自有 CDN 或额外对象存储。

```text
https://github.com/<owner>/<repo>/releases/latest/download/manifest.json
https://github.com/<owner>/<repo>/releases/download/<manifest.tag>/Codex-Windows-x64.msix
```

GitHub Actions 需要本仓库的 `contents: write` 来创建 Release，多个同步运行通过仓库级并发组串行化。工作流会在执行发布逻辑前运行完整回归测试。
