import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readEnvOrFile } from './env-file';

function secretFile(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'env-file-')), 'secret');
  writeFileSync(path, content);
  return path;
}

describe('readEnvOrFile', () => {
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

  it('names the variable and the path when the file cannot be read', () => {
    expect(() => readEnvOrFile({ SECRET_FILE: '/nonexistent/secret' }, 'SECRET')).toThrow(
      /^SECRET_FILE: cannot read \/nonexistent\/secret: /,
    );
  });
});
