import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const login = 'lymerin';
export const projects = [
  { key: 'shenyu', repository: 'apache/shenyu', label: 'apache/shenyu' },
  { key: 'browserskill', repository: 'Tencent/BrowserSkill', label: 'Tencent/BrowserSkill' },
  { key: 'octop', repository: 'TencentCloud/Octop', label: 'TencentCloud/Octop' },
  { key: 'opentelemetry', repository: 'open-telemetry/opentelemetry-java-instrumentation', label: 'OpenTelemetry Java' },
];
const searchQuery = repository => `is:pr is:merged is:public author:${login}${repository ? ` repo:${repository}` : ''}`;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const nullable = value => integer(value) ? value : null;
const sum = values => values.every(integer) ? values.reduce((a, b) => a + b, 0) : null;
const number = value => integer(value) ? value.toLocaleString('en-US') : 'N/A';
const short = value => !integer(value) ? 'N/A' : value < 1000 ? String(value)
  : value < 1_000_000 ? `${(value / 1000).toFixed(1)}k` : `${(value / 1_000_000).toFixed(1)}m`;

// JSON on stdin avoids shell quoting on both PowerShell and Linux runners.
export function graphql(query) {
  const response = JSON.parse(execFileSync('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query }), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }));
  if (response.errors?.length) throw new Error(response.errors.map(error => error.message).join('; '));
  assert(response.data, 'GitHub returned no GraphQL data.');
  return response.data;
}

export function collect(previous = {}, api = graphql, now = new Date()) {
  const repositories = projects.map(project => {
    const [owner, name] = project.repository.split('/');
    const metadata = api(`{ repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { stargazerCount isPrivate } }`).repository;
    assert(metadata && !metadata.isPrivate && integer(metadata.stargazerCount), `Invalid public repository: ${project.repository}`);
    const prs = new Map();

    // Search caps each query at 1,000 results. Partition large result sets by
    // merge time, then paginate each partition with its own cursor.
    function search(from, until) {
      const range = from === undefined ? '' : ` merged:>=${new Date(from).toISOString()} merged:<${new Date(until).toISOString()}`;
      const query = searchQuery(project.repository) + range + ' sort:updated-desc';
      let cursor = null;
      const cursors = new Set();
      const partition = new Map();
      let expected;
      for (;;) {
        const result = api(`{ search(query: ${JSON.stringify(query)}, type: ISSUE, first: 100, after: ${JSON.stringify(cursor)}) {
          issueCount pageInfo { hasNextPage endCursor }
          nodes { ... on PullRequest { number title url mergedAt additions deletions } }
        } }`).search;
        assert(result && integer(result.issueCount), 'Invalid GitHub search result.');
        if (result.issueCount > 1000) {
          const start = from ?? 0;
          const end = until ?? now.getTime() + 1000;
          const middle = Math.floor((start + end) / 2000) * 1000;
          assert(middle > start && middle < end, 'Too many PRs merged in one second; search cannot be completed.');
          search(start, middle);
          search(middle, end);
          return;
        }
        expected ??= result.issueCount;
        assert.equal(result.issueCount, expected, 'GitHub search changed during pagination; retry the refresh.');
        assert(Array.isArray(result.nodes), 'Missing PR search nodes.');
        for (const pr of result.nodes) {
          assert(pr && integer(pr.number) && pr.number > 0 && pr.mergedAt && Number.isFinite(Date.parse(pr.mergedAt)), 'Unexpected unmerged PR in search.');
          assert(integer(pr.additions) && integer(pr.deletions), `Missing line counts for PR #${pr.number}.`);
          assert(typeof pr.title === 'string' && pr.url === `https://github.com/${project.repository}/pull/${pr.number}`, 'Unexpected PR identity.');
          partition.set(pr.number, pr);
        }
        if (!result.pageInfo?.hasNextPage) break;
        const next = result.pageInfo.endCursor;
        assert(result.nodes.length && typeof next === 'string' && next && !cursors.has(next), 'Missing or repeated search cursor.');
        cursors.add(next);
        cursor = next;
      }
      assert.equal(partition.size, expected, `Incomplete search for ${project.repository}; keep the previous profile.`);
      for (const [id, pr] of partition) prs.set(id, pr);
    }
    search();
    return { ...project, stargazerCount: metadata.stargazerCount, count: prs.size,
      prs: [...prs.values()].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.number - a.number) };
  });

  let activity = {
    totalCommitContributions: nullable(previous.activity?.totalCommitContributions),
    totalPullRequestContributions: nullable(previous.activity?.totalPullRequestContributions),
  };
  try {
    const result = api(`{ user(login: "lymerin") { contributionsCollection {
      startedAt endedAt totalCommitContributions totalPullRequestContributions
    } } }`).user?.contributionsCollection;
    assert(result && integer(result.totalCommitContributions) && integer(result.totalPullRequestContributions), 'Contribution totals unavailable.');
    activity = { ...result, updated: now.toISOString() };
  } catch {
    activity = { ...previous.activity, ...activity };
    console.warn('GitHub activity is unavailable; retaining previous values or null.');
  }
  return { login, updated: now.toISOString(), activity, repositories };
}

export function normalize(snapshot) {
  assert(snapshot && Number.isFinite(Date.parse(snapshot.updated)), 'Snapshot needs a valid verification date.');
  const repositories = projects.map(project => {
    const record = snapshot.repositories?.find(item => item.repository === project.repository);
    assert(record && Array.isArray(record.prs), `Missing snapshot repository: ${project.repository}`);
    const seen = new Set();
    const prs = record.prs.map(pr => {
      assert(integer(pr.number) && pr.number > 0 && pr.mergedAt && Number.isFinite(Date.parse(pr.mergedAt)), `Invalid merged PR in ${project.repository}`);
      assert(typeof pr.title === 'string' && pr.url === `https://github.com/${project.repository}/pull/${pr.number}`, 'Invalid snapshot PR identity.');
      assert(!seen.has(pr.number), `Duplicate snapshot PR #${pr.number}`);
      seen.add(pr.number);
      return { ...pr, additions: nullable(pr.additions), deletions: nullable(pr.deletions) };
    });
    assert.equal(record.count, prs.length, `Invalid snapshot count: ${project.repository}`);
    return { ...record, ...project, stargazerCount: nullable(record.stargazerCount), prs };
  });
  return { ...snapshot, login, activity: {
    ...snapshot.activity,
    totalCommitContributions: nullable(snapshot.activity?.totalCommitContributions),
    totalPullRequestContributions: nullable(snapshot.activity?.totalPullRequestContributions),
  }, repositories };
}

const palettes = {
  dark: { surface: '#0a0a0a', card: '#111111', border: '#262626', strong: '#3f3f46', fg: '#fafafa', muted: '#a1a1aa', dim: '#71717a', green: '#3fb950', red: '#f85149', link: '#58a6ff', glow: '#3b82f6' },
  light: { surface: '#fafafa', card: '#ffffff', border: '#e4e4e7', strong: '#a1a1aa', fg: '#09090b', muted: '#52525b', dim: '#71717a', green: '#1a7f37', red: '#cf222e', link: '#0969da', glow: '#2563eb' },
};
const sans = 'Segoe UI, PingFang SC, Microsoft YaHei, Arial, sans-serif';
const mono = 'Cascadia Code, Consolas, Menlo, monospace';
const clean = value => String(value).replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\uFE0E\uFE0F\u200D\u20E3]/gu, '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, '').replace(/\s+/gu, ' ').trim();
export const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
// Conservative text estimates reserve one em for CJK and .62 em for ASCII.
export const textWidth = (value, size = 12) => [...String(value)].reduce((width, char) => width + (char.codePointAt(0) >= 0x2e80 || char === '…' ? 1 : 0.62) * size, 0);
export function truncate(value, maxWidth, size = 12) {
  let result = clean(value);
  if (textWidth(result, size) <= maxWidth) return result;
  const chars = [...result];
  while (chars.length && textWidth(chars.join('') + '…', size) > maxWidth) chars.pop();
  return chars.join('').trimEnd() + '…';
}

