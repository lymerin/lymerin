import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { collect, featuredPRs, model, normalize, projects, render, textWidth, truncate, xml } from './update-profile.mjs';

const pr = (repository, number, extra = {}) => ({ number, title: `fix: upstream request handling ${number}`,
  url: `https://github.com/${repository}/pull/${number}`, mergedAt: '2026-12-20T12:00:00Z', additions: number, deletions: 2, ...extra });
const snapshot = () => ({ login: 'lymerin', updated: '2026-12-21T07:21:29.359Z',
  activity: { totalCommitContributions: 342, totalPullRequestContributions: 88 },
  repositories: projects.map((project, i) => ({ ...project, stargazerCount: 1000 * (i + 1), count: 1, prs: [pr(project.repository, i + 1)] })),
});
const page = (nodes, issueCount = nodes.length, endCursor = null) => ({ search: {
  issueCount, nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor },
} });
const template = readFileSync(new URL('../profile.template.md', import.meta.url), 'utf8');
const decode = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name]);

function textBounds(svg) {
  return [...svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)].map(([, attrs, value]) => {
    const get = name => attrs.match(new RegExp(`(?:^| )${name}="([^"]*)"`))?.[1];
    const size = Number(get('font-size'));
    const width = textWidth(decode(value), size);
    const x = Number(get('x'));
    const y = Number(get('y'));
    const left = x - (get('text-anchor') === 'end' ? width : get('text-anchor') === 'middle' ? width / 2 : 0);
    return { value: decode(value), size, left, right: left + width, top: y - size, bottom: y + size * 0.2 };
  });
}

