import { readFileSync } from 'fs';

const TRAILING_LINE_ENDING = /\r?\n$/;

/**
 * A secret that comes either from NAME or from the file named by NAME_FILE
 * (a mounted Kubernetes or Docker secret), so it need not sit in the process
 * environment. Empty values count as unset. The file loses one trailing line
 * ending, which `echo` and most secret stores add, and nothing else: a value
 * may legitimately end in a space. Setting both forms, or naming a file that
 * cannot be read, throws so startup fails instead of running without it.
 */
export function readEnvOrFile(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const fileName = `${name}_FILE`;
  const value = env[name] || undefined;
  const filePath = env[fileName] || undefined;
  if (value !== undefined && filePath !== undefined) {
    throw new Error(`Set either ${name} or ${fileName}, not both`);
  }
  if (filePath === undefined) {
    return value;
  }
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `${fileName}: cannot read ${filePath}: ${error instanceof Error ? error.message : error}`,
      { cause: error },
    );
  }
  return content.replace(TRAILING_LINE_ENDING, '');
}
