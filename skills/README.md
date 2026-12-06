# Skills

本目录存放可独立下载使用的 AI Agent Skills。skill 采用通用的 `SKILL.md` 格式（文件夹 + SKILL.md 主文件 + references 参考资料），所有支持 Agent Skills 的智能体都能直接使用。

| Skill | 用途 |
|---|---|
| [pi-agent-dev](./pi-agent-dev/) | pi SDK（[@earendil-works/pi-coding-agent](https://github.com/earendil-works/pi)）二次开发指导：起步检查清单、自定义工具、扩展与事件、会话管理、服务端接入、安全与隔离、踩坑索引，附带离线验证套件。API 核对到 v1.8.0 |

## 怎么安装

把 skill 文件夹放进你所用的智能体的 skills 目录即可，无需其他配置：

| 智能体 | 用户级目录 | 项目级目录 |
|---|---|---|
| Claude Code | `~/.claude/skills/pi-agent-dev/` | `<项目>/.claude/skills/pi-agent-dev/` |
| ZCode | `~/.zcode/skills/pi-agent-dev/` | — |
| Codex | `~/.codex/skills/pi-agent-dev/` | — |
| pi | `~/.pi/agent/skills/pi-agent-dev/` | `<项目>/.pi/skills/pi-agent-dev/` |

> 各智能体的 skills 目录以其官方文档为准；Windows 下 `~` 即 `%USERPROFILE%`。也兼容 `.agents/skills/` 这类跨工具共享目录约定。

下载方式任选其一：

```bash
# 方式一：克隆整个仓库后拷贝
git clone https://github.com/buchidonggua/dg-ai-notes.git
cp -r dg-ai-notes/skills/pi-agent-dev ~/.claude/skills/
```

```bash
# 方式二：只拉 skills 目录（浅克隆 + 稀疏检出）
git clone --depth 1 --filter=blob:none --sparse https://github.com/buchidonggua/dg-ai-notes.git
cd dg-ai-notes && git sparse-checkout set skills
cp -r skills/pi-agent-dev ~/.claude/skills/
```

- 方式三：在 GitHub 页面点 **Code → Download ZIP**，解压后取出 `skills/pi-agent-dev/` 文件夹。

装好后无需重启即可在对话中触发；skill 的触发条件写在 `SKILL.md` 的 frontmatter description 里。变更记录见各 skill 目录下的 `CHANGELOG.md`。
