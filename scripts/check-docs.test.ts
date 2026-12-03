import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { checkDocs, type CheckDocsResult } from './check-docs.ts';

const story = (id: string) => `<a id="${id.toLowerCase()}"></a>\n\n## ${id}：用户协作\n\n用户推进工作。\n`;
const product = (mapping = '') => `# 产品需求\n\n类型：产品需求\n\n${mapping}\n\n## 解决的问题\n\n继续协作。\n`;
const technical = (extra = '') => `# 技术需求\n\n类型：技术需求\n\n${extra}\n`;
const association = (...ids: string[]) =>
  `对应用户故事：${ids.map((id) => `[${id}](../../vision.md#${id.toLowerCase()})`).join('、')}`;

function createFixture(vision = story('US-001'), files: Record<string, string> = {}) {
  const temporaryRoot = resolve(tmpdir());
  const root = mkdtempSync(join(temporaryRoot, 'amadeus-doc-check-'));
  onTestFinished(() => {
    expect(dirname(root)).toBe(temporaryRoot);
    expect(basename(root).startsWith('amadeus-doc-check-')).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
  const initialization = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
  if (initialization.error) throw initialization.error;
  expect(initialization.status, initialization.stderr).toBe(0);
  const write = (name: string, content: string) => {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write('docs/vision.md', `# 产品愿景\n\n${vision}`);
  for (const [name, content] of Object.entries(files)) write(name, content);
  return { root, write, check: () => checkDocs(root) };
}

function expectFailureFor(result: CheckDocsResult, name: string, id?: string) {
  expect(result.errors.length, 'The invalid documentation must fail validation.').toBeGreaterThan(0);
  expect(
    result.errors.some((error) => error.replaceAll('\\', '/').includes(name)),
    result.errors.join('\n'),
  ).toBe(true);
  if (id) {
    expect(
      result.errors.some((error) => error.toLowerCase().includes(id.toLowerCase())),
      result.errors.join('\n'),
    ).toBe(true);
  }
}

describe('checkDocs', () => {
  it('allows story gaps and ordering differences and multiple linked stories', () => {
    const repository = createFixture(story('US-009') + story('US-002'), {
      'docs/prd/proposed/2026-11-16-product.md': product(association('US-002', 'US-009')),
      'docs/prd/implemented/2026-11-16-technical.md': technical(),
    });
    const result = repository.check();
    expect(result.errors).toEqual([]);
    expect(result.stories).toBe(2);
  });

  describe('rejects invalid stories and anchors', () => {
    const cases: readonly [string, string, string][] = [
      ['duplicate story', story('US-001') + '\n## US-001：重复故事\n', 'US-001'],
      ['missing anchor', '## US-001：没有锚点\n', 'US-001'],
      ['duplicate anchor', story('US-001') + '\n<a id="us-001"></a>\n', 'US-001'],
      ['orphaned anchor', story('US-001') + '\n<a id="us-099"></a>\n', 'US-099'],
    ];

    for (const [name, vision, id] of cases) {
      it(name, () => {
        expectFailureFor(createFixture(vision).check(), 'docs/vision.md', id);
      });
    }
  });

  describe('requires story association for product requirements in every PRD status directory', () => {
    for (const status of ['proposed', 'implemented', 'rejected', 'archived'] as const) {
      it(status, () => {
        const filename = `docs/prd/${status}/2026-11-16-product.md`;
        const repository = createFixture(story('US-001'), { [filename]: product() });
        expectFailureFor(repository.check(), filename);
      });
    }
  });

  describe('validates story links strictly against docs/vision.md', () => {
    const filename = 'docs/prd/proposed/2026-11-16-product.md';
    const cases: readonly [string, string][] = [
      ['unknown story', association('US-099')],
      ['valid and unknown story', association('US-001', 'US-099')],
      ['plain number', '对应用户故事：US-001'],
      ['other document', '对应用户故事：[US-001](../../another.md#us-001)'],
    ];

    for (const [name, mapping] of cases) {
      it(name, () => {
        const repository = createFixture(story('US-001'), {
          [filename]: product(mapping),
          'docs/another.md': '<a id="us-001"></a>\n\n# 其他文档\n',
        });
        expectFailureFor(repository.check(), filename);
      });
    }
  });

  it('requires no story association on technical requirements, but still validates their links', () => {
    const filename = 'docs/prd/implemented/2026-11-16-technical.md';
    const repository = createFixture(story('US-001'), { [filename]: technical() });
    expect(repository.check().errors).toEqual([]);
    repository.write(filename, technical('[诊断记录](missing.md)'));
    expectFailureFor(repository.check(), filename);
    repository.write(filename, technical(association('US-099')));
    expectFailureFor(repository.check(), filename, 'US-099');
  });

  it('ignores stories, anchors, types, and links inside fenced and inline code examples', () => {
    const examples = [
      '```markdown',
      '## US-001：示例故事',
      '<a id="us-001"></a>',
      '[失效示例](missing.md)',
      '```',
      '~~~markdown',
      '## US-002：另一个示例',
      '<a id="us-002"></a>',
      '[失效示例](missing-again.md)',
      '~~~',
      '`[行内示例](missing-inline.md)`',
    ].join('\n');
    const repository = createFixture(story('US-001') + '\n' + examples, {
      'docs/prd/proposed/2026-11-16-technical.md': technical(
        '```markdown\n类型：产品需求\n```\n\n`类型：产品需求`\n\n`[示例](missing.md)`',
      ),
    });
    const result = repository.check();
    expect(result.errors).toEqual([]);
    expect(result.stories).toBe(1);
  });

  describe('rejects story associations appearing only inside code examples', () => {
    const filename = 'docs/prd/proposed/2026-11-16-product.md';
    for (const [label, mapping] of [
      ['fenced example', '```markdown\n' + association('US-001') + '\n```'],
      ['inline example', '`' + association('US-001') + '`'],
    ] as const) {
      it(label, () => {
        const repository = createFixture(story('US-001'), { [filename]: product(mapping) });
        expectFailureFor(repository.check(), filename);
      });
    }
  });

  it('fails with the source filename on broken local links in ordinary docs', () => {
    const repository = createFixture(story('US-001'), {
      'README.md': '# 使用说明\n\n[缺失文档](docs/deleted.md)\n',
    });
    expectFailureFor(repository.check(), 'README.md');
  });

  describe('does not let HTML comment markers in code examples hide broken prose links', () => {
    for (const [name, opening, closing] of [
      ['inline code', '`<!--`', '`-->`'],
      ['fenced code', '```html\n<!--\n```', '~~~html\n-->\n~~~'],
    ] as const) {
      it(name, () => {
        const repository = createFixture(story('US-001'), {
          'README.md': `${opening}\n\n[缺失文档](missing.md)\n\n${closing}\n`,
        });
        expectFailureFor(repository.check(), 'README.md');
      });
    }
  });

  it('supports parentheses in filenames, escaped destinations, and link titles', () => {
    const repository = createFixture(story('US-001'), {
      'docs/a(b).md': '# 说明\n',
      'README.md': [
        '[文档](docs/a(b).md)',
        '[带标题](docs/a(b).md "说明")',
        '[转义](docs/a\\(b\\).md)',
        '[尖括号](<docs/a(b).md>)',
      ].join('\n'),
    });
    expect(repository.check().errors).toEqual([]);
  });
});
