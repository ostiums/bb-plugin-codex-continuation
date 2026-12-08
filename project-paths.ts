import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export function isUnder(root: string, cwd: string) {
  const path = relative(root, cwd);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

type ProjectRoots = { projectId: string; roots: readonly string[] };

export async function canonicalProjectRoots(projects: readonly ProjectRoots[]) {
  return Promise.all(projects.map(async ({ projectId, roots }) => ({
    projectId,
    roots: (await Promise.all(roots.map((root) => realpath(root).catch(() => null))))
      .filter((root) => root !== null),
  })));
}

export function projectForDirectory(
  projects: readonly ProjectRoots[],
  cwd: string,
  worktrees: readonly string[] = [],
): string | undefined {
  let best: { projectId: string; length: number } | undefined;
  for (const { projectId, roots } of projects) {
    for (const root of roots) {
      if ((isUnder(root, cwd) || worktrees.includes(root)) && root.length > (best?.length ?? 0)) {
        best = { projectId, length: root.length };
      }
    }
  }
  return best?.projectId;
}
