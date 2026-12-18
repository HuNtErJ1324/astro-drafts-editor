// The demo command's arguments, and the standalone project it scaffolds for
// npx (without installing it; test/npx-demo.mjs, run by `npm run test:npx`,
// does the whole thing).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASTRO_SETTINGS, demoPackageJson, packageRoot, pkg, scaffoldDemo, turnOffUpdateCheck, VENDOR, vendorPackageJson } from '../bin/demo.mjs';

const bin = fileURLToPath(new URL('../bin/astro-drafts-editor.mjs', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });

const scratch = mkdtempSync(join(tmpdir(), 'drafts-editor-cli-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('astro-drafts-editor', () => {
    test('--version prints the package version', () => {
        const { status, stdout } = cli('--version');
        assert.equal(status, 0);
        assert.equal(stdout.trim(), pkg.version);
    });

    test('--help explains the demo command', () => {
        const { status, stdout } = cli('--help');
        assert.equal(status, 0);
        assert.match(stdout, /Usage: astro-drafts-editor \[demo\] \[dir\]/);
        assert.match(stdout, /--port <n>/);
    });

    test('rejects unknown commands, options and bad ports', () => {
        for (const args of [['serve'], ['--bogus'], ['demo', '--port', 'abc'], ['demo', '--port', '70000'], ['demo', 'a', 'b']]) {
            const { status, stderr } = cli(...args);
            assert.equal(status, 2, args.join(' '));
            assert.match(stderr, /^astro-drafts-editor: /);
        }
    });
});

