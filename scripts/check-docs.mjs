import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const blank = (text) => text.replace(/[^\n]/g, ' ');

function markdown(source) {
  let fence = null;
  let visible = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
        return blank(line);
      }
      if (marker) {
        fence = marker[1];
        return blank(line);
      }
      return line;
    })
    .join('\n');
  let prose = visible.replace(/(`+)([^`]|(?!\1)`)*?\1(?!`)/g, blank);
  for (const comment of [...prose.matchAll(/<!--[\s\S]*?-->/g)]) {
    const end = comment.index + comment[0].length;
    visible = visible.slice(0, comment.index) + blank(comment[0]) + visible.slice(end);
    prose = prose.slice(0, comment.index) + blank(comment[0]) + prose.slice(end);
  }
  return { visible, prose };
}

const referenceKey = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase();

function references(text) {
  return new Map(
    [...text.matchAll(/^ {0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]+)>|(\S+))/gm)].map((match) => [
      referenceKey(match[1]),
      match[2] ?? match[3],
    ]),
  );
}

function destination(text, start) {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  let target;
  if (text[cursor] === '<') {
    const end = text.indexOf('>', cursor + 1);
    if (end < 0) return null;
    target = text.slice(cursor + 1, end);
    cursor = end + 1;
  } else {
    const beginning = cursor;
    let depth = 0;
    while (cursor < text.length) {
      const character = text[cursor];
      if (character === '\\') {
        cursor += 2;
        continue;
      }
      if (/\s/.test(character) || (character === ')' && depth === 0)) break;
      if (character === '(') depth++;
      if (character === ')') depth--;
      cursor++;
    }
    if (depth !== 0) return null;
    target = text.slice(beginning, cursor);
  }
  while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  if (['"', "'", '('].includes(text[cursor])) {
    const closing = text[cursor] === '(' ? ')' : text[cursor];
    cursor++;
    while (cursor < text.length && text[cursor] !== closing) {
      if (text[cursor] === '\\') cursor++;
      cursor++;
    }
    if (cursor === text.length) return null;
    cursor++;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  }
  return target && text[cursor] === ')' ? target.replace(/\\([()\\])/g, '$1') : null;
}

function links(text, definitions = references(text)) {
  const result = [];
  for (const match of text.matchAll(/\[([^\]\n]*)\]\(/g)) {
    const target = destination(text, match.index + match[0].length);
    if (target) result.push({ label: match[1], target, index: match.index });
  }
  for (const match of text.matchAll(/\[([^\]\n]+)\](?:\[([^\]\n]*)\])?(?![(:])/g)) {
    const target = definitions.get(referenceKey(match[2] || match[1]));
    if (target) result.push({ label: match[1], target, index: match.index });
  }
  return result;
}

