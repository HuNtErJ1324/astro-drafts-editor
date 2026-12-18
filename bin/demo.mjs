// The demo site: copies demo/ somewhere it can run, and finds the npm and
// astro commands to run it with. Used by bin/astro-drafts-editor.mjs and the
// tests.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

export const DEMO_NAME = 'astro-drafts-editor-demo';
// The draft the editor opens first (it opens the most recently edited one)
const FIRST_DRAFT = 'welcome.mdx';
// demo/astro.config.mjs loads the integration from this repo's working tree;
// a scaffolded demo loads it from the installed package instead
const LOCAL_IMPORT = "import draftsEditor from '../integration.mjs';";
const PACKAGE_IMPORT = "import draftsEditor from 'astro-drafts-editor';";

// A scaffolded demo installs the editor from a copy of this package in its
// own vendor/ folder, so it always runs the editor that npx fetched, with no
// release tag to look up and no second download
export const VENDOR = 'vendor/astro-drafts-editor';
export const EDITOR_SPEC = `file:${VENDOR}`;
// The files a site runs: the package's files minus the demo command (bin/)
// and demo/, plus the license
const EDITOR_FILES = [...pkg.files.filter((file) => !file.endsWith('/')), 'LICENSE'];

// A clone of the repo (npm run demo) rather than an installed package (npx)
export const isClone = () => existsSync(join(packageRoot, '.git'));

// The demo's Astro packages are this repo's devDependencies, which stay below
// Astro 7.5 (and @astrojs/mdx 8.2, which needs it): from 7.5.0 to at least
// 7.5.2, astro dev answers an MDX entry added while it runs with a 500
// (UnknownContentCollectionError) until it restarts, editor or not, and MDX
// is what "+ new" makes by default. npm picks the newest version in range that
// supports the running Node: Astro 7.3.8 on Node 22.12, 7.4 on 22.22 and later.
export function demoPackageJson() {
    const dev = pkg.devDependencies;
    return {
        name: DEMO_NAME,
        version: '0.0.0',
        private: true,
        type: 'module',
        scripts: {
            dev: 'astro dev',
            build: 'astro build',
            preview: 'astro preview'
        },
        dependencies: {
            '@astrojs/markdown-remark': dev['@astrojs/markdown-remark'],
            '@astrojs/mdx': dev['@astrojs/mdx'],
            astro: dev.astro
        },
        devDependencies: {
            'astro-drafts-editor': EDITOR_SPEC
        }
    };
}

// Copies demo/ to `dir`, dated now (Windows copies keep the old dates), with
// the welcome draft newest so the editor opens on it, and Astro's update
// check off.
export function copyDemo(dir) {
    cpSync(join(packageRoot, 'demo'), dir, { recursive: true });
    const drafts = join(dir, 'drafts');
    const now = new Date();
    const earlier = new Date(now.valueOf() - 60_000);
    for (const name of readdirSync(drafts)) {
        const time = name === FIRST_DRAFT ? now : earlier;
        utimesSync(join(drafts, name), time, time);
    }
    turnOffUpdateCheck(dir);
}

