import { inspect } from 'node:util';

const fileOf = (data) => data.entryFile ?? data.file;
const locationOf = (data) => [data.file, data.line, data.column].filter((value) => value !== undefined).join(':');

export default async function* failuresOnly(source) {
  const failures = [];
  const output = new Map();
  const diagnostics = [];
  const lastResults = new Map();

  for await (const { type, data } of source) {
    if (type === 'test:fail' || type === 'test:pass') {
      const failed =
        type === 'test:fail' && !data.todo && !data.skip && data.details?.error?.failureType !== 'subtestsFailed';
      lastResults.set(fileOf(data), failed);
      if (failed) failures.push(data);
    } else if (type === 'test:stdout' || type === 'test:stderr') {
      const file = fileOf(data);
      output.set(file, (output.get(file) ?? '') + data.message);
    } else if (type === 'test:diagnostic') {
      // Diagnostics follow their declaration-ordered pass/fail event.
      diagnostics.push({ data, failed: lastResults.get(fileOf(data)) === true });
    }
  }

  const crashedFiles = new Set(
    failures.filter((failure) => Object.hasOwn(failure.details?.error ?? {}, 'exitCode')).map(fileOf),
  );
  const crashedLocations = new Set(failures.filter((failure) => crashedFiles.has(fileOf(failure))).map(locationOf));
  for (const failure of failures) {
    const error = failure.details?.error;
    yield `FAIL ${failure.name}\n${locationOf(failure)}\n`;
    yield inspect(error ?? failure.details, {
      depth: null,
      colors: false,
      maxArrayLength: null,
      maxStringLength: null,
    }) + '\n';
  }
  for (const { data: diagnostic, failed } of diagnostics) {
    if (
      failed ||
      crashedLocations.has(locationOf(diagnostic)) ||
      ((diagnostic.level === 'error' || diagnostic.level === 'warn') &&
        (fileOf(diagnostic) ? crashedFiles.has(fileOf(diagnostic)) : crashedFiles.size > 0))
    ) {
      if (failures.length) yield `${diagnostic.message}\n`;
    }
  }
  for (const file of crashedFiles) {
    const log = output.get(file);
    if (log) yield `\nOutput from ${file}:\n${log}${log.endsWith('\n') ? '' : '\n'}`;
  }
}
