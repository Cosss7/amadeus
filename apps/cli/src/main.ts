import { pathToFileURL } from 'node:url';
import { contractPackage } from '@amadeus/contract';
import { serverPackage } from '@amadeus/server';

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const command = argv[0] ?? 'help';
  console.error(`[amadeus] CLI command "${command}" is not implemented yet (${contractPackage}, ${serverPackage}).`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
