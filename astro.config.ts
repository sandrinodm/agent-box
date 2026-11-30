import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import nimbus, {
  defineConfig as defineNimbusConfig,
} from "@cloudflare/nimbus-docs";
import { tableScroll } from "@cloudflare/nimbus-docs/markdown";

const nimbusConfig = defineNimbusConfig({
  // GitHub Pages project site. The path part lives in Astro's `base` below;
  // a custom domain later only changes `site` and `base`.
  site: "https://sandrinodm.github.io",
  title: "agent-box",
  description:
    "abx runs coding agents and shells in isolated smolvm microVMs and returns their work to your checkout only after you review it.",
  locale: "en",
  github: "https://github.com/sandrinodm/agent-box",
  // Pages live on the docs-site branch of the main repository. Nimbus
  // replaces `{path}` with the file's repo path (`src/content/docs/….mdx`).
  editPattern: "https://github.com/sandrinodm/agent-box/edit/docs-site/{path}",
  socialImageAlt: "agent-box documentation",
  // Origin-root discovery files (/.well-known/*) can't be served from a
  // project page under /agent-box, so leave them out.
  agents: { discovery: false },
  // Top-level order of the rail; each folder's pages fill in automatically.
  sidebar: {
    items: [
      "index",
      { label: "Get started", autogenerate: { directory: "get-started" } },
      { label: "Concepts", autogenerate: { directory: "concepts" } },
      { label: "Agents", autogenerate: { directory: "agents" } },
      { label: "Authentication", autogenerate: { directory: "authentication" } },
      { label: "Git workflow", autogenerate: { directory: "git-workflow" } },
      { label: "Network", autogenerate: { directory: "network" } },
      { label: "Interfaces", autogenerate: { directory: "interfaces" } },
      { label: "Automation", autogenerate: { directory: "automation" } },
      { label: "Operate", autogenerate: { directory: "operate" } },
      { label: "Reference", autogenerate: { directory: "reference" } },
      { label: "Project", autogenerate: { directory: "project" } },
    ],
  },
});

export default defineConfig({
  // Served at https://sandrinodm.github.io/agent-box/. Write internal links
  // without the base (`/get-started/quickstart/`); Nimbus adds it.
  base: "/agent-box",
  // nimbus:adapter
  output: "static",
  // Tailwind v4 via its Vite plugin (the integration Astro recommends for
  // Tailwind v4 — replaces the PostCSS plugin, which doesn't build under
  // Astro 7's Vite 8 bundler).
  vite: {
    plugins: [tailwindcss()],
  },
  // Hover-prefetch link targets so full-page navigations feel instant without
  // a client-side router.
  prefetch: {
    prefetchAll: true,
    defaultStrategy: "hover",
  },
  integrations: [
    nimbus(nimbusConfig, {
      // Authoring rules are opt-in by design — your repo, your taste. The
      // two below are the load-bearing pair: frontmatter has to validate
      // against the content schema for the page to render properly, and
      // broken internal links are 404s for your readers. Add the others
      // (heading hierarchy, code-block language, style, etc.) when you're
      // ready to enforce them — see `nimbus-docs lint --help`.
      rules: {
        "nimbus/frontmatter-shape": "error",
        "nimbus/internal-link": "error",
      },
      markdown: {
        // Wrap wide tables so they scroll instead of overflowing the page
        // (styled by `.nb-table-scroll` in src/styles/prose.css).
        hastPlugins: [tableScroll()],
        // `## Install {#install}` gives a heading a fixed id. A heading that
        // ends in other `{…}` text, such as `{account_id}` in a .md file, is
        // read as attributes too; remove this to keep it as text.
        features: { headingAttributes: true },
      },
    }),
  ],
});