function canvas(height, title, p) {
  const elements = [];
  const add = element => elements.push(element);
  const rect = (x, y, width, h, fill, stroke = 'none', radius = 0, extra = '') => add(`<rect x="${x}" y="${y}" width="${width}" height="${h}" rx="${radius}" fill="${fill}" stroke="${stroke}" ${extra}/>`);
  const card = (x, y, width, h, accent = false) => rect(x + 0.6, y + 0.6, width - 1.2, h - 1.2, p.card, accent ? p.strong : p.border, 12);
  const line = (x1, y, x2) => add(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${p.border}"/>`);
  const text = (x, y, value, { size = 12, color = p.fg, weight = 400, anchor = 'start', font = sans, maxWidth = 860 - x - 20 } = {}) => {
    assert(size >= 12, 'SVG text must be at least 12px.');
    add(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="${anchor}" font-family="${xml(font)}">${xml(truncate(value, maxWidth, size))}</text>`);
  };
  const diff = (right, y, additions, deletions, size = 12) => {
    const plus = integer(additions) ? `+${number(additions)}` : 'N/A';
    const minus = integer(deletions) ? `-${number(deletions)}` : 'N/A';
    const minusWidth = textWidth(minus, size);
    text(right, y, minus, { size, color: p.red, anchor: 'end', font: mono, maxWidth: minusWidth });
    text(right - minusWidth - 4, y, '/', { size, color: p.dim, anchor: 'end', font: mono, maxWidth: 8 });
    text(right - minusWidth - 16, y, plus, { size, color: p.green, anchor: 'end', font: mono, maxWidth: textWidth(plus, size) });
    return textWidth(plus, size) + minusWidth + 24;
  };
  return { add, rect, card, line, text, diff, finish: () => `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="860" height="${height}" viewBox="0 0 860 ${height}" role="img" aria-labelledby="title">\n<title id="title">${xml(title)}</title>\n${elements.join('\n')}\n</svg>\n` };
}

export function model(snapshot) {
  const records = Object.fromEntries(snapshot.repositories.map(record => [record.key, {
    ...record, additions: sum(record.prs.map(pr => pr.additions)), deletions: sum(record.prs.map(pr => pr.deletions)),
    starsShort: short(record.stargazerCount),
    url: `https://github.com/${record.repository}/pulls?q=${encodeURIComponent(searchQuery(record.repository))}`,
  }]));
  const total = {
    count: sum(snapshot.repositories.map(record => record.count)),
    additions: sum(Object.values(records).map(record => record.additions)),
    stars: sum(snapshot.repositories.map(record => record.stargazerCount)),
  };
  total.additionsShort = short(total.additions);
  total.starsShort = short(total.stars);
  return { ...records, total, activity: {
    commits: number(snapshot.activity?.totalCommitContributions),
    prs: number(snapshot.activity?.totalPullRequestContributions),
  } };
}

