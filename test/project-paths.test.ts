import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalProjectRoots, projectForDirectory } from "../project-paths.js";

const projects = [
  { projectId: "workspace", roots: ["/work"] },
  { projectId: "tools", roots: ["/work/tools"] },
  { projectId: "app", roots: ["/work/app"] },
];

test("a recent session opens in the most specific project for its folder", () => {
  assert.equal(projectForDirectory(projects, "/work/app/src"), "app");
  assert.equal(projectForDirectory(projects, "/work/tools"), "tools");
  assert.equal(projectForDirectory(projects, "/work/application"), "workspace");
  assert.equal(projectForDirectory(projects, "/workshop/app"), undefined);
});

test("a Git worktree outside the project maps to its registered repository", () => {
  assert.equal(projectForDirectory(projects, "/tmp/checkouts/app/src", ["/work/app", "/tmp/checkouts/app"]), "app");
  assert.equal(projectForDirectory(projects, "/tmp/unlinked", ["/other/repo"]), undefined);
});


test("a registered project symlink matches the session’s real working folder", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "bb-codex-project-roots-"));
  try {
    const actual = join(temporary, "actual");
    const linked = join(temporary, "linked");
    await mkdir(actual);
    await symlink(actual, linked);
    const roots = await canonicalProjectRoots([{ projectId: "linked-project", roots: [linked] }]);
    assert.equal(projectForDirectory(roots, await realpath(actual)), "linked-project");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
