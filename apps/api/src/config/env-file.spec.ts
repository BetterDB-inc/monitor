import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readEnvOrFile } from './env-file';

const dirs: string[] = [];

function secretFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'env-file-'));
  dirs.push(dir);
  const path = join(dir, 'secret');
  writeFileSync(path, content);
  return path;
}

describe('readEnvOrFile', () => {
  afterAll(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns undefined when neither form is set', () => {
    expect(readEnvOrFile({}, 'SECRET')).toBeUndefined();
  });

  it('returns the plain value as-is', () => {
    expect(readEnvOrFile({ SECRET: ' pass word ' }, 'SECRET')).toBe(' pass word ');
  });

  it('reads the value from the _FILE path', () => {
    expect(readEnvOrFile({ SECRET_FILE: secretFile('from-file') }, 'SECRET')).toBe('from-file');
  });

  it('strips one trailing line ending from the file and nothing else', () => {
    expect(readEnvOrFile({ SECRET_FILE: secretFile('ends in space \n') }, 'SECRET')).toBe(
      'ends in space ',
    );
    expect(readEnvOrFile({ SECRET_FILE: secretFile('crlf\r\n') }, 'SECRET')).toBe('crlf');
    expect(readEnvOrFile({ SECRET_FILE: secretFile('two\n\n') }, 'SECRET')).toBe('two\n');
  });

  it('treats empty values as unset', () => {
    expect(readEnvOrFile({ SECRET: '', SECRET_FILE: '' }, 'SECRET')).toBeUndefined();
  });

  it('refuses both forms set at once', () => {
    expect(() =>
      readEnvOrFile({ SECRET: 'plain', SECRET_FILE: secretFile('file') }, 'SECRET'),
    ).toThrow('Set either SECRET or SECRET_FILE, not both');
  });

  it('names the variable but not the path when the file cannot be read', () => {
    // A secret put in the _FILE variable by mistake must not reach the logs.
    let thrown: unknown;
    try {
      readEnvOrFile({ SECRET_FILE: 'hunter2-not-a-path' }, 'SECRET');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('SECRET_FILE: cannot read the file it names (ENOENT)');
    // Node's own error carries the path, so it is not attached as the cause.
    expect((thrown as Error).cause).toBeUndefined();
  });

  it('refuses an empty file, even after stripping the line ending', () => {
    expect(() => readEnvOrFile({ SECRET_FILE: secretFile('') }, 'SECRET')).toThrow(
      'SECRET_FILE: the file it names is empty',
    );
    expect(() => readEnvOrFile({ SECRET_FILE: secretFile('\n') }, 'SECRET')).toThrow(
      'SECRET_FILE: the file it names is empty',
    );
  });
});