function hero(p, data) {
  const { shenyu, total, activity } = data;
  const s = canvas(228, 'Lymerin Profile Hero · 开源贡献与个人简介', p);
  const { add, rect, card, line, text } = s;
  card(0, 0, 500, 228);
  add(`<defs><radialGradient id="glow" cx="92%" cy="8%" r="65%"><stop offset="0" stop-color="${p.glow}" stop-opacity="0.22"/><stop offset="1" stop-color="${p.glow}" stop-opacity="0"/></radialGradient></defs>`);
  rect(1.2, 1.2, 497.6, 225.6, 'url(#glow)', 'none', 11);
  text(28, 54, 'Lymerin', { size: 38, weight: 700, maxWidth: 180 });
  const handleX = Math.ceil(28 + textWidth('Lymerin', 38)) + 8;
  text(handleX, 52, '@lymerin', { size: 14, color: p.dim, font: mono });
  rect(28, 72, 158, 36, p.surface, p.strong, 9);
  text(107, 95, '厦门大学 · XMU', { size: 14.5, weight: 700, anchor: 'middle', maxWidth: 142 });
  rect(198, 72, 232, 36, p.green, p.green, 9, 'fill-opacity="0.10" stroke-opacity="0.60" stroke-width="1.3"');
  add(`<circle cx="218" cy="90" r="4.2" fill="${p.green}"/>`);
  text(234, 95, 'Shopee（虾皮）· 实习生', { size: 14.5, weight: 700, maxWidth: 182 });
  text(28, 142, 'Java 后端 · API 网关与云原生基础架构', { size: 14.5, weight: 600, maxWidth: 444 });
  text(28, 168, '专注网关弹性扩缩容、高并发治理与 AI Agent 工程。', { size: 13, color: p.muted, maxWidth: 444 });
  line(28, 184, 472);
  text(28, 206, `Apache ShenYu 开源贡献者 · ${shenyu.count} Merged PRs`, { color: p.dim, font: mono, maxWidth: 444 });
  card(512, 0, 348, 228);
  text(538, 34, '开源战绩 · VERIFIED IMPACT', { size: 12.5, weight: 600, color: p.muted, maxWidth: 296 });
  const large = (x, value, width) => text(x, 88, value, { size: Math.max(12, Math.min(38, width / textWidth(value, 1))), weight: 700, maxWidth: width });
  large(538, String(total.count), 125);
  large(686, integer(total.additions) ? `+${total.additionsShort}` : 'N/A', 148);
  text(538, 120, '已合并 PR · Merged', { color: p.muted, maxWidth: 136 });
  text(686, 120, '合入代码 · Lines', { color: p.muted, maxWidth: 148 });
  line(538, 134, 834);
  text(538, 156, `Apache ShenYu: ${shenyu.count} PRs · ${shenyu.starsShort} stars`, { weight: 500, maxWidth: 296 });
  text(538, 179, `覆盖 4 个上游项目 · ${total.starsShort} stars`, { color: p.muted, maxWidth: 296 });
  text(538, 202, `近一年活跃: ${activity.commits} Commits / ${activity.prs} PRs`, { color: p.dim, maxWidth: 296 });
  return s.finish();
}