describe('the npx demo project', () => {
    test('installs the editor from its own vendor/ folder, next to the Astro versions this repo is tested with', () => {
        const json = demoPackageJson();
        assert.equal(json.devDependencies['astro-drafts-editor'], 'file:vendor/astro-drafts-editor');
        assert.equal(json.dependencies.astro, pkg.devDependencies.astro);
        assert.equal(json.dependencies['@astrojs/mdx'], pkg.devDependencies['@astrojs/mdx']);
        assert.equal(json.dependencies['@astrojs/markdown-remark'], pkg.devDependencies['@astrojs/markdown-remark']);
    });

    test('is demo/ with the integration imported from the package', () => {
        const dir = join(scratch, 'fresh');
        const result = scaffoldDemo(dir);
        assert.equal(result.created, true);
        const config = readFileSync(join(dir, 'astro.config.mjs'), 'utf8');
        assert.match(config, /^import draftsEditor from 'astro-drafts-editor';$/m);
        assert.doesNotMatch(config, /integration\.mjs|In your own site/);
        for (const file of ['tsconfig.json', 'src/content.config.ts', 'src/components/Callout.astro', 'src/styles/drafts-editor.css', 'src/content/blog/hello-world.md', '.gitignore']) {
            assert.ok(existsSync(join(dir, file)), file);
        }
        // Astro's update check off, since it would suggest Astro 7.5
        assert.deepEqual(JSON.parse(readFileSync(join(dir, ASTRO_SETTINGS), 'utf8')), { checkUpdates: { enabled: false } });
        const drafts = readdirSync(join(dir, 'drafts'));
        assert.deepEqual(drafts.sort(), readdirSync(join(packageRoot, 'demo', 'drafts')).sort());
        // The editor opens the newest draft first
        const newest = drafts.sort((a, b) => statSync(join(dir, 'drafts', b)).mtimeMs - statSync(join(dir, 'drafts', a)).mtimeMs)[0];
        assert.equal(newest, 'welcome.mdx');
    });

    test("vendors this package's editor files, without the demo command or devDependencies", () => {
        const dir = join(scratch, 'vendored');
        const { changed } = scaffoldDemo(dir);
        const vendor = join(dir, VENDOR);
        const files = ['integration.mjs', 'client.js', 'editor.html', 'editor.css', 'remark-source-lines.mjs', 'LICENSE'];
        assert.deepEqual(readdirSync(vendor).sort(), [...files, 'package.json'].sort());
        assert.deepEqual(changed.sort(), [...files, 'package.json'].sort());
        for (const file of files) {
            assert.ok(readFileSync(join(vendor, file)).equals(readFileSync(join(packageRoot, file))), file);
        }
        const json = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'));
        assert.deepEqual(json, vendorPackageJson());
        assert.equal(json.name, 'astro-drafts-editor');
        assert.equal(json.version, pkg.version);
        assert.deepEqual(json.exports, pkg.exports);
        assert.deepEqual(json.dependencies, pkg.dependencies);
        assert.deepEqual(json.peerDependencies, pkg.peerDependencies);
        // npm installs a linked package's devDependencies, and its bin would point nowhere
        for (const key of ['devDependencies', 'bin', 'scripts', 'files']) assert.equal(json[key], undefined, key);
    });

    test('reuses a demo made earlier with its edits, updating only the editor; --reset starts it over but keeps node_modules', () => {
        const dir = join(scratch, 'again');
        scaffoldDemo(dir);
        writeFileSync(join(dir, 'drafts', 'welcome.mdx'), 'edited');
        mkdirSync(join(dir, 'node_modules', 'astro'), { recursive: true });
        // As `astro preferences enable checkUpdates` leaves it
        const enabled = '{\n\t"checkUpdates": {\n\t\t"enabled": true\n\t}\n}';
        writeFileSync(join(dir, ASTRO_SETTINGS), enabled);

        assert.deepEqual(scaffoldDemo(dir), { created: false, changed: [] });
        assert.equal(readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8'), 'edited');
        assert.equal(readFileSync(join(dir, ASTRO_SETTINGS), 'utf8'), enabled);

        // A demo made by another version of this package
        writeFileSync(join(dir, VENDOR, 'client.js'), '// older\n');
        assert.deepEqual(scaffoldDemo(dir), { created: false, changed: ['client.js'] });
        assert.ok(readFileSync(join(dir, VENDOR, 'client.js')).equals(readFileSync(join(packageRoot, 'client.js'))));
        assert.equal(readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8'), 'edited');

        const reset = scaffoldDemo(dir, { reset: true });
        assert.equal(reset.created, true);
        assert.notEqual(readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8'), 'edited');
        assert.equal(JSON.parse(readFileSync(join(dir, ASTRO_SETTINGS), 'utf8')).checkUpdates.enabled, false);
        assert.ok(existsSync(join(dir, 'node_modules', 'astro')));
    });

    test("turning off Astro's update check keeps the project's other preferences", () => {
        const dir = join(scratch, 'preferences');
        mkdirSync(join(dir, '.astro'), { recursive: true });
        writeFileSync(join(dir, ASTRO_SETTINGS), JSON.stringify({ devToolbar: { enabled: false }, _variables: { lastUpdateCheck: 1 } }));
        turnOffUpdateCheck(dir);
        assert.deepEqual(JSON.parse(readFileSync(join(dir, ASTRO_SETTINGS), 'utf8')), {
            devToolbar: { enabled: false },
            _variables: { lastUpdateCheck: 1 },
            checkUpdates: { enabled: false }
        });
        writeFileSync(join(dir, ASTRO_SETTINGS), 'not json');
        turnOffUpdateCheck(dir);
        assert.deepEqual(JSON.parse(readFileSync(join(dir, ASTRO_SETTINGS), 'utf8')), { checkUpdates: { enabled: false } });
    });

    test("won't touch a directory it didn't make", () => {
        const dir = join(scratch, 'someone-elses');
        mkdirSync(dir);
        writeFileSync(join(dir, 'notes.txt'), 'keep me');
        assert.throws(() => scaffoldDemo(dir, { reset: true }), /isn't a demo made by this command/);
        assert.deepEqual(readdirSync(dir), ['notes.txt']);
    });
});
