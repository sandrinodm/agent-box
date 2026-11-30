# agent-box documentation site

This orphan branch (`docs-site`) holds the source of the agent-box documentation site,
published at <https://sandrinodm.github.io/agent-box/>. It is built with
[Nimbus](https://nimbus-docs.com/) (Astro) and never merges into `main`.

## Work on it

```sh
git worktree add ../agent-box-docs docs-site   # from an agent-box checkout
cd ../agent-box-docs
npm ci
npm run dev                                     # http://localhost:4321/agent-box/
```

Pages live in `src/content/docs/`; the folder tree is the URL structure and the sidebar.
`sidebar.order` in frontmatter orders pages within a group, and the top-level groups are
listed in `astro.config.ts`. Components such as `<Steps>`, `<Tabs>` and `<Aside>` are
available in every `.mdx` file without an import; see `src/components.ts`. Shared sections
live in `src/content/partials/` and are included with `<Render file="..." />`.

Every claim about `abx` is checked against the source on `main` and `abx help --json` from a
build of `main`; `AGENT.md` has the details.

Before you push:

```sh
npx @cloudflare/nimbus-docs check
npm run build
npx @cloudflare/nimbus-docs check   # again, to check links in the built site
```

## Deploy

`.github/workflows/pages.yml` builds every push and pull request to `docs-site` and deploys
pushes to GitHub Pages. Nothing rebuilds the site when `main` changes; update the pages here
and push to `docs-site`. To redeploy without a change, re-run the latest deploy run from the
Actions tab. GitHub shows the "Run workflow" button only for workflows on the default branch,
so it doesn't appear for this one; after the first push-triggered run,
`gh workflow run pages.yml --ref docs-site` may work instead.

One-time repository setup:

1. Settings → Pages → Build and deployment → Source: **GitHub Actions**.
2. Settings → Environments → `github-pages` → Deployment branches and tags: allow
   **`docs-site`**. Without this, deploys fail with "Branch docs-site is not allowed to
   deploy to github-pages due to environment protection rules".

`AGENT.md` has the conventions for coding agents working on this branch: agent-box-specific
rules first, then the Nimbus guide.