const flagship = [9170, 9126, 9085, 9044, 9169, 9124, 9015, 8796];
export function featuredPRs(prs) {
  const recent = [...prs].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.number - a.number);
  const preferred = flagship.map(id => prs.find(pr => pr.number === id)).filter(Boolean);
  return [...preferred, ...recent.filter(pr => !flagship.includes(pr.number))].slice(0, 8);
}

function oss(p, data) {
  const { shenyu } = data;
  const s = canvas(446, '开源社区贡献 · Open Source Contributions', p);
  const { card, rect, line, text, diff } = s;
  card(0, 0, 860, 236, true);
  text(22, 35, 'apache/shenyu', { size: 17, weight: 600, maxWidth: 158 });
  const badge = `${shenyu.count} merged`;
  const badgeWidth = Math.max(94, textWidth(badge, 12) + 20);
  const badgeX = Math.ceil(22 + textWidth('apache/shenyu', 17)) + 12;
  rect(badgeX, 15, badgeWidth, 28, p.surface, p.border, 6);
  text(badgeX + badgeWidth / 2, 34, badge, { anchor: 'middle', color: p.muted, maxWidth: badgeWidth - 16 });
  const statsEnd = badgeX + badgeWidth + 24 + textWidth(`+${number(shenyu.additions)}/-${number(shenyu.deletions)}`, 12);
  diff(statsEnd, 34, shenyu.additions, shenyu.deletions);
  text(838, 34, `${shenyu.starsShort} stars`, { anchor: 'end', font: mono, color: p.dim, maxWidth: 140 });
  text(22, 76, '推进 Kubernetes 网关弹性扩缩容：数据面指标与优雅排空、控制面单写者与多规则稳定窗口。', { size: 13, color: p.muted, maxWidth: 816 });
  text(22, 98, '补齐 Pod 发现与活跃流缩容保护，持续修复 Failover、负载均衡、AI 网关与 CI/E2E 稳定性问题。', { size: 13, color: p.muted, maxWidth: 816 });
  line(22, 116, 838);
  // Eight PRs in the reference's two-column, four-row feed.
  featuredPRs(shenyu.prs).forEach((pr, index) => {
    const x = index % 2 === 0 ? 22 : 444;
    const right = index % 2 === 0 ? 416 : 838;
    const y = 140 + Math.floor(index / 2) * 26;
    const statsWidth = diff(right, y, pr.additions, pr.deletions);
    const idWidth = textWidth(`#${pr.number}`, 12) + 12;
    text(x, y, `#${pr.number}`, { color: p.link, font: mono, maxWidth: idWidth - 8 });
    const title = pr.title.replace(/^(?:feat|fix|chore|docs|test|refactor)(?:\([^)]*\))?:\s*/i, '');
    text(x + idWidth, y, title, { color: p.muted, maxWidth: right - statsWidth - 12 - x - idWidth });
  });

  const summaries = {
    octop: ['修复应用内升级的安装流程，', '校验升级结果与实际运行版本。'],
    browserskill: ['完善后台会话的输入就绪检查，', '检测浏览器未采用指定下载目录。'],
    opentelemetry: ['修复 Spring Rabbit 重复遥测，', '避免同次消息生成重复 process 记录。'],
  };
  ['octop', 'browserskill', 'opentelemetry'].forEach((key, index) => {
    const record = data[key];
    const x = index * 291;
    card(x, 252, 278, 192);
    // Star counts get a separate row so long repository names remain readable.
    text(x + 18, 282, record.label, { size: 14, weight: 600, maxWidth: 242 });
    text(x + 18, 305, `${record.starsShort} stars`, { color: p.dim, font: mono, maxWidth: 242 });
    text(x + 18, 330, `${record.count} merged`, { color: p.muted, maxWidth: 82 });
    diff(x + 260, 330, record.additions, record.deletions);
    text(x + 18, 357, summaries[key][0], { color: p.muted, maxWidth: 242 });
    text(x + 18, 378, summaries[key][1], { color: p.muted, maxWidth: 242 });
    line(x + 18, 394, x + 260);
    const ids = [...record.prs].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).map(pr => `#${pr.number}`).join(' · ');
    text(x + 18, 421, ids || '暂无已合并 PR · No merged PRs', { color: p.link, font: mono, maxWidth: 242 });
  });
  return s.finish();
}

