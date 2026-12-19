import { readFileSync } from 'fs';

const TRAILING_LINE_ENDING = /\r?\n$/;

/**
 * A secret that comes either from NAME or from the file named by NAME_FILE
 * (a mounted Kubernetes or Docker secret), so it need not sit in the process
 * environment. Empty values count as unset. The file loses one trailing line
 * ending, which `echo` and most secret stores add, and nothing else: a value
 * may legitimately end in a space. Setting both forms, naming a file that
 * cannot be read, or an empty file throws so startup fails instead of running
 * without it. Errors name the variable, never the path: a secret put in the
 * _FILE variable by mistake would otherwise be printed.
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
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    // No cause: Node's error message carries the path.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`${fileName}: cannot read the file it names (${code})`);
  }
  const trimmed = content.replace(TRAILING_LINE_ENDING, '');
  if (trimmed === '') {
    throw new Error(`${fileName}: the file it names is empty`);
  }
  return trimmed;
}
