# Codex 桌面稳定版镜像

每个版本在一个 GitHub Release 中提供 Windows x64 和 ARM64 的 MSIX、macOS Apple Silicon 和 Intel 的 DMG、两个 macOS 完整更新 ZIP，以及官方 appcast 对该版本列出的全部差量包。版本清单、平台和总 SHA-256 校验文件、状态图随版本发布。

以 [26.1201.41126](https://github.com/Wangnov/codex-app-mirror/releases/tag/codex-app-26.1201.41126) 为例，16 个二进制文件和 5 个元数据或展示文件共 21 个附件。该版的 Windows MSIX 版本是 `26.1201.5006.0`，macOS build 是 `33981`。下一版本的差量文件数量取决于官方发布记录。

## 本机验收

需要 Python 3.12、Pillow、cryptography、Node.js 24、curl 和 GitHub CLI。为发布说明中的链接指定目标仓库。输出目录只放本次发布附件。

```powershell
$env:GITHUB_REPOSITORY = 'LiuShuKu/codex-windows-mirror'
python -m pip install pillow cryptography
python scripts/collect_codex.py --probe --version 26.1201.41126
python scripts/collect_codex.py --version 26.1201.41126 --output out/assets --notes out/notes.md
python scripts/release_assets.py --directory out/assets --repo $env:GITHUB_REPOSITORY --tag codex-app-26.1201.41126 --notes out/notes.md
```

最后一条命令在远程建草稿、上传并完整回下载每个附件，SHA-256 和字节数都通过后设为最新版。给相同命令加 `--check-only` 可再验收已发布版本。已发布的同一标签出现摘要冲突时，命令报告冲突并保留原发布。

## 持续同步

默认分支的 GitHub Actions 每 6 小时探测一次，支持手动运行。CI 使用标准 Linux runner，运行 `python scripts/sync_full.py`。旧版 x64 标签不会跳过完整发布。重复运行会核对官方来源、完整附件集合、GitHub 记录的摘要与已发布清单，仅在出现新版本时传输整个包。

私有 Release 需要有仓库读取权限。正式客户匿名下载需接入另行提供的分发服务。这里的工作流按官方来源收集桌面包，安装、首次启动以及客户端的网络回退需要在相应平台验收。