function bottom(p, data) {
  const s = canvas(214, '贡献分布与技术栈 · Distribution & Tech Stack', p);
  const { add, card, rect, text } = s;
  card(0, 0, 422, 214);
  text(22, 32, '各仓库合入代码占比 · MERGED ADDITIONS', { size: 12.5, weight: 600, color: p.muted, maxWidth: 378 });
  const records = ['shenyu', 'octop', 'opentelemetry', 'browserskill'].map(key => data[key])
    .sort((a, b) => (b.additions ?? -1) - (a.additions ?? -1));
  const colors = [p.fg, p.muted, p.dim, p.strong];
  const complete = integer(data.total.additions);
  const total = data.total.additions;
  rect(22, 51, 378, 10, p.border, 'none', 5);
  add('<defs><clipPath id="bar"><rect x="22" y="51" width="378" height="10" rx="5"/></clipPath></defs>');
  let offset = 0;
  records.forEach((record, index) => {
    // No minimum-width inflation: each segment has its exact additions share.
    const width = complete && total > 0 ? 378 * record.additions / total : 0;
    rect(22 + offset, 51, width, 10, colors[index], 'none', 0, 'clip-path="url(#bar)"');
    offset += width;
    const y = 92 + index * 30;
    rect(22, y - 9, 10, 10, colors[index], 'none', 2);
    const label = record.key === 'opentelemetry' ? 'opentelemetry-java' : record.repository;
    const percentage = complete ? `${(total > 0 ? 100 * record.additions / total : 0).toFixed(1)}%` : 'N/A';
    const value = `${percentage} (${integer(record.additions) ? '+' : ''}${number(record.additions)})`;
    const valueWidth = textWidth(value, 12);
    text(40, y, label, { font: mono, maxWidth: 400 - valueWidth - 14 - 40 });
    text(400, y, value, { anchor: 'end', color: p.muted, font: mono, maxWidth: valueWidth });
  });
  card(438, 0, 422, 214);
  text(460, 32, '技术栈 · TECH STACK', { size: 12.5, weight: 600, color: p.muted, maxWidth: 378 });
  const rows = [
    ['后端与网关 · BACKEND & GATEWAY', ['Java 17/21', 'Spring Boot', 'WebFlux', 'Netty']],
    ['云原生与可观测 · CLOUD NATIVE', ['Kubernetes', 'Prometheus', 'OpenTelemetry', 'Docker']],
    ['AI Agent 与工程 · AGENT & TOOLING', ['MCP', 'Python', 'TypeScript', 'GitHub Actions']],
  ];
  rows.forEach(([label, skills], index) => {
    const y = 60 + index * 56;
    text(460, y, label, { color: p.muted, maxWidth: 378 });
    let x = 460;
    for (const skill of skills) {
      const width = textWidth(skill, 12) + 14;
      rect(x, y + 9, width, 24, p.surface, p.border, 5);
      text(x + width / 2, y + 25, skill, { anchor: 'middle', maxWidth: width - 12 });
      x += width + 6;
    }
    assert(x - 6 <= 840, 'Tech stack row exceeds its card.');
  });
  return s.finish();
}

