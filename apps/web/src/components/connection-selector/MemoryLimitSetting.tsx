import { useState } from 'react';
import type { Connection } from '../../hooks/useConnection';
import {
  inheritedLimitText,
  memoryLimitBytesOf,
  memoryLimitInput,
  memoryLimitText,
} from './memoryLimitCopy';

/**
 * The connection's memory limit: what its node may use before it is killed, which a server in
 * a container does not report. The fork memory check is judged against it. Without one of its
 * own the connection shows the limit that applies from elsewhere, which setting one overrides.
 * Without onSave it is only shown: an agent connection takes none.
 */
export function MemoryLimitSetting({
  connection,
  onSave,
}: {
  connection: Connection;
  onSave?: (connection: Connection, memoryLimitBytes: number | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState('');
  const [opened, setOpened] = useState('');
  const [saving, setSaving] = useState(false);
  const own = connection.memoryLimitBytes;
  const inherited = own === undefined ? connection.inheritedMemoryLimit : undefined;
  const bytes = memoryLimitBytesOf(input);

  const save = async (value: number | null) => {
    if (!onSave) return;
    setSaving(true);
    try {
      await onSave(connection, value);
      setEditing(false);
    } catch {
      // onSave reports the failure; the field stays open with what was typed.
    } finally {
      setSaving(false);
    }
  };

  // The field shows the stored bytes to one decimal, so sending it unedited would change them,
  // or undo a change made elsewhere since it was opened.
  const saveInput = () => {
    if (input === opened) setEditing(false);
    else if (bytes !== null) void save(bytes);
  };

  if (!editing) {
    return (
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span data-testid={`memory-limit-${connection.id}`}>
          Memory limit:{' '}
          {own !== undefined
            ? memoryLimitText(own)
            : inherited !== undefined
              ? inheritedLimitText(inherited)
              : 'not set'}
        </span>
        {onSave && (
          <button
            type="button"
            className="underline hover:text-foreground"
            title="The memory this node may use before it is killed, such as its container limit. The fork memory check is judged against it; without one it is judged against the host's memory."
            onClick={() => {
              const shown = own !== undefined ? memoryLimitInput(own) : '';
            setInput(shown);
            setOpened(shown);
              setEditing(true);
            }}
          >
            {own !== undefined ? 'Change' : inherited !== undefined ? 'Override' : 'Set'}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
      <label className="flex items-center gap-1">
        Memory limit
        <input
          type="number"
          min="1"
          step="any"
          aria-label="Memory limit in MiB"
          className="w-24 px-1 py-0.5 border rounded bg-background text-foreground"
          value={input}
          disabled={saving}
          onChange={(e) => setInput(e.target.value)}
        />
        MiB
      </label>
      <button
        type="button"
        className="px-2 py-0.5 border rounded hover:bg-muted disabled:opacity-50"
        disabled={saving || bytes === null}
        onClick={saveInput}
      >
        Save
      </button>
      {own !== undefined && (
        <button
          type="button"
          className="px-2 py-0.5 border rounded hover:bg-muted disabled:opacity-50"
          disabled={saving}
          onClick={() => save(null)}
        >
          Clear
        </button>
      )}
      <button
        type="button"
        className="underline hover:text-foreground"
        disabled={saving}
        onClick={() => setEditing(false)}
      >
        Cancel
      </button>
    </div>
  );
}
