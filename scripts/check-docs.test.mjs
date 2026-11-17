import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { checkDocs } from './check-docs.mjs';

const story = (id) => `<a id="${id.toLowerCase()}"></a>\n\n## ${id}：用户协作\n\n用户推进工作。\n`;
const product = (mapping = '') => `# 产品需求\n\n类型：产品需求\n\n${mapping}\n\n## 解决的问题\n\n继续协作。\n`;
const technical = (extra = '') => `# 技术需求\n\n类型：技术需求\n\n${extra}\n`;
const association = (...ids) =>
  `对应用户故事：${ids.map((id) => `[${id}](../../vision.md#${id.toLowerCase()})`).join('、')}`;

function fixture(t, vision = story('US-001'), files = {}) {
  const temporaryRoot = resolve(tmpdir());
  const root = mkdtempSync(join(temporaryRoot, 'amadeus-doc-check-'));
  t.after(() => {
    assert.equal(dirname(root), temporaryRoot);
    assert.ok(basename(root).startsWith('amadeus-doc-check-'));
    rmSync(root, { recursive: true, force: true });
  });
  const initialization = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
  if (initialization.error) throw initialization.error;
  assert.equal(initialization.status, 0, initialization.stderr);
  const write = (name, content) => {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write('docs/vision.md', `# 产品愿景\n\n${vision}`);
  for (const [name, content] of Object.entries(files)) write(name, content);
  return { root, write, check: () => checkDocs(root) };
}

function failsFor(result, name, id) {
  assert.ok(result.errors.length > 0, 'The invalid documentation must fail validation.');
  assert.ok(
    result.errors.some((error) => error.replaceAll('\\', '/').includes(name)),
    result.errors.join('\n'),
  );
  if (id)
    assert.ok(
      result.errors.some((error) => error.toLowerCase().includes(id.toLowerCase())),
      result.errors.join('\n'),
    );
}

test('story numbers may have gaps and appear in a different order; product requirements may link multiple stories', (t) => {
  const repository = fixture(t, story('US-009') + story('US-002'), {
    'docs/prd/proposed/2026-11-16-product.md': product(association('US-002', 'US-009')),
    'docs/prd/implemented/2026-11-16-technical.md': technical(),
  });
  const result = repository.check();
  assert.deepEqual(result.errors, []);
  assert.equal(result.stories, 2);
});

test('duplicate stories and missing, duplicate, or orphaned anchors fail validation', async (t) => {
  const cases = [
    ['duplicate story', story('US-001') + '\n## US-001：重复故事\n', 'US-001'],
    ['missing anchor', '## US-001：没有锚点\n', 'US-001'],
    ['duplicate anchor', story('US-001') + '\n<a id="us-001"></a>\n', 'US-001'],
    ['orphaned anchor', story('US-001') + '\n<a id="us-099"></a>\n', 'US-099'],
  ];
  for (const [name, vision, id] of cases) {
    await t.test(name, (context) => failsFor(fixture(context, vision).check(), 'docs/vision.md', id));
  }
});

test('product requirements need a story association in every PRD status directory', async (t) => {
  for (const status of ['proposed', 'implemented', 'rejected', 'archived']) {
    await t.test(status, (context) => {
      const filename = `docs/prd/${status}/2026-11-16-product.md`;
      const repository = fixture(context, story('US-001'), { [filename]: product() });
      failsFor(repository.check(), filename);
    });
  }
});

test('every linked story must exist, and only a link to vision satisfies a product association', async (t) => {
  const filename = 'docs/prd/proposed/2026-11-16-product.md';
  const cases = [
    ['unknown story', association('US-099')],
    ['valid and unknown story', association('US-001', 'US-099')],
    ['plain number', '对应用户故事：US-001'],
    ['other document', '对应用户故事：[US-001](../../another.md#us-001)'],
  ];
  for (const [name, mapping] of cases) {
    await t.test(name, (context) => {
      const repository = fixture(context, story('US-001'), {
        [filename]: product(mapping),
        'docs/another.md': '<a id="us-001"></a>\n\n# 其他文档\n',
      });
      failsFor(repository.check(), filename);
    });
  }
});

test('a technical requirement needs no association, but its broken links still fail', (t) => {
  const filename = 'docs/prd/implemented/2026-11-16-technical.md';
  const repository = fixture(t, story('US-001'), { [filename]: technical() });
  assert.deepEqual(repository.check().errors, []);
  repository.write(filename, technical('[诊断记录](missing.md)'));
  failsFor(repository.check(), filename);
  repository.write(filename, technical(association('US-099')));
  failsFor(repository.check(), filename, 'US-099');
});

test('fenced and inline examples do not become stories, anchors, types, or links', (t) => {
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
  const repository = fixture(t, story('US-001') + '\n' + examples, {
    'docs/prd/proposed/2026-11-16-technical.md': technical(
      '```markdown\n类型：产品需求\n```\n\n`类型：产品需求`\n\n`[示例](missing.md)`',
    ),
  });
  const result = repository.check();
  assert.deepEqual(result.errors, []);
  assert.equal(result.stories, 1);
});

test('associations shown only in examples do not satisfy product requirements', async (t) => {
  const filename = 'docs/prd/proposed/2026-11-16-product.md';
  for (const mapping of ['```markdown\n' + association('US-001') + '\n```', '`' + association('US-001') + '`']) {
    await t.test(mapping.startsWith('```') ? 'fenced example' : 'inline example', (context) => {
      const repository = fixture(context, story('US-001'), { [filename]: product(mapping) });
      failsFor(repository.check(), filename);
    });
  }
});

test('broken local links in ordinary documentation fail with the source filename', (t) => {
  const repository = fixture(t, story('US-001'), {
    'README.md': '# 使用说明\n\n[缺失文档](docs/deleted.md)\n',
  });
  failsFor(repository.check(), 'README.md');
});

test('HTML comment markers in code examples cannot hide broken prose links', async (t) => {
  for (const [name, opening, closing] of [
    ['inline code', '`<!--`', '`-->`'],
    ['fenced code', '```html\n<!--\n```', '~~~html\n-->\n~~~'],
  ]) {
    await t.test(name, (context) => {
      const repository = fixture(context, story('US-001'), {
        'README.md': `${opening}\n\n[缺失文档](missing.md)\n\n${closing}\n`,
      });
      failsFor(repository.check(), 'README.md');
    });
  }
});

test('local links support parentheses in filenames, escaped destinations, and link titles', (t) => {
  const repository = fixture(t, story('US-001'), {
    'docs/a(b).md': '# 说明\n',
    'README.md': [
      '[文档](docs/a(b).md)',
      '[带标题](docs/a(b).md "说明")',
      '[转义](docs/a\\(b\\).md)',
      '[尖括号](<docs/a(b).md>)',
    ].join('\n'),
  });
  assert.deepEqual(repository.check().errors, []);
});
