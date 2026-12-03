import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

interface ParsedMarkdown {
  readonly visible: string;
  readonly prose: string;
}

interface MarkdownLink {
  readonly label: string;
  readonly target: string;
  readonly index: number;
}

interface LocalTarget {
  readonly path: string;
  readonly fragment: string | null;
}

export interface CheckDocsResult {
  errors: string[];
  stories: number;
  requirements: number;
  links: number;
}

function markdown(source: string): ParsedMarkdown {
  let fence: string | null = null;
  let visible = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker?.[1] && marker[1][0] === fence[0] && marker[1].length >= fence.length && !(marker[2] ?? '').trim()) {
          fence = null;
        }
        return blank(line);
      }
      if (marker?.[1]) {
        fence = marker[1];
        return blank(line);
      }
      return line;
    })
    .join('\n');
  let prose = visible.replace(/(`+)([^`]|(?!\1)`)*?\1(?!`)/g, blank);
  for (const comment of [...prose.matchAll(/<!--[\s\S]*?-->/g)]) {
    const start = comment.index;
    const end = start + comment[0].length;
    visible = visible.slice(0, start) + blank(comment[0]) + visible.slice(end);
    prose = prose.slice(0, start) + blank(comment[0]) + prose.slice(end);
  }
  return { visible, prose };
}

const referenceKey = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

function references(text: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of text.matchAll(/^ {0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]+)>|(\S+))/gm)) {
    const key = match[1];
    const target = match[2] ?? match[3];
    if (key && target) result.set(referenceKey(key), target);
  }
  return result;
}

function destination(text: string, start: number): string | null {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor] ?? '')) cursor++;
  let target: string;
  if (text[cursor] === '<') {
    const end = text.indexOf('>', cursor + 1);
    if (end < 0) return null;
    target = text.slice(cursor + 1, end);
    cursor = end + 1;
  } else {
    const beginning = cursor;
    let depth = 0;
    while (cursor < text.length) {
      const character = text[cursor] ?? '';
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
  while (cursor < text.length && /\s/.test(text[cursor] ?? '')) cursor++;
  const opener = text[cursor];
  if (opener === '"' || opener === "'" || opener === '(') {
    const closing = opener === '(' ? ')' : opener;
    cursor++;
    while (cursor < text.length && text[cursor] !== closing) {
      if (text[cursor] === '\\') cursor++;
      cursor++;
    }
    if (cursor === text.length) return null;
    cursor++;
    while (cursor < text.length && /\s/.test(text[cursor] ?? '')) cursor++;
  }
  return target && text[cursor] === ')' ? target.replace(/\\([()\\])/g, '$1') : null;
}

function links(text: string, definitions = references(text)): MarkdownLink[] {
  const result: MarkdownLink[] = [];
  for (const match of text.matchAll(/\[([^\]\n]*)\]\(/g)) {
    const target = destination(text, match.index + match[0].length);
    if (target) result.push({ label: match[1] ?? '', target, index: match.index });
  }
  for (const match of text.matchAll(/\[([^\]\n]+)\](?:\[([^\]\n]*)\])?(?![(:])/g)) {
    const label = match[1] ?? '';
    const ref = match[2] || label;
    const target = definitions.get(referenceKey(ref));
    if (target) result.push({ label, target, index: match.index });
  }
  return result;
}