function anchors(document) {
  const result = new Set(
    [...document.prose.matchAll(/<[a-z][^>]*\b(?:id|name)\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((match) => match[1]),
  );
  const occurrences = new Map();
  for (const match of document.visible.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = match[1]
      .toLowerCase()
      .replace(/<[^>]*>/g, '')
      .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '')
      .replace(/\s/g, '-');
    const count = occurrences.get(slug) ?? 0;
    result.add(count ? `${slug}-${count}` : slug);
    occurrences.set(slug, count + 1);
  }
  return result;
}

export function checkDocs(directory = ROOT) {
  const root = resolve(directory);
  const result = { errors: [], stories: 0, requirements: 0, links: 0 };
  const fail = (file, message, text = '', index = 0) =>
    result.errors.push(`${file}:${text.slice(0, index).split('\n').length}: ${message}`);
  const listing = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (listing.error || listing.status !== 0) {
    fail('.', `Cannot enumerate documentation: ${listing.error?.message ?? listing.stderr.trim()}`);
    return result;
  }
  const documents = new Map();
  for (const file of new Set(listing.stdout.split('\0').filter((name) => /\.md$/i.test(name)))) {
    if (!existsSync(resolve(root, file))) continue;
    try {
      documents.set(file, markdown(readFileSync(resolve(root, file), 'utf8')));
    } catch (error) {
      fail(file, error.message);
    }
  }

  const vision = documents.get('docs/vision.md');
  const stories = new Set();
  if (!vision) fail('docs/vision.md', 'Product vision is missing.');
  else {
    const storyAnchors = [...vision.prose.matchAll(/<a\b[^>]*\b(?:id|name)\s*=\s*["'](us-[^"']+)["'][^>]*>/gi)];
    for (const match of vision.prose.matchAll(/^##[ \t]+(US-[^\s:：]+)(?:[ \t:：]|$)/gm)) {
      const id = match[1];
      if (!/^US-\d{3}$/.test(id)) {
        fail('docs/vision.md', `Invalid story number ${id}; expected US-NNN.`, vision.prose, match.index);
        continue;
      }
      if (stories.has(id)) fail('docs/vision.md', `Duplicate story ${id}.`, vision.prose, match.index);
      stories.add(id);
      const previous = vision.prose.slice(0, match.index).trimEnd().split('\n').at(-1) ?? '';
      if (
        !new RegExp(`^<a\\b[^>]*\\b(?:id|name)\\s*=\\s*["']${id.toLowerCase()}["'][^>]*>\\s*</a>$`).test(
          previous.trim(),
        )
      )
        fail('docs/vision.md', `${id} must be preceded by its ${id.toLowerCase()} anchor.`, vision.prose, match.index);
    }
    result.stories = stories.size;
    if (!stories.size) fail('docs/vision.md', 'No numbered user stories found.');
    const seen = new Set();
    for (const match of storyAnchors) {
      const id = match[1];
      if (seen.has(id)) fail('docs/vision.md', `Duplicate story anchor ${id}.`, vision.prose, match.index);
      seen.add(id);
      if (!/^us-\d{3}$/.test(id) || !stories.has(id.toUpperCase()))
        fail('docs/vision.md', `Story anchor ${id} has no matching story.`, vision.prose, match.index);
    }
  }

  function localTarget(file, target) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return null;
    const [pathname, fragment] = target.split('#');
    return {
      path: pathname
        ? resolve(
            pathname.startsWith('/') ? root : dirname(resolve(root, file)),
            decodeURIComponent(pathname.split('?')[0]).replace(/^\//, ''),
          )
        : resolve(root, file),
      fragment: fragment === undefined ? null : decodeURIComponent(fragment),
    };
  }

  for (const [file, document] of documents) {
    const definitions = references(document.prose);
    const allLinks = links(document.prose, definitions);
    for (const target of definitions.values()) allLinks.push({ label: '', target, index: 0 });
    for (const link of allLinks) {
      try {
        const target = localTarget(file, link.target);
        if (!target) continue;
        result.links++;
        if (!existsSync(target.path))
          fail(file, `Missing local link target ${link.target}.`, document.prose, link.index);
        else if (target.fragment && extname(target.path).toLowerCase() === '.md') {
          const name = relative(root, target.path).replaceAll('\\', '/');
          const destination = documents.get(name) ?? markdown(readFileSync(target.path, 'utf8'));
          if (!anchors(destination).has(target.fragment))
            fail(file, `Missing anchor in ${link.target}.`, document.prose, link.index);
        }
      } catch (error) {
        fail(file, `Invalid link ${link.target}: ${error.message}`, document.prose, link.index);
      }
    }

    if (!file.startsWith('docs/prd/')) continue;
    result.requirements++;
    const header = document.prose.split(/^##[ \t]/m)[0];
    const types = [...header.matchAll(/^类型[：:][ \t]*(.*?)\s*$/gm)];
    if (types.length !== 1 || !['产品需求', '技术需求'].includes(types[0][1])) {
      fail(file, 'Declare exactly one type: 类型：产品需求 or 类型：技术需求.');
      continue;
    }
    if (types[0][1] === '技术需求') continue;
    const mappings = [...header.matchAll(/^对应用户故事[：:][ \t]*([^\n]*(?:\n(?!\s*$)[ \t]+[^\n]*)*)/gm)];
    let associated = 0;
    for (const mapping of mappings) {
      const storyLinks = links(mapping[1], definitions);
      for (const link of storyLinks) {
        try {
          const target = localTarget(file, link.target);
          const id = target?.fragment?.toUpperCase();
          if (!target || target.path !== resolve(root, 'docs/vision.md') || !id || !stories.has(id)) {
            fail(file, `Invalid story association ${link.target}.`, header, mapping.index);
            continue;
          }
          const labels = link.label.match(/US-\d{3}/g) ?? [];
          if (labels.some((label) => label !== id))
            fail(file, `Story label does not match ${link.target}.`, header, mapping.index);
          associated++;
        } catch (error) {
          fail(file, `Invalid story association: ${error.message}`, header, mapping.index);
        }
      }
      for (const id of mapping[1].match(/US-\d{3}/g) ?? []) {
        if (!stories.has(id)) fail(file, `Unknown story ${id}.`, header, mapping.index);
      }
    }
    if (!associated) fail(file, 'Product requirements must link at least one user story in 对应用户故事.');
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkDocs();
  if (result.errors.length) {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `Documentation passed (${result.stories} stories, ${result.requirements} requirements, ${result.links} local links).`,
    );
  }
}
