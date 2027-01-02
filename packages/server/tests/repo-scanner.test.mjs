import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scanRepository } from "../src/services/repo-scanner.ts";

async function fixture(t, files) {
	const parent = await mkdtemp(join(tmpdir(), "repo-scan-"));
	t.after(() => rm(parent, { recursive: true }));
	const root = join(parent, "repo");
	await mkdir(root);
	for (const [name, content] of Object.entries(files))
		await writeFile(join(root, name), content);
	return root;
}

const manifest = '{"name":"demo"}';
const html = "<html><body>Demo</body></html>";
for (const [label, files, expected = "unknown"] of [
	["empty directory", {}],
	["unsupported language", { "go.mod": "module demo" }],
	["mixed project", { "go.mod": "module demo", "index.html": html }],
	[
		"Gradle Kotlin DSL with Node metadata",
		{ "build.gradle.kts": "plugins {}", "package.json": manifest },
	],
	[
		"Gradle Kotlin DSL with HTML",
		{ "build.gradle.kts": "plugins {}", "index.html": html },
	],
	["ambiguous entry points", { "package.json": manifest, "index.html": html }],
	["invalid JSON", { "package.json": "{" }],
	["empty manifest", { "package.json": "" }],
	["array manifest", { "package.json": "[]" }],
	["missing metadata", { "package.json": "{}" }],
	["malformed scripts", { "package.json": '{"scripts":{"build":1}}' }],
	[
		"workspace root",
		{ "package.json": '{"name":"demo","workspaces":["apps/*"]}' },
	],
	[
		"formatted package",
		{ "package.json": '\n{ "dependencies": { "vite": "^6" } }\n' },
		"node_app",
	],
	["64 KiB manifest", { "package.json": manifest.padEnd(65536) }, "node_app"],
	["oversized manifest", { "package.json": manifest.padEnd(65537) }],
	["plain text", { "index.html": "not a site" }],
	["incomplete tag", { "index.html": "<html " }],
	[
		"comment before HTML",
		{ "index.html": "<!-- SPDX -->\n<html>" },
		"static_html",
	],
	["markup beyond prefix", { "index.html": " ".repeat(4096) + html }],
	["empty HTML", { "index.html": "" }],
	[
		"uppercase HTML",
		{ "index.html": "\uFEFF  <HTML lang='en'>" },
		"static_html",
	],
	["large page", { "index.html": html.padEnd(100000) }, "static_html"],
]) {
	test(label, async (t) => {
		const root = await fixture(t, files);
		assert.deepEqual(await scanRepository(root), { detectedType: expected });
	});
}
for (const [name, content] of [
	["index.html", html],
	["package.json", manifest],
]) {
	test(`rejects outside symlink for ${name}`, async (t) => {
		const root = await fixture(t, {});
		await writeFile(join(root, "..", "outside"), content);
		await symlink("../outside", join(root, name));
		assert.deepEqual(await scanRepository(root), { detectedType: "unknown" });
	});
}
test("rejects a linked checkout and non-regular entry points", async (t) => {
	const root = await fixture(t, { "index.html": html });
	const link = join(root, "..", "link");
	await symlink(root, link);
	assert.deepEqual(await scanRepository(link), { detectedType: "unknown" });
	await mkdir(join(root, "package.json"));
	assert.deepEqual(await scanRepository(root), { detectedType: "unknown" });
});
