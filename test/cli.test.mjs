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
import { demoPackageJson, editorSpec, packageRoot, pkg, scaffoldDemo } from '../bin/demo.mjs';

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
    test('installs this version from its GitHub tag, or from ASTRO_DRAFTS_EDITOR_SPEC', () => {
        assert.equal(editorSpec({}), `github:HuNtErJ1324/astro-drafts-editor#v${pkg.version}`);
        assert.equal(editorSpec({ ASTRO_DRAFTS_EDITOR_SPEC: 'astro-drafts-editor@next' }), 'astro-drafts-editor@next');
        const tarball = join(scratch, 'astro-drafts-editor-9.9.9.tgz');
        writeFileSync(tarball, '');
        assert.equal(editorSpec({ ASTRO_DRAFTS_EDITOR_SPEC: tarball }), `file:${tarball.replace(/\\/g, '/')}`);
    });

    test('depends on the Astro versions this repo is tested with', () => {
        const json = demoPackageJson('github:example/spec');
        assert.equal(json.dependencies.astro, pkg.devDependencies.astro);
        assert.equal(json.dependencies['@astrojs/mdx'], pkg.devDependencies['@astrojs/mdx']);
        assert.equal(json.dependencies['@astrojs/markdown-remark'], pkg.devDependencies['@astrojs/markdown-remark']);
        assert.equal(json.devDependencies['astro-drafts-editor'], 'github:example/spec');
    });

    test('is demo/ with the integration imported from the package', () => {
        const dir = join(scratch, 'fresh');
        const result = scaffoldDemo(dir, { spec: 'file:../editor.tgz' });
        assert.deepEqual(result, { created: true, spec: 'file:../editor.tgz' });
        const config = readFileSync(join(dir, 'astro.config.mjs'), 'utf8');
        assert.match(config, /^import draftsEditor from 'astro-drafts-editor';$/m);
        assert.doesNotMatch(config, /integration\.mjs|In your own site/);
        assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).devDependencies['astro-drafts-editor'], 'file:../editor.tgz');
        for (const file of ['tsconfig.json', 'src/content.config.ts', 'src/components/Callout.astro', 'src/styles/drafts-editor.css', 'src/content/blog/hello-world.md', '.gitignore']) {
            assert.ok(existsSync(join(dir, file)), file);
        }
        const drafts = readdirSync(join(dir, 'drafts'));
        assert.deepEqual(drafts.sort(), readdirSync(join(packageRoot, 'demo', 'drafts')).sort());
        // The editor opens the newest draft first
        const newest = drafts.sort((a, b) => statSync(join(dir, 'drafts', b)).mtimeMs - statSync(join(dir, 'drafts', a)).mtimeMs)[0];
        assert.equal(newest, 'welcome.mdx');
    });

    test('reuses a demo made earlier, and --reset starts it over but keeps node_modules', () => {
        const dir = join(scratch, 'again');
        scaffoldDemo(dir, { spec: 'file:old.tgz' });
        writeFileSync(join(dir, 'drafts', 'welcome.mdx'), 'edited');
        mkdirSync(join(dir, 'node_modules', 'astro'), { recursive: true });

        assert.deepEqual(scaffoldDemo(dir, { spec: 'file:new.tgz' }), { created: false, spec: 'file:old.tgz' });
        assert.equal(readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8'), 'edited');

        assert.deepEqual(scaffoldDemo(dir, { spec: 'file:new.tgz', reset: true }), { created: true, spec: 'file:new.tgz' });
        assert.notEqual(readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8'), 'edited');
        assert.ok(existsSync(join(dir, 'node_modules', 'astro')));
    });

    test("won't touch a directory it didn't make", () => {
        const dir = join(scratch, 'someone-elses');
        mkdirSync(dir);
        writeFileSync(join(dir, 'notes.txt'), 'keep me');
        assert.throws(() => scaffoldDemo(dir, { spec: 'x', reset: true }), /isn't a demo made by this command/);
        assert.deepEqual(readdirSync(dir), ['notes.txt']);
    });
});