function anchors(document: ParsedMarkdown): Set<string> {
  const result = new Set<string>();
  for (const match of document.prose.matchAll(/<[a-z][^>]*\b(?:id|name)\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    if (match[1]) result.add(match[1]);
  }
  const occurrences = new Map<string, number>();
  for (const match of document.visible.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const heading = match[1] ?? '';
    const slug = heading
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

export function checkDocs(directory: string = ROOT): CheckDocsResult {
  const root = resolve(directory);
  const result: CheckDocsResult = { errors: [], stories: 0, requirements: 0, links: 0 };
  const fail = (file: string, message: string, text = '', index = 0): void => {
    result.errors.push(`${file}:${text.slice(0, index).split('\n').length}: ${message}`);
  };
  const listing = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (listing.error || listing.status !== 0) {
    fail('.', `Cannot enumerate documentation: ${listing.error?.message ?? listing.stderr.trim()}`);
    return result;
  }
  const listedPaths = new Set(listing.stdout.split('\0').filter(Boolean));
  const knownFiles = new Set<string>();
  const knownDirs = new Set<string>(['']);
  for (const listed of listedPaths) {
    const normalized = listed.replaceAll('\\', '/');
    knownFiles.add(normalized);
    let cursor = normalized;
    while (true) {
      const slash = cursor.lastIndexOf('/');
      if (slash === -1) break;
      cursor = cursor.slice(0, slash);
      knownDirs.add(cursor);
    }
  }

  const documents = new Map<string, ParsedMarkdown>();
  for (const file of [...knownFiles].filter((name) => /\.md$/i.test(name))) {
    if (!existsSync(resolve(root, file))) continue;
    try {
      documents.set(file, markdown(readFileSync(resolve(root, file), 'utf8')));
    } catch (error) {
      fail(file, error instanceof Error ? error.message : String(error));
    }
  }

  const vision = documents.get('docs/vision.md');
  const stories = new Set<string>();
  if (!vision) {
    fail('docs/vision.md', 'Product vision is missing.');
  } else {
    const storyAnchors = [...vision.prose.matchAll(/<a\b[^>]*\b(?:id|name)\s*=\s*["'](us-[^"']+)["'][^>]*>/gi)];
    for (const match of vision.prose.matchAll(/^##[ \t]+(US-[^\s:：]+)(?:[ \t:：]|$)/gm)) {
      const id = match[1] ?? '';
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
      ) {
        fail('docs/vision.md', `${id} must be preceded by its ${id.toLowerCase()} anchor.`, vision.prose, match.index);
      }
    }
    result.stories = stories.size;
    if (!stories.size) fail('docs/vision.md', 'No numbered user stories found.');
    const seen = new Set<string>();
    for (const match of storyAnchors) {
      const id = match[1] ?? '';
      if (seen.has(id)) fail('docs/vision.md', `Duplicate story anchor ${id}.`, vision.prose, match.index);
      seen.add(id);
      if (!/^us-\d{3}$/.test(id) || !stories.has(id.toUpperCase())) {
        fail('docs/vision.md', `Story anchor ${id} has no matching story.`, vision.prose, match.index);
      }
    }
  }

  function localTarget(file: string, target: string): LocalTarget | null {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return null;
    const [pathname = '', fragment] = target.split('#');
    const cleanPath = decodeURIComponent(pathname.split('?')[0] ?? '').replace(/^\//, '');
    return {
      path: pathname
        ? resolve(pathname.startsWith('/') ? root : dirname(resolve(root, file)), cleanPath)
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
        const relTarget = relative(root, target.path).replaceAll('\\', '/').replace(/\/+$/, '');
        const isInsideRoot = relTarget === '' || (!relTarget.startsWith('../') && relTarget !== '..');
        const caseMismatch =
          isInsideRoot && existsSync(target.path) && !knownFiles.has(relTarget) && !knownDirs.has(relTarget);
        if (!existsSync(target.path)) {
          fail(file, `Missing local link target ${link.target}.`, document.prose, link.index);
        } else if (caseMismatch) {
          fail(
            file,
            `Case-mismatched or untracked local link target ${link.target} (resolved "${relTarget}").`,
            document.prose,
            link.index,
          );
        } else if (target.fragment && extname(target.path).toLowerCase() === '.md') {
          const name = relative(root, target.path).replaceAll('\\', '/');
          const destinationDoc = documents.get(name) ?? markdown(readFileSync(target.path, 'utf8'));
          if (!anchors(destinationDoc).has(target.fragment)) {
            fail(file, `Missing anchor in ${link.target}.`, document.prose, link.index);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(file, `Invalid link ${link.target}: ${message}`, document.prose, link.index);
      }
    }

    if (!file.startsWith('docs/prd/')) continue;
    result.requirements++;
    const header = document.prose.split(/^##[ \t]/m)[0] ?? '';
    const types = [...header.matchAll(/^类型[：:][ \t]*(.*?)\s*$/gm)];
    const declaredType = types[0]?.[1];
    if (types.length !== 1 || (declaredType !== '产品需求' && declaredType !== '技术需求')) {
      fail(file, 'Declare exactly one type: 类型：产品需求 or 类型：技术需求.');
      continue;
    }
    if (declaredType === '技术需求') continue;
    const mappings = [...header.matchAll(/^对应用户故事[：:][ \t]*([^\n]*(?:\n(?!\s*$)[ \t]+[^\n]*)*)/gm)];
    let associated = 0;
    for (const mapping of mappings) {
      const mappingBody = mapping[1] ?? '';
      const storyLinks = links(mappingBody, definitions);
      for (const link of storyLinks) {
        try {
          const target = localTarget(file, link.target);
          const id = target?.fragment?.toUpperCase();
          if (!target || target.path !== resolve(root, 'docs/vision.md') || !id || !stories.has(id)) {
            fail(file, `Invalid story association ${link.target}.`, header, mapping.index);
            continue;
          }
          const labels = link.label.match(/US-\d{3}/g) ?? [];
          if (labels.some((label) => label !== id)) {
            fail(file, `Story label does not match ${link.target}.`, header, mapping.index);
          }
          associated++;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          fail(file, `Invalid story association: ${message}`, header, mapping.index);
        }
      }
      for (const id of mappingBody.match(/US-\d{3}/g) ?? []) {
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
