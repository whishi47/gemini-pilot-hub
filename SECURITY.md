# Security Policy

## 本地安全边界

本项目的 MCP 服务默认只监听 `127.0.0.1`。公钥端点需要显式配置隧道。敏感路径黑名单、Secret Shield 与可选只读模式用于降低本机密钥泄露风险。

## 报告漏洞

请通过 GitHub 仓库的 **Security → Report a vulnerability** 私聊维护者，不要在公开 Issue 中贴出可利用步骤、密钥或登录态样本。维护者会在确认后发布修复版本。

## 用户责任

- 不要把 `core/config.json`、`oauth-state.json`、HUD 账号文件提交到 Git。
- 隧道暴露到公网时，请启用 OAuth 2.1 或 Bearer Token，并限制允许访问的根目录。
- 工具会在本机执行 Shell 与文件操作，请只连接你信任的 AI 客户端。
