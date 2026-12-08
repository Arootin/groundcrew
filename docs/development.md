# Development

Clone the repo and run the CLI from TypeScript source:

```bash
cd ~/dev/c/groundcrew
node --run crew -- doctor

# With 1Password for GROUNDCREW_LINEAR_API_KEY:
node --run crew:op -- run --watch
```

Both forms discover config through cosmiconfig. Source edits in `src/**` are picked up on the next invocation. Requires the Node and npm versions pinned in `mise.toml`.

Regenerate the README demo with VHS:

```bash
./static/render-demo.sh
```

Regenerate the Slack bot avatar (also used as the emoji upload; Slack scales it down) after editing the mark:

```bash
sed 's/width="120" height="120"/width="512" height="512"/' static/groundcrew-mark.svg > /tmp/mark512.svg
sips -s format png /tmp/mark512.svg --out static/groundcrew-avatar.png
```

## Releasing

Releases publish from CI through npm trusted publishing; nobody publishes from a laptop.

1. Open a PR that bumps the version (`npm version <major|minor|patch> --no-git-tag-version`). After an upstream merge, also update the upstream base in the README's fork note.
2. Merge it to `main`.
3. Tag the merge commit and push the tag:

   ```bash
   git switch main && git pull
   git tag "v$(node -p 'require("./package.json").version')"
   git push origin --tags
   ```

The `Release` workflow (`.github/workflows/release.yml`) refuses a tag that does not match `package.json` or is not on `main`, runs `verify`, then runs `npm publish --provenance`.
