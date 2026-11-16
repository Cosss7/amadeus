function diagnostics(output) {
  return output
    .join('')
    .split('\n')
    .filter(
      (line) =>
        !/^\s*(?:=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:PASS|FAIL|SKIP):)/.test(line) &&
        !/^(?:PASS|FAIL)\r?$/.test(line) &&
        !/^(?:ok|FAIL|\?)\t/.test(line),
    )
    .join('\n')
    .trimEnd();
}

export function formatGoFailures(stdout) {
  const packages = new Map();
  const builds = new Map();
  const fallback = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      fallback.push(line + '\n');
      continue;
    }
    if (!event || typeof event.Action !== 'string') {
      fallback.push(line + '\n');
      continue;
    }
    if (event.Action.startsWith('build-')) {
      const name = event.ImportPath || '(build)';
      if (!builds.has(name)) builds.set(name, { output: [], failed: false });
      const build = builds.get(name);
      if (event.Action === 'build-output' && typeof event.Output === 'string') build.output.push(event.Output);
      if (event.Action === 'build-fail') build.failed = true;
      continue;
    }
    const name = event.Package || '(package)';
    if (!packages.has(name)) packages.set(name, { output: [], tests: new Map(), failed: false });
    const pkg = packages.get(name);
    let target = pkg;
    if (event.Test) {
      if (!pkg.tests.has(event.Test)) pkg.tests.set(event.Test, { output: [], status: undefined });
      target = pkg.tests.get(event.Test);
      if (['pass', 'skip', 'fail'].includes(event.Action)) target.status = event.Action;
    } else if (event.Action === 'fail') {
      pkg.failed = true;
      if (event.FailedBuild) {
        if (!builds.has(event.FailedBuild)) builds.set(event.FailedBuild, { output: [], failed: false });
        builds.get(event.FailedBuild).failed = true;
      }
    }
    if (event.Action === 'output' && event.OutputType !== 'frame' && typeof event.Output === 'string') {
      target.output.push(event.Output);
    }
  }

  const blocks = [];
  const report = (name, output) => blocks.push(`FAIL ${name}${output ? '\n' + output : ''}`);
  for (const [name, build] of builds) {
    if (build.failed) report(name, diagnostics(build.output));
  }
  for (const [name, pkg] of packages) {
    const failed = [...pkg.tests].filter(
      ([, item]) => item.status === 'fail' || (pkg.failed && !item.status && diagnostics(item.output)),
    );
    let reported = false;
    for (const [test, item] of failed) {
      const output = diagnostics(item.output);
      if (!output && failed.some(([child]) => child.startsWith(test + '/'))) continue;
      report(`${name} ${test}`, output);
      reported = true;
    }
    const output = diagnostics(pkg.output);
    if (pkg.failed && (output || !reported)) report(name, output);
  }
  const other = diagnostics(fallback);
  if (other) blocks.push(other);
  return blocks.length ? blocks.join('\n\n') + '\n' : '';
}
