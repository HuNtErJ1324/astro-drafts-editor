// The demo site: copies demo/ somewhere it can run, and finds the npm and
// astro commands to run it with. Used by bin/astro-drafts-editor.mjs and the
// tests.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

export const DEMO_NAME = 'astro-drafts-editor-demo';
const REPO = 'HuNtErJ1324/astro-drafts-editor';
// The draft the editor opens first (it opens the most recently edited one)
const FIRST_DRAFT = 'welcome.mdx';
// demo/astro.config.mjs loads the integration from this repo's working tree;
// a scaffolded demo loads it from the installed package instead
const LOCAL_IMPORT = "import draftsEditor from '../integration.mjs';";
const PACKAGE_IMPORT = "import draftsEditor from 'astro-drafts-editor';";

// A clone of the repo (npm run demo) rather than an installed package (npx)
export const isClone = () => existsSync(join(packageRoot, '.git'));

// What the scaffolded demo installs this package from: the release tag
// matching this version, or ASTRO_DRAFTS_EDITOR_SPEC (any npm spec, or a
// path to a packed tarball) to try an unreleased build
export function editorSpec(env = process.env) {
    const override = env.ASTRO_DRAFTS_EDITOR_SPEC;
    if (override) {
        return existsSync(override) ? `file:${resolve(override).replace(/\\/g, '/')}` : override;
    }
    return `github:${REPO}#v${pkg.version}`;
}

export function demoPackageJson(spec) {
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
            'astro-drafts-editor': spec
        }
    };
}

// Copies demo/ to `dir`, dated now (Windows copies keep the old dates), with
// the welcome draft newest so the editor opens on it.
export function copyDemo(dir) {
    cpSync(join(packageRoot, 'demo'), dir, { recursive: true });
    const drafts = join(dir, 'drafts');
    const now = new Date();
    const earlier = new Date(now.valueOf() - 60_000);
    for (const name of readdirSync(drafts)) {
        const time = name === FIRST_DRAFT ? now : earlier;
        utimesSync(join(drafts, name), time, time);
    }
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

// Makes a standalone demo project in `dir` that installs this package from
// `spec`. `reset` replaces a demo made earlier (keeping its node_modules).
export function scaffoldDemo(dir, { spec, reset = false }) {
    const entries = existsSync(dir) ? readdirSync(dir) : [];
    const existing = readDemo(dir);
    if (entries.length > 0 && !existing) {
        throw new Error(`${dir} already exists and isn't a demo made by this command. Pick another directory.`);
    }
    if (existing && !reset) return { created: false, spec: existing.devDependencies?.['astro-drafts-editor'] };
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
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(demoPackageJson(spec), null, '\t')}\n`);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.astro/\ndist/\n');
    return { created: true, spec };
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

// Astro's CLI script, as installed for the project in `dir`
export function astroBin(dir) {
    const require = createRequire(join(dir, 'package.json'));
    return join(dirname(require.resolve('astro/package.json')), 'bin', 'astro.mjs');
}
