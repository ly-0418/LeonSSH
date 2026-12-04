import { joinPath } from "../../lib/ipc/sftp";

export interface CopySource {
  /** Source path on the remote host. */
  path: string;
  /** Destination path for this entry (already resolved by the caller). */
  to: string;
  /** Folders are walked; symlinked folders are copied as links, never expanded. */
  isDir: boolean;
}

export interface CopyItem {
  from: string;
  to: string;
  /** Directories are created before their children are copied. */
  isDir: boolean;
}

export interface CopyPlan {
  /** Parents first: a folder always precedes the entries it contains. */
  items: CopyItem[];
}

interface ChildEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink?: boolean;
}

/**
 * Expands the selected entries into individual folders and files so copying can
 * report progress per item instead of per top-level selection. The order is
 * parents first, so every folder exists before its contents are copied.
 */
export async function collectCopyPlan(
  sources: CopySource[],
  list: (path: string) => Promise<ChildEntry[]>,
  onCount?: (found: number) => void,
): Promise<CopyPlan> {
  const items: CopyItem[] = [];

  const walk = async (from: string, to: string, isDir: boolean): Promise<void> => {
    items.push({ from, to, isDir });
    onCount?.(items.length);
    if (!isDir) {
      return;
    }
    let children: ChildEntry[];
    try {
      children = await list(from);
    } catch {
      // Unreadable folder: let the copy call surface the real error.
      return;
    }
    for (const child of children) {
      const childTarget = joinPath(to, child.name);
      if (child.isDir && child.isSymlink !== true) {
        await walk(child.path, childTarget, true);
      } else {
        items.push({ from: child.path, to: childTarget, isDir: false });
        onCount?.(items.length);
      }
    }
  };

  for (const source of sources) {
    await walk(source.path, source.to, source.isDir);
  }
  onCount?.(items.length);

  return { items };
}
