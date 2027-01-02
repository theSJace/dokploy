import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRepository } from "@dokploy/server/services/repo-scanner";
import { afterEach, beforeEach, expect, it } from "vitest";

let parent: string;
let root: string;

beforeEach(async () => {
	parent = await mkdtemp(join(tmpdir(), "repo-scanner-"));
	root = join(parent, "repo");
	await mkdir(root);
});

afterEach(async () => {
	await rm(parent, { recursive: true });
});

// ccbb952c6b7a4a63
it("retries an HTML scan on an unknown project without saving settings", async () => {
	const html = join(root, "index.html");
	await writeFile(html, "<!DOCTYPE html><h1>Welcome</h1>");
	const first = await scanRepository(root);
	expect(first).toMatchObject({
		detectedType: "static_html",
		recommendedBuildType: "static",
		recommendedDeploymentTarget: "aws_static",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: ".",
		confidence: "high",
	});
	expect(await readdir(root)).toEqual(["index.html"]);

	await unlink(html);
	await writeFile(join(root, "README.md"), "unsupported");
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});
	expect(first.detectedType).toBe("static_html");
	expect(await readdir(root)).toEqual(["README.md"]);
});

// eaa33ad494183ab8
it("scans private package fixtures without executing scripts or exposing metadata", async () => {
	const manifest = JSON.stringify({
		name: "private-fixture-secret-name",
		private: true,
		scripts: { build: "touch EXECUTED", postinstall: "touch EXECUTED" },
	});
	const file = join(root, "package.json");
	await writeFile(file, manifest);
	const results = await Promise.all([
		scanRepository(root),
		scanRepository(root),
	]);
	for (const result of results) {
		expect(result).toMatchObject({
			detectedType: "node_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: null,
			confidence: "low",
		});
		expect(result.signals.join(" ")).not.toContain(
			"private-fixture-secret-name",
		);
		expect(result.signals.join(" ")).not.toContain("touch EXECUTED");
	}
	expect(await readFile(file, "utf8")).toBe(manifest);
	expect(await readdir(root)).toEqual(["package.json"]);

	await writeFile(file, "{");
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});
});

// 497e1600a2687a9d
it("suggests distinct builds and outputs for Jekyll, plain HTML, and server fixtures without side effects", async () => {
	const jekyllRoot = join(parent, "jekyll");
	const htmlRoot = join(parent, "html");
	const nextServerRoot = join(parent, "next-server");
	const goRoot = join(parent, "go-server");
	await Promise.all([
		mkdir(jekyllRoot),
		mkdir(htmlRoot),
		mkdir(nextServerRoot),
		mkdir(goRoot),
	]);

	await writeFile(
		join(jekyllRoot, "_config.yml"),
		"title: Secret Docs Content\n",
	);
	await writeFile(
		join(jekyllRoot, "Gemfile"),
		'source "https://rubygems.org"\ngem "jekyll"\n',
	);
	await writeFile(
		join(htmlRoot, "index.html"),
		"<!DOCTYPE html><title>Static</title>",
	);
	await writeFile(
		join(nextServerRoot, "package.json"),
		JSON.stringify({
			name: "next-ssr-app",
			dependencies: { next: "^15.0.0", react: "^19.0.0" },
			scripts: { build: "touch EXECUTED && next build" },
		}),
	);
	await writeFile(
		join(nextServerRoot, "next.config.mjs"),
		'import { writeFileSync } from "node:fs";\nwriteFileSync("SENTINEL", "1");\n/* output: "export" */\nexport default { output: "standalone" };\n',
	);
	await writeFile(join(goRoot, "go.mod"), "module example.com/service\n");

	const [jekyll, plainHtml, nextSsr, goServer] = await Promise.all([
		scanRepository(jekyllRoot),
		scanRepository(htmlRoot),
		scanRepository(nextServerRoot),
		scanRepository(goRoot),
	]);

	expect(jekyll).toMatchObject({
		detectedType: "jekyll",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "aws_static",
		recommendedBuildCommand: "bundle exec jekyll build",
		recommendedPublishDirectory: "_site",
		confidence: "high",
	});
	expect(jekyll.signals.join(" ")).not.toContain("Secret Docs Content");

	expect(plainHtml).toMatchObject({
		detectedType: "static_html",
		recommendedBuildType: "static",
		recommendedDeploymentTarget: "aws_static",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: ".",
		confidence: "high",
	});

	expect(nextSsr).toMatchObject({
		detectedType: "nextjs_ssr",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "server",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "high",
	});

	expect(goServer).toMatchObject({
		detectedType: "go",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "server",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "high",
	});

	expect((await readdir(jekyllRoot)).sort()).toEqual([
		"Gemfile",
		"_config.yml",
	]);
	expect(await readdir(htmlRoot)).toEqual(["index.html"]);
	expect((await readdir(nextServerRoot)).sort()).toEqual([
		"next.config.mjs",
		"package.json",
	]);
	expect(await readdir(goRoot)).toEqual(["go.mod"]);
});

// bcb65267b954ccdb
it("replaces a suggestion with unknown when a competing marker is added and restores it on removal", async () => {
	await writeFile(join(root, "_config.yml"), "title: Site\n");
	const initial = await scanRepository(root);
	expect(initial).toMatchObject({
		detectedType: "jekyll",
		recommendedDeploymentTarget: "aws_static",
		recommendedBuildCommand: "bundle exec jekyll build",
		recommendedPublishDirectory: "_site",
		confidence: "high",
	});

	const competing = join(root, "build.gradle.kts");
	await writeFile(competing, 'plugins { id("java") }\n');
	const conflicted = await scanRepository(root);
	expect(conflicted).toMatchObject({
		detectedType: "unknown",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "server",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});

	await unlink(competing);
	const restored = await scanRepository(root);
	expect(restored).toEqual(initial);
});

it("refuses malformed, oversized, symlinked, and inert sentinel fixtures without side effects and recovers on retry", async () => {
	const manifestPath = join(root, "package.json");
	const configPath = join(root, "next.config.mjs");
	const sentinelConfig =
		'import { writeFileSync } from "node:fs";\nwriteFileSync("SENTINEL", "1");\nexport default { output: "export" };\n';

	// Inert config alone containing a sentinel write must not run or suggest a build.
	await writeFile(configPath, sentinelConfig);
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});
	expect(await readdir(root)).toEqual(["next.config.mjs"]);

	// Malformed manifest with inert config must return unknown without running config.
	await writeFile(manifestPath, "{");
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});

	// Oversized manifest must return unknown.
	await writeFile(
		manifestPath,
		'{"dependencies":{"next":"^15"}}'.padEnd(65537),
	);
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});

	// Outside symlink for config must return unknown.
	await writeFile(manifestPath, '{"dependencies":{"next":"^15"}}');
	await unlink(configPath);
	await writeFile(join(parent, "outside-next.config.mjs"), sentinelConfig);
	await symlink("../outside-next.config.mjs", configPath);
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "unknown",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
	});

	// Replacing symlink with a regular local config recovers cleanly on retry without side effects.
	await unlink(configPath);
	await writeFile(configPath, sentinelConfig);
	expect(await scanRepository(root)).toMatchObject({
		detectedType: "nextjs_static",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "aws_static",
		recommendedBuildCommand: "npm run build",
		recommendedPublishDirectory: "out",
		confidence: "high",
	});
	expect((await readdir(root)).sort()).toEqual([
		"next.config.mjs",
		"package.json",
	]);
});