function validateLayout(assets) {
  for (const [name, svg] of Object.entries(assets)) {
    const width = Number(svg.match(/width="([\d.]+)"/)[1]);
    const height = Number(svg.match(/height="([\d.]+)"/)[1]);
    const bounds = textBounds(svg);
    for (const a of bounds) {
      assert(a.size >= 12, `${name}: small font`);
      assert(a.left >= 0 && a.right <= width + 0.01 && a.top >= 0 && a.bottom <= height, `${name}: text outside viewport: ${a.value}`);
    }
    for (let i = 0; i < bounds.length; i++) {
      for (const b of bounds.slice(i + 1)) {
        const a = bounds[i];
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        assert(overlapX <= 0.1 || overlapY <= 0.1, `${name}: overlapping text: ${a.value} / ${b.value}`);
      }
    }
    assert(!/var\(--|<image\b|<foreignObject\b|<script\b|(?:href|src)="https?:/.test(svg), `${name}: external dependency or CSS variable`);
  }
}

test('GraphQL follows endCursor beyond 100 PRs, deduplicates numbers, and retains restricted activity', () => {
  const queries = [];
  const now = new Date('2026-12-22T00:00:00Z');
  const result = collect({ activity: { totalCommitContributions: 17, totalPullRequestContributions: 23 } }, query => {
    queries.push(query);
    if (query.includes('contributionsCollection')) throw new Error('Restricted token');
    if (query.includes('stargazerCount')) return { repository: { stargazerCount: 9001, isPrivate: false } };
    const repository = projects.find(project => query.includes(`repo:${project.repository} `)).repository;
    if (repository !== 'apache/shenyu') return page([]);
    if (query.includes('after: null')) return page(Array.from({ length: 100 }, (_, i) => pr(repository, i + 1)), 101, 'PAGE_TWO');
    assert(query.includes('after: "PAGE_TWO"'));
    return page([pr(repository, 100), pr(repository, 101)], 101);
  }, now);
  assert.equal(result.repositories[0].count, 101);
  assert.equal(result.repositories[0].prs.length, 101);
  assert.equal(result.repositories[0].stargazerCount, 9001);
  assert.equal(result.activity.totalCommitContributions, 17);
  assert.equal(result.activity.totalPullRequestContributions, 23);
  assert.equal(result.updated, now.toISOString());
  assert(queries.filter(query => query.includes('search(')).every(query => query.includes('is:public') && query.includes('mergedAt additions deletions')));
});

test('searches above 1,000 results split into merge-time partitions and paginate completely', () => {
  let partitions = 0;
  const result = collect({}, query => {
    if (query.includes('contributionsCollection')) return { user: { contributionsCollection: { totalCommitContributions: 0, totalPullRequestContributions: 0 } } };
    if (query.includes('stargazerCount')) return { repository: { stargazerCount: 1, isPrivate: false } };
    const repository = projects.find(project => query.includes(`repo:${project.repository} `)).repository;
    if (repository !== 'apache/shenyu') return page([]);
    if (!query.includes('merged:>=')) return page([], 1001);
    const start = Date.parse(query.match(/merged:>=(\S+)/)[1]);
    const count = start === 0 ? 500 : 501;
    const base = start === 0 ? 0 : 500;
    const cursor = JSON.parse(query.match(/after: (null|"[^"]*")/)[1]);
    const offset = cursor === null ? 0 : Number(cursor);
    if (offset === 0) partitions++;
    return page(Array.from({ length: Math.min(100, count - offset) }, (_, i) => pr(repository, base + offset + i + 1)), count,
      offset + 100 < count ? String(offset + 100) : null);
  });
  assert.equal(partitions, 2);
  assert.equal(result.repositories[0].count, 1001);
  assert.equal(result.activity.totalCommitContributions, 0);
});

test('unmerged, incomplete, and stuck search results fail instead of publishing partial counts', () => {
  for (const bad of [
    page([pr('apache/shenyu', 1, { mergedAt: null })]),
    page([pr('apache/shenyu', 1)], 2),
    page([pr('apache/shenyu', 1)], 2, 'SAME_CURSOR'),
    page([pr('apache/shenyu', 1, { additions: null })]),
  ]) {
    assert.throws(() => collect({}, query => query.includes('stargazerCount')
      ? { repository: { stargazerCount: 0, isPrivate: false } } : bad));
  }
});

test('legacy snapshots retain verification date and unknown metrics without inventing zero values', () => {
  const legacy = snapshot();
  delete legacy.activity;
  for (const repo of legacy.repositories) {
    delete repo.stargazerCount;
    delete repo.prs[0].additions;
    delete repo.prs[0].deletions;
  }
  const normalized = normalize(legacy);
  assert.equal(normalized.activity.totalCommitContributions, null);
  assert.equal(model(normalized).total.additions, null);
  assert.equal(normalized.updated, legacy.updated);
  const result = render(normalized, template);
  assert.match(result.assets['hero-dark.svg'], /N\/A/);
  assert.match(result.readme, /更新于 2026-12-21/);
  assert(!result.readme.includes('{{'));
  validateLayout(result.assets);
});

test('populated and zero-contribution snapshots render without collisions or invalid number output', () => {
  for (const empty of [false, true]) {
    const data = snapshot();
    if (empty) for (const repo of data.repositories) { repo.count = 0; repo.prs = []; }
    const result = render(normalize(data), template);
    validateLayout(result.assets);
    for (const svg of Object.values(result.assets)) assert(!/NaN|Infinity|undefined/.test(svg));
  }
});

test('enriched multi-PR snapshots keep five-digit diffs and large totals inside their cards', () => {
  const data = snapshot();
  for (const [i, repo] of data.repositories.entries()) {
    repo.stargazerCount = 12_345 * (i + 1);
    repo.prs = Array.from({ length: 8 }, (_, n) => pr(repo.repository, 10_000 + n, { additions: 1000 * (n + 1), deletions: 100 * (n + 1) }));
    repo.count = repo.prs.length;
  }
  validateLayout(render(normalize(data), template).assets);
});

test('distribution segment widths match exact additions shares and legends follow descending additions', () => {
  const data = normalize(snapshot());
  const svg = render(data, template).assets['bottom-dark.svg'];
  const widths = [...svg.matchAll(/<rect[^>]*width="([\d.]+)"[^>]*clip-path="url\(#bar\)"/g)].map(match => Number(match[1]));
  assert.deepEqual(widths, [4, 3, 2, 1].map(additions => 378 * additions / 10));
  assert(Math.abs(widths.reduce((a, b) => a + b) - 378) < 1e-9);
  const labels = textBounds(svg).filter(item => ['apache/shenyu', 'TencentCloud/Octop', 'opentelemetry-java', 'Tencent/BrowserSkill'].includes(item.value)).map(item => item.value);
  assert.deepEqual(labels, ['opentelemetry-java', 'TencentCloud/Octop', 'Tencent/BrowserSkill', 'apache/shenyu']);
});

test('flagship selection prefers the eight specified PRs and fills gaps with most recently merged', () => {
  const prs = [pr('apache/shenyu', 10), pr('apache/shenyu', 9170), pr('apache/shenyu', 8796),
    pr('apache/shenyu', 11, { mergedAt: '2026-12-21T00:00:00Z' })];
  assert.deepEqual(featuredPRs(prs).map(item => item.number), [9170, 8796, 11, 10]);
});

test('XML escaping, Unicode truncation, and unresolved placeholder assertion', () => {
  assert.equal(xml('&<>"\''), '&amp;&lt;&gt;&quot;&apos;');
  const title = '中文 mixed title with & <tags> "quotes"';
  assert(textWidth(truncate(title, 100, 12), 12) <= 100);
  assert.throws(() => render(normalize(snapshot()), '{{missing.value}}'), /Unresolved/);
  const data = snapshot();
  data.repositories[0].prs[0].title = 'fix: & <tag> "quote" \'apostrophe\' ' + String.fromCodePoint(0x1f680);
  const svg = render(normalize(data), template).assets['oss-dark.svg'];
  assert(!/[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}]/u.test(svg));
  assert(svg.includes('&amp;') && svg.includes('&lt;'));
});

test('checked-in outputs have no emoji, prohibited name, unresolved values, or text collisions', () => {
  const names = readdirSync(new URL('../assets/', import.meta.url)).filter(name => name.endsWith('.svg'));
  assert.equal(names.length, 22);
  const assets = Object.fromEntries(names.map(name => [name, readFileSync(new URL(`../assets/${name}`, import.meta.url), 'utf8')]));
  const docs = ['README.md', 'profile.template.md'].map(name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));
  for (const content of [...docs, ...Object.values(assets)]) {
    assert(!/[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\uFE0F\u20E3]/u.test(content), 'Unexpected emoji');
    assert(!content.includes('Context' + 'Weave'), 'Unexpected prohibited name');
  }
  assert(!docs[0].includes('{{'));
  validateLayout(assets);
});
