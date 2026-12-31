// Vite build for the static client (P4-01a).
//
// The authored pages, modules and stylesheets stay in dist/ for now (the Node
// tests import dist/*.js directly); Vite reads them from there and writes the
// hashed site to dist/client. scripts/build-worker.mjs runs this build, then
// copies the static data (data/, regions/, vendor/, downloads/, tiles/, icons,
// the web manifest and sw.js) unchanged and reads .vite/manifest.json to
// produce the Worker's page map, precache.json, _headers and the stamped sw.js.
//
// Vendored libraries (dist/vendor, SHA-pinned in scripts/web-vendor-sha256.json
// with SRI attributes in the pages) are not bundled: the staticRefs plugin
// marks their tags vite-ignore, so they stay at their stable /vendor/ paths
// with their integrity attributes intact. The web manifest and icons keep
// their stable URLs the same way (the manifest names its icons by path).
import {existsSync, readdirSync} from 'node:fs';
import {basename, resolve} from 'node:path';
import {build as esbuild} from 'esbuild';
import {defineConfig} from 'vite';
import {PORT_ENTRY} from './scripts/precache.mjs';

/** Every page (NAME.html) directly in `root` is an entry. */
export const pages = root => readdirSync(root).filter(name => name.endsWith('.html')).sort();

// name.<10 hex>.ext: the fingerprint shape sw.js treats as immutable and
// scripts/check_client.mjs requires.
const output = {
  entryFileNames: 'assets/[name].[hash:10].js',
  chunkFileNames: 'assets/[name].[hash:10].js',
  assetFileNames: 'assets/[name].[hash:10][extname]',
  hashCharacters: 'hex',
  // FE-61: MapLibre GL and PMTiles get a chunk of their own. Without the v1
  // pages' shared chunks, Rolldown put its runtime helpers in the MapLibre
  // chunk (the libraries are CommonJS), so the app's and the landing's first
  // paint statically imported MapLibre (about 290 KB gzipped).
  codeSplitting: {groups: [
    {name: 'maplibre-gl', test: /[\\/]node_modules[\\/].*(?:maplibre-gl|pmtiles)[\\/]/},
    // Fold the non-collecting adapter into an existing map-only boot chunk.
    // Keep the verdict chunk's own helper with it; the collector stays dynamic.
    {name: 'day-verdicts', test: /[\\/]web[\\/](?:app[\\/](?:day-verdicts|next-home)|optional-telemetry)\.ts$/, includeDependenciesRecursively: false},
  ]},
};

// Tags Vite must leave alone: vendor/ files, the web manifest and image icons.
export const STATIC_REF = /<(script|link)\b(?=[^>]*\s(?:src|href)="(?:vendor\/|manifest\.webmanifest"|[\w-]+\.(?:png|svg|jpg)"))/g;

// maplibre-gl.css styles the MapLibre logo with three inline SVGs (about
// 39 KB raw of the offline pack shell). The logo appears only when a map is
// created with `maplibreLogo: true`, which no SkipperCast map sets, so its
// rules are dropped from the bundled stylesheet.
export const MAPLIBRE_CSS = /[\\/]node_modules[\\/](?:.*[\\/])?maplibre-gl[\\/]dist[\\/]maplibre-gl\.css(?:\?.*)?$/;
const LOGO = '.maplibregl-ctrl-logo';

/** `css` without the rules whose every selector names the MapLibre logo (and any @media left empty). */
export function dropMaplibreLogo(css) {
  const blocks = text => {
    const out = [];
    let depth = 0, start = 0, quote = '';
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
      if (c === '"' || c === '\'') quote = c;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { out.push(text.slice(start, i + 1)); start = i + 1; }
    }
    if (start < text.length) out.push(text.slice(start));
    return out;
  };
  const strip = text => blocks(text).map(block => {
    const open = block.indexOf('{');
    if (open < 0) return block;
    const head = block.slice(0, open);
    if (head.trim().startsWith('@media')) {
      const inner = strip(block.slice(open + 1, -1));
      return inner.trim() ? `${head}{${inner}}` : '';
    }
    return head.split(',').every(s => s.includes(LOGO)) ? '' : block;
  }).join('');
  return strip(css);
}

function maplibreCss() {
  return {
    name: 'skippercast:maplibre-css',
    enforce: 'pre',
    transform(code, id) {
      return MAPLIBRE_CSS.test(id) ? {code: dropMaplibreLogo(code), map: null} : null;
    },
  };
}

/** Leave static-file <script>/<link> tags to the browser, SRI and all. */
function staticRefs() {
  return {
    name: 'skippercast:static-refs',
    transformIndexHtml: {order: 'pre', handler: html => html.replace(STATIC_REF, '<$1 vite-ignore')},
  };
}

// One stylesheet per page, in document order. Pages share sheets (the v2
// tokens and readable or advisor sheets); left as separate links, Vite would split the shared sheets into
// a common chunk and emit it after the page's own sheet, reversing the
// cascade. Instead each page's local <link rel="stylesheet"> tags become one
// generated NAME.page.css that @imports them in their original order, so the
// built page loads a single stylesheet with the authored cascade.
export const PAGE_STYLESHEET = /<link rel="stylesheet" href="((?:\.\.\/web\/)?[\w./-]+\.css)"\s*\/?>[ \t]*\n?/g;

function pageStyles(root) {
  const sheets = new Map();
  return {
    name: 'skippercast:page-styles',
    enforce: 'pre',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const list = [];
        html = html.replace(PAGE_STYLESHEET, (_, href) => { list.push(href); return ''; });
        if (!list.length) return html;
        const name = `${basename(ctx.filename, '.html')}.page.css`;
        sheets.set(name, list);
        return html.replace('</head>', `<link rel="stylesheet" href="${name}">\n</head>`);
      },
    },
    resolveId(id) {
      const name = basename(id.split('?')[0]);
      return sheets.has(name) ? resolve(root, name) : null;
    },
    load(id) {
      const name = basename(id);
      if (id === resolve(root, name) && sheets.has(name)) return sheets.get(name).map(href => `@import "./${href}";`).join('\n') + '\n';
      return null;
    },
  };
}