// astro dev says when a newer Astro is out and suggests upgrading to it, but
// the newest, 7.5, is the release the demo stays below (see
// demoPackageJson). So the demo turns that check off in its own project
// preferences, .astro/settings.json, as `astro preferences disable
// checkUpdates` would; `astro preferences enable checkUpdates` in the demo
// turns it back on.
export const ASTRO_SETTINGS = '.astro/settings.json';
export function turnOffUpdateCheck(dir) {
    const file = join(dir, ASTRO_SETTINGS);
    let settings;
    try {
        settings = JSON.parse(readFileSync(file, 'utf8'));
    } catch {}
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
    settings.checkUpdates = { ...settings.checkUpdates, enabled: false };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(settings, null, '\t')}\n`);
}

// The demo's package.json, if `dir` holds a demo this command made
export function readDemo(dir) {
    try {
        const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        return json.name === DEMO_NAME ? json : null;
    } catch {
        return null;
    }
}

// package.json for the vendored copy: what npm needs to install its
// dependencies and Node needs to import it, without the demo command
export function vendorPackageJson() {
    const { name, version, description, type, exports, author, license, repository, homepage, engines, peerDependencies, dependencies } = pkg;
    return { name, version, description, type, exports, author, license, repository, homepage, engines, peerDependencies, dependencies };
}

// Copies this package's editor files into the demo's vendor/ folder, and
// returns the names of those that changed. Changed files take effect the next
// time astro dev starts; a changed package.json needs an npm install.
export function vendorEditor(dir) {
    const target = join(dir, VENDOR);
    mkdirSync(target, { recursive: true });
    const files = EDITOR_FILES
        .filter((name) => existsSync(join(packageRoot, name)))
        .map((name) => [name, readFileSync(join(packageRoot, name))]);
    files.push(['package.json', Buffer.from(`${JSON.stringify(vendorPackageJson(), null, '\t')}\n`)]);
    const changed = [];
    for (const [name, content] of files) {
        const file = join(target, name);
        if (existsSync(file) && readFileSync(file).equals(content)) continue;
        writeFileSync(file, content);
        changed.push(name);
    }
    return changed;
}

// Makes a standalone demo project in `dir` that installs this package from
// a copy in its vendor/ folder. A demo made earlier keeps its drafts and its
// .astro/ preferences and gets this package's editor files; `reset` starts it
// over (keeping node_modules).
export function scaffoldDemo(dir, { reset = false } = {}) {
    const entries = existsSync(dir) ? readdirSync(dir) : [];
    const existing = readDemo(dir);
    if (entries.length > 0 && !existing) {
        throw new Error(`${dir} already exists and isn't a demo made by this command. Pick another directory.`);
    }
    const created = !existing || reset;
    if (created) {
        for (const name of entries) {
            if (name !== 'node_modules') rmSync(join(dir, name), { recursive: true, force: true });
        }
        copyDemo(dir);
        const config = join(dir, 'astro.config.mjs');
        const source = readFileSync(config, 'utf8');
        if (!source.includes(LOCAL_IMPORT)) throw new Error(`demo/astro.config.mjs no longer contains ${LOCAL_IMPORT}`);
        writeFileSync(config, source
            .replace(/^\/\/ In your own site: .*\r?\n/m, '')
            .replace(LOCAL_IMPORT, PACKAGE_IMPORT));
        writeFileSync(join(dir, 'package.json'), `${JSON.stringify(demoPackageJson(), null, '\t')}\n`);
        writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.astro/\ndist/\n');
    }
    return { created, changed: vendorEditor(dir) };
}

// How to run npm without a shell (Node won't spawn npm.cmd on Windows
// without one): the npm CLI script that started this process, or the one
// installed next to node
export function npmCommand(env = process.env) {
    const candidates = [];
    if (env.npm_execpath && /np[mx]-cli\.js$/.test(env.npm_execpath)) {
        candidates.push(join(dirname(env.npm_execpath), 'npm-cli.js'));
    }
    const nodeDir = dirname(process.execPath);
    candidates.push(
        join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    );
    const cli = candidates.find((file) => existsSync(file));
    if (cli) return { command: process.execPath, args: [cli], shell: false };
    // Fixed arguments only, so a shell is safe here
    return { command: 'npm', args: [], shell: process.platform === 'win32' };
}

// `dir` as Windows spells it in full. A path with an 8.3 short name in it
// (C:\Users\RUNNER~1\..., as some TEMP folders are) is the same folder to
// Windows, but Vite resolves files to the long name, finds the dependencies it
// prebundled outside a project with the short one, and serves them from
// /@fs/ instead of /node_modules/.vite/deps/. Network drives keep their letter.
export function fullPath(dir) {
    if (process.platform !== 'win32') return dir;
    try {
        const real = realpathSync.native(dir);
        return real.startsWith('\\\\') ? dir : real;
    } catch {
        return dir;
    }
}

// Astro's CLI script, as installed for the project in `dir`
export function astroBin(dir) {
    const require = createRequire(join(dir, 'package.json'));
    return join(dirname(require.resolve('astro/package.json')), 'bin', 'astro.mjs');
}
