# 使用说明

把本目录提交到公开仓库 `lymerin/lymerin`，默认分支使用 `main`，README 就会出现在个人主页。

## 修改与更新

- `profile.template.md`：主页的正文，可直接改简介、项目描述和链接。
- `scripts/update-profile.mjs`：使用 GitHub GraphQL 获取公开已合并 PR、代码增删量、仓库 stars 和近一年贡献，生成 `README.md` 与六张独立 SVG。
- `data/profile.json`：保留 PR 链接、合并日期与统计数据，便于核对。
- `assets/`：Hero、开源贡献、贡献分布与技术栈的深浅色 SVG，由脚本生成。
- `.github/workflows/update-profile.yml`：每天北京时间 09:17 刷新数据，也可手动运行。

本地更新（Node.js 22 或更高版本、GitHub CLI）：

```sh
gh auth login
node scripts/update-profile.mjs
```

离线生成（保留快照原验证日期）：

```sh
node scripts/update-profile.mjs --from-snapshot
```

旧快照缺少的 stars、增删量或年度活跃度显示为 `N/A`，不会补造数据。完整拉取成功后，这些值会自动更新；年度贡献查询受 token 限制时保留已有值或 `null`。

运行分页、快照兼容、模板和 SVG 布局检查：

```sh
node --test scripts/update-profile.test.mjs
```

定时更新使用 GitHub 自带的 token，无需额外服务。GitHub 的定时调度可能延迟，长期不活跃的公开仓库可能暂停定时任务。

只统计脚本中列出的四个上游项目的公开已合并 PR。搜索使用游标分页，超过单次查询的 1,000 条上限时按合并时间拆分。搜索不完整或数据校验失败时保留原有主页，不写入部分结果。

## 排版参考

采用 Linear / Vercel Bento 布局：身份与实习经历、可核对的贡献统计、Apache ShenYu 主卡与三张项目副卡、合入代码占比和双语技术栈。SVG 使用本地字体回退，无外部图片或统计服务依赖。

正文和贡献描述按自己的实际记录撰写，不复制参考主页的个人经历、身份和贡献数据。
