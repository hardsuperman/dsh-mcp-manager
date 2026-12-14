# Releasing

This repository is laid out the way a GitHub-hosted DSH plugin is usually
published. Fill in the repository URL once the GitHub project exists, then cut
a release with the steps below.

## One-time repository setup

`package.json` already points at `hardsuperman/dsh-mcp-manager`. If you publish
under a different account or repository name, update `repository`, `homepage`
and `bugs` first:

```bash
npm pkg set repository.url=git+https://github.com/<owner>/dsh-mcp-manager.git
npm pkg set homepage=https://github.com/<owner>/dsh-mcp-manager#readme
npm pkg set bugs.url=https://github.com/<owner>/dsh-mcp-manager/issues
```

Then create the repository and push:

```bash
git init
git add .
git commit -m "feat: dsh-mcp-manager 0.1.0"
git branch -M main
git remote add origin git@github.com:<owner>/dsh-mcp-manager.git
git push -u origin main
```

The READMEs only link the upstream prototype, so no badge URLs need editing.

## Cutting a release

1. Decide the new version (SemVer) and bump it once:

   ```bash
   npm version patch --no-git-tag-version   # or minor / major
   ```

2. Move the `Unreleased` section of `CHANGELOG.md` under the new version
   heading and add the date (`YYYY-MM-DD`).

3. Check the package and run the tests:

   ```bash
   npm run check
   npm test
   npm pack --dry-run
   ```

   `npm pack --dry-run` must list only `lib/`, `locale/`, `icon.svg`,
   `cordis.patch.yml`, the two READMEs, `CHANGELOG.md`, `LICENSE` and
   `package.json`.

4. Commit and tag:

   ```bash
   git add .
   git commit -m "release: vX.Y.Z"
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main --tags
   ```

   The `Release` workflow packs the tarball and attaches it to the GitHub
   release with generated release notes.

5. Publish to npm (optional, manual):

   ```bash
   npm publish --access public
   ```

6. Verify the installed plugin in a real profile:

   ```bash
   dsh plugin --profile desktop add <path-to-repo>   # or the npm package name
   ```

   Open **Settings → MCP 管理**, then confirm list, toggle, edit, restart,
   import and binding still work. The page reads its host API from
   `/mcp-manager`; the client bundle is reloaded with the next page refresh.

## Versioning notes

- `dsh.compatibility.dsh` currently declares `>=0.3.0-rc.1 <0.4.0-0`. Widen it
  only after testing against the newer harness, and add the version to
  `dsh.compatibility.dshReleases`.
- The `dshhub` block is marketplace metadata; keep `summary`, `categories`
  and `permissions.network` accurate (the plugin performs no outbound
  network requests).
- `lib/client.js` is a hand-written browser bundle with no build step; it must
  keep starting with the `window.__ModuleLoader__.load({ ... })` wrapper.