/**
 * SCB-11: pages with a second, tiny script of their own, built as an entry of its own (manifest key = the value) and linked
 * `async` right after the page's charset. /map's starts the first verdict's reads (web/app/early.ts): it imports nothing the page
 * shares, so it runs as soon as it arrives, seconds before the app's own code on a slow phone. The page's entry, its chunks and
 * its stylesheets are left exactly as Vite builds them.
 */
export const EARLY_SCRIPTS = Object.freeze({'app.html': '../web/app/early.ts'});
const earlyInputs = root => Object.fromEntries(pages(root).filter(page => EARLY_SCRIPTS[page] && existsSync(resolve(root, EARLY_SCRIPTS[page])))
  .map(page => [`${basename(page, '.html')}-early`, resolve(root, EARLY_SCRIPTS[page])]));

function earlyScripts(root) {
  return {
    name: 'skippercast:early-scripts',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const src = ctx.filename && EARLY_SCRIPTS[basename(ctx.filename)];
        if (!src || !ctx.bundle) return html;
        const id = resolve(root, src);
        const chunk = Object.values(ctx.bundle).find(o => o.type === 'chunk' && o.isEntry && o.facadeModuleId === id);
        if (!chunk) return html;
        // Right after the charset, and asked for at high priority: an async script's default is low, behind the app's own chunks.
        const tag = `<script type="module" async fetchpriority="high" crossorigin src="./${chunk.fileName}"></script>`;
        const charset = /<meta charset="[^"]*"\s*\/?>\n?/i;
        return charset.test(html) ? html.replace(charset, m => `${m}    ${tag}\n`) : html.replace('<head>', `<head>\n    ${tag}`);
      },
    },
  };
}

// A classic head script must run before the parser reaches the body, not
// merely before DOMContentLoaded like a deferred module. Bundle it alone so
// it cannot wait on a shared chunk, and track the HTML reference in the page's
// manifest graph for startup budgets, landing warm-up and offline packs.
function themeBoot(root) {
  const source = resolve(root, '../web/theme-boot.ts');
  let ref;
  return {
    name: 'skippercast:theme-boot',
    apply: 'build',
    async buildStart() {
      this.addWatchFile(source);
      const {outputFiles: [script]} = await esbuild({
        stdin: {contents: 'import {bootTheme} from "./theme-boot.ts"; bootTheme();', resolveDir: resolve(root, '../web')},
        bundle: true, format: 'iife', minify: true, write: false,
      });
      ref = this.emitFile({type: 'asset', name: 'theme-boot.js', source: script.contents});
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const file = this.getFileName(ref);
        const page = bundle['app.html'];
        const manifest = bundle['.vite/manifest.json'];
        const graph = JSON.parse(manifest.source.toString());
        // Vite doesn't inspect the classic script we add below. Include it
        // as a static dependency of the HTML, not a separate app entry.
        const key = '_theme-boot.js';
        graph[key] = {file};
        graph['app.html'].imports = [...(graph['app.html'].imports || []), key];
        manifest.source = JSON.stringify(graph, null, 2);
        const tag = `<script src="./${file}"></script>`;
        page.source = page.source.toString().replace(/(<head>\s*(?:<meta charset="[^"]*"\s*\/?>\s*)?)/i, `$1${tag}\n    `);
      },
    },
  };
}

/** The client build for authored pages in `root`, written to `outDir`. */
export function clientConfig({root = resolve(import.meta.dirname, 'dist'), outDir = resolve(root, 'client')} = {}) {
  return {
    root,
    base: './',
    publicDir: false,
    logLevel: 'warn',
    plugins: [staticRefs(), pageStyles(root), maplibreCss(), earlyScripts(root),
      ...(existsSync(resolve(root, 'app.html')) && existsSync(resolve(root, '../web/theme-boot.ts')) ? [themeBoot(root)] : [])],
    // Preact islands in web/ (P4-01b): JSX compiles to preact/jsx-runtime.
    oxc: {jsx: {runtime: 'automatic', importSource: 'preact'}},
    build: {
      outDir,
      emptyOutDir: true,
      manifest: true,
      // Every supported browser has native modulepreload; skip the polyfill.
      modulePreload: {
        polyfill: false,
        // Only the map adapter's lazy import should make the sole request. Keep other pages' preload hints.
        resolveDependencies: (file, deps, {hostId, hostType}) => hostType === 'js' &&
          /^assets\/day-verdicts\.[0-9a-f]{10}\.js$/.test(hostId) &&
          /^assets\/telemetry\.[0-9a-f]{10}\.js$/.test(file) ? [] : deps,
      },
      // FE-61: minified. It stayed off while the v1 shell's ~20 sheets were
      // built: merging their repeated selectors dropped a later !important
      // override and changed the page.
      cssMinify: true,
      // No data: URLs for small files: every asset stays a hashed file.
      assetsInlineLimit: 0,
      sourcemap: false,
      reportCompressedSize: false,
      rolldownOptions: {
        input: {...Object.fromEntries(pages(root).map(name => [name.replace(/\.html$/, ''), resolve(root, name)])), ...earlyInputs(root),
          ...(existsSync(resolve(root, PORT_ENTRY)) ? {port: resolve(root, PORT_ENTRY)} : {})},
        output,
      },
    },
    worker: {format: 'es', rolldownOptions: {output}},
  };
}

export default defineConfig(clientConfig());
