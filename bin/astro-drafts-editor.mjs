#!/usr/bin/env node
// Runs the demo: a small made-up Astro blog with drafts, served by `astro dev`
// with the editor open at /edit/.
//
//   npx -y github:HuNtErJ1324/astro-drafts-editor demo
//       makes ./astro-drafts-editor-demo, a standalone project that installs
//       a copy of this package from its vendor/ folder, then starts it
//   npm run demo   (in a clone of the repo)
//       runs demo/ from a scratch copy in .demo/ against the working tree
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { astroBin, copyDemo, fullPath, isClone, npmCommand, packageRoot, pkg, scaffoldDemo, VENDOR } from './demo.mjs';

const USAGE = `Usage: astro-drafts-editor [demo] [dir] [options]

Starts a small demo blog under astro dev with the drafts editor open at /edit/.

  dir            where to put the demo (default: ./astro-drafts-editor-demo).
                 Run again to restart a demo made earlier, edits included.
                 In a clone of the repo the demo always runs from .demo/.

Options:
  --reset        start the demo over from its original files
  --port <n>     port for astro dev (default 4321, or the next free one)
  --no-open      don't open the editor in a browser
  -h, --help     show this help
  -v, --version  show the version

Add the editor to your own Astro site: https://github.com/HuNtErJ1324/astro-drafts-editor/blob/main/docs/install.md`;

function fail(message, code = 1) {
    console.error(`astro-drafts-editor: ${message}`);
    process.exit(code);
}

let parsed;
try {
    parsed = parseArgs({
        allowPositionals: true,
        allowNegative: true,
        options: {
            reset: { type: 'boolean', default: false },
            port: { type: 'string' },
            open: { type: 'boolean', default: true },
            help: { type: 'boolean', short: 'h', default: false },
            version: { type: 'boolean', short: 'v', default: false }
        }
    });
} catch (err) {
    const option = err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && /'([^']+)'/.exec(err.message)?.[1];
    fail(`${option ? `unknown option ${option}` : err.message.replace(/\.$/, '')}. See --help.`, 2);
}
const { values, positionals } = parsed;

if (values.help) {
    console.log(USAGE);
    process.exit(0);
}
if (values.version) {
    console.log(pkg.version);
    process.exit(0);
}

const [command = 'demo', dirArg, ...extra] = positionals;
if (command !== 'demo') fail(`unknown command "${command}". The only command is demo; see --help.`, 2);
if (extra.length > 0) fail(`unexpected argument "${extra[0]}". See --help.`, 2);
let port;
if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535) fail(`--port must be a port number, not "${values.port}".`, 2);
}

// Runs a command with this terminal, resolving with its exit code. Ctrl+C
// reaches the command too, so this process waits for it to exit; other ways
// of stopping this process are passed on.
let interrupted = false;
function run(command, args, options) {
    return new Promise((resolveRun, reject) => {
        const child = spawn(command, args, { stdio: 'inherit', ...options });
        const ignore = () => {
            interrupted = true;
        };
        const forward = (signal) => child.kill(signal);
        process.on('SIGINT', ignore);
        process.on('SIGTERM', forward);
        process.on('SIGHUP', forward);
        child.on('error', reject);
        child.on('exit', (code, signal) => {
            process.off('SIGINT', ignore);
            process.off('SIGTERM', forward);
            process.off('SIGHUP', forward);
            resolveRun(code ?? (signal ? 1 : 0));
        });
    });
}

async function startAstro(projectDir, siteDir) {
    projectDir = fullPath(projectDir);
    siteDir = fullPath(siteDir);
    let bin;
    try {
        bin = astroBin(projectDir);
    } catch {
        fail(`can't find Astro in ${projectDir}. Run npm install there first.`);
    }
    const args = [bin, 'dev'];
    if (values.open) args.push('--open', '/edit/');
    if (port !== undefined) args.push('--port', String(port));
    console.log(`\nStarting astro dev. Open the "Drafts editor" URL it prints${values.open ? ' (it opens by itself)' : ''}. Ctrl+C stops it.\n`);
    const code = await run(process.execPath, args, { cwd: siteDir });
    process.exit(code);
}

async function main() {
    if (isClone()) {
        if (dirArg) fail('in a clone of the repo the demo runs from .demo/, so drop the directory argument.', 2);
        const demoDir = join(packageRoot, '.demo');
        if (values.reset) rmSync(demoDir, { recursive: true, force: true });
        if (existsSync(demoDir)) {
            console.log('Running the demo from .demo/ (--reset starts it over from demo/).');
        } else {
            copyDemo(demoDir);
            console.log('Copied demo/ to .demo/, which the editor writes to.');
        }
        console.log(`Its drafts are in ${join(demoDir, 'drafts')}`);
        await startAstro(packageRoot, demoDir);
        return;
    }

    const dir = resolve(dirArg ?? 'astro-drafts-editor-demo');
    const label = relative(process.cwd(), dir) || '.';
    let result;
    try {
        result = scaffoldDemo(dir, { reset: values.reset });
    } catch (err) {
        fail(err.message);
    }
    if (result.created) {
        console.log(`Made a demo blog in ${label}, with this editor (${pkg.version}) in ${VENDOR}/`);
    } else {
        console.log(`Using the demo made earlier in ${label} (--reset starts it over).`);
        if (result.changed.length > 0) console.log(`Updated the editor in ${VENDOR}/ to this one (${pkg.version}).`);
    }
    // npm links node_modules/astro-drafts-editor to vendor/ by the path it ran in, so it runs in the full one too
    const site = fullPath(dir);
    const installed = ['astro', 'astro-drafts-editor'].every((name) => existsSync(join(site, 'node_modules', name, 'package.json')));
    if (result.created || result.changed.includes('package.json') || !installed) {
        console.log('Installing Astro and the editor...');
        const npm = npmCommand();
        const code = await run(npm.command, [...npm.args, 'install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: site, shell: npm.shell });
        if (code !== 0 && interrupted) process.exit(130);
        if (code !== 0) fail(`npm install failed in ${label} (exit code ${code}). Fix the error above, then run this again.`);
    }
    console.log(`Its drafts are in ${join(dir, 'drafts')}`);
    console.log(`Later: cd ${/\s/.test(label) ? `"${label}"` : label} && npm run dev, then open /edit/`);
    await startAstro(site, site);
}

main().catch((err) => fail(err.stack ?? String(err)));