function repoButton(p, label, count) {
  const safeLabel = clean(label);
  const countText = String(count);
  const size = 13;
  const labelW = textWidth(safeLabel, size);
  const dotW = textWidth('·', size);
  const countW = textWidth(countText, size);
  const gap = 6;
  const contentW = labelW + gap + dotW + gap + countW;
  const width = Math.ceil(contentW + 26);
  const startX = (width - contentW) / 2;
  const title = `${safeLabel} · ${countText}`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="38" viewBox="0 0 ${width} 38" role="img" aria-labelledby="title">\n<title id="title">${xml(title)}</title>\n<rect x="0.6" y="0.6" width="${width - 1.2}" height="36.8" rx="11" fill="${p.card}" stroke="${p.border}" />\n<text x="${startX}" y="23.5" font-size="${size}" font-weight="500" fill="${p.fg}" text-anchor="start" font-family="${xml(sans)}">${xml(safeLabel)}</text>\n<text x="${startX + labelW + gap}" y="23.5" font-size="${size}" font-weight="600" fill="${p.dim}" text-anchor="start" font-family="${xml(sans)}">·</text>\n<text x="${startX + labelW + gap + dotW + gap}" y="23.5" font-size="${size}" font-weight="700" fill="${p.green}" text-anchor="start" font-family="${xml(mono)}">${xml(countText)}</text>\n</svg>\n`;
}

function blogBar(p) {
  const s = canvas(44, '技术博客 · lymerinblog.z7.web.core.windows.net/zh-cn/', p);
  s.card(0, 0, 860, 44, true);
  s.text(22, 26.5, '技术博客 · BLOG', { size: 13, weight: 600, maxWidth: 128 });
  s.text(156, 26.5, '记录开源排查、网关架构与 AI Agent 工程笔记', { size: 12.5, color: p.muted, maxWidth: 340 });
  s.text(838, 26.5, 'lymerinblog.z7.web.core.windows.net/zh-cn/ →', { size: 12, color: p.link, anchor: 'end', font: mono, maxWidth: 340 });
  return s.finish();
}

export function render(snapshot, template) {
  const data = model(snapshot);
  const values = { 'total.count': data.total.count,
    'all.url': `https://github.com/pulls?q=${encodeURIComponent(searchQuery() + projects.map(project => ` repo:${project.repository}`).join(''))}`,
    'verified.date': new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(snapshot.updated)),
  };
  for (const project of projects) {
    values[`${project.key}.count`] = data[project.key].count;
    values[`${project.key}.url`] = data[project.key].url;
  }
  const readme = template.replace(/\{\{([^{}]+)\}\}/g, (placeholder, key) => key in values ? xml(values[key]) : placeholder);
  assert(!/\{\{[\s\S]*?\}\}/.test(readme), 'Unresolved template value.');
  const assets = {};
  for (const [theme, palette] of Object.entries(palettes)) {
    assets[`hero-${theme}.svg`] = hero(palette, data);
    assets[`oss-${theme}.svg`] = oss(palette, data);
    assets[`bottom-${theme}.svg`] = bottom(palette, data);
    assets[`btn-blog-${theme}.svg`] = blogBar(palette);
    assets[`btn-repo-shenyu-${theme}.svg`] = repoButton(palette, 'apache/shenyu', data.shenyu.count);
    assets[`btn-repo-octop-${theme}.svg`] = repoButton(palette, 'TencentCloud/Octop', data.octop.count);
    assets[`btn-repo-browserskill-${theme}.svg`] = repoButton(palette, 'Tencent/BrowserSkill', data.browserskill.count);
    assets[`btn-repo-opentelemetry-${theme}.svg`] = repoButton(palette, 'OpenTelemetry Java', data.opentelemetry.count);
  }
  return { readme, assets };
}

export function main() {
  const filename = path.join(root, 'data/profile.json');
  const previous = existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : {};
  const offline = process.argv.includes('--from-snapshot');
  const snapshot = normalize(offline ? previous : collect(previous));
  // Finish validation and rendering before overwriting any previous output.
  const { readme, assets } = render(snapshot, readFileSync(path.join(root, 'profile.template.md'), 'utf8'));
  mkdirSync(path.join(root, 'data'), { recursive: true });
  mkdirSync(path.join(root, 'assets'), { recursive: true });
  writeFileSync(path.join(root, 'README.md'), readme);
  writeFileSync(filename, JSON.stringify(snapshot, null, 2) + '\n');
  for (const [name, svg] of Object.entries(assets)) writeFileSync(path.join(root, 'assets', name), svg);
  console.log(`${offline ? 'Stored snapshot rendered (no live fetch)' : 'Live GitHub GraphQL refresh complete'} · verified ${snapshot.updated}`);
  console.log(JSON.stringify(snapshot.repositories.map(record => ({ repository: record.repository, merged: record.count, stars: record.stargazerCount })), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) {
    console.error(`Profile update failed; existing outputs retained. ${error.message}`);
    process.exitCode = 1;
  }
}
