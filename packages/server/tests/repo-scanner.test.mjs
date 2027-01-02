import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Node's native TS loader requires explicit extensions, while @dokploy/server uses bundler-style extensionless relative imports.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			context.parentURL?.startsWith("file:") &&
			(specifier.startsWith("./") || specifier.startsWith("../")) &&
			!/\.[a-z]+$/i.test(specifier)
		) {
			const candidate = join(
				dirname(fileURLToPath(context.parentURL)),
				`${specifier}.ts`,
			);
			if (existsSync(candidate)) {
				return nextResolve(pathToFileURL(candidate).href, context);
			}
		}
		return nextResolve(specifier, context);
	},
});

const { scanRepository } = await import("../src/services/repo-scanner.ts");

async function fixture(t, files, dirs = []) {
	const parent = await mkdtemp(join(tmpdir(), "repo-scan-"));
	t.after(() => rm(parent, { recursive: true }));
	const root = join(parent, "repo");
	await mkdir(root);
	for (const dir of dirs) await mkdir(join(root, dir), { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), content);
	}
	return root;
}

const manifest = '{"name":"demo"}';
const html = "<html><body>Demo</body></html>";

const supportedCases = [
	[
		"Docker Compose (compose.yml)",
		{ "compose.yml": "services:\n  web:\n    image: nginx\n" },
		[],
		{
			detectedType: "compose",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Docker Compose (docker-compose.yaml)",
		{ "docker-compose.yaml": "services:\n  app:\n    build: .\n" },
		[],
		{
			detectedType: "compose",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Dockerfile",
		{ Dockerfile: "FROM node:22-alpine\n" },
		[],
		{
			detectedType: "docker",
			recommendedBuildType: "dockerfile",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Python (pyproject.toml + requirements.txt)",
		{
			"pyproject.toml": '[project]\nname = "demo"\n',
			"requirements.txt": "fastapi==0.115.0\n",
		},
		[],
		{
			detectedType: "python",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Go module",
		{ "go.mod": "module example.com/demo\n\ngo 1.24\n" },
		[],
		{
			detectedType: "go",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Jekyll with Gemfile",
		{
			"_config.yml": "title: Docs\n",
			Gemfile: 'source "https://rubygems.org"\ngem "jekyll"\n',
		},
		[],
		{
			detectedType: "jekyll",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "bundle exec jekyll build",
			recommendedPublishDirectory: "_site",
			confidence: "high",
		},
	],
	[
		"Jekyll (_config.yaml only)",
		{ "_config.yaml": "title: Blog\n" },
		[],
		{
			detectedType: "jekyll",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "bundle exec jekyll build",
			recommendedPublishDirectory: "_site",
			confidence: "high",
		},
	],
	[
		"Ruby (Gemfile only)",
		{ Gemfile: 'source "https://rubygems.org"\ngem "rails"\n' },
		[],
		{
			detectedType: "ruby",
			recommendedBuildType: "railpack",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Java (Gradle Kotlin DSL)",
		{ "build.gradle.kts": 'plugins { id("java") }\n' },
		[],
		{
			detectedType: "java",
			recommendedBuildType: "paketo_buildpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Java (Maven pom.xml)",
		{ "pom.xml": "<project></project>" },
		[],
		{
			detectedType: "java",
			recommendedBuildType: "paketo_buildpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"PHP (composer.json)",
		{ "composer.json": '{"name":"demo/app"}' },
		[],
		{
			detectedType: "php",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Hugo static site",
		{ "hugo.toml": 'title = "Docs"\n' },
		["content"],
		{
			detectedType: "hugo",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "hugo --minify",
			recommendedPublishDirectory: "public",
			confidence: "high",
		},
	],
	[
		"Static HTML",
		{ "index.html": html },
		[],
		{
			detectedType: "static_html",
			recommendedBuildType: "static",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: ".",
			confidence: "high",
		},
	],
	[
		"Static HTML with leading comment",
		{ "index.html": "<!-- SPDX -->\n<html>" },
		[],
		{
			detectedType: "static_html",
			recommendedBuildType: "static",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: ".",
			confidence: "high",
		},
	],
	[
		"Static HTML with BOM and uppercase tag",
		{ "index.html": "\uFEFF  <HTML lang='en'>" },
		[],
		{
			detectedType: "static_html",
			recommendedBuildType: "static",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: ".",
			confidence: "high",
		},
	],
	[
		"Static HTML large page",
		{ "index.html": html.padEnd(100000) },
		[],
		{
			detectedType: "static_html",
			recommendedBuildType: "static",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: ".",
			confidence: "high",
		},
	],
	[
		"Next.js static export (next.config.mjs)",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.mjs": "export default {\n  output: 'export',\n};\n",
		},
		[],
		{
			detectedType: "nextjs_static",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "out",
			confidence: "high",
		},
	],
	[
		"Next.js static export (next.config.ts as const)",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.ts":
				'const cfg = { output: "export" as const };\nexport default cfg;\n',
		},
		[],
		{
			detectedType: "nextjs_static",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "out",
			confidence: "high",
		},
	],
	[
		"Next.js static export with unrelated property ternary",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.ts":
				'const cfg: Record<string, unknown> = { output: "export" as const, basePath: process.env.BASE ? "/docs" : "" };\nexport default cfg;\n',
		},
		[],
		{
			detectedType: "nextjs_static",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "out",
			confidence: "high",
		},
	],
	[
		"Next.js SSR without config",
		{ "package.json": '{"name":"web","dependencies":{"next":"^15"}}' },
		[],
		{
			detectedType: "nextjs_ssr",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Next.js SSR with standalone output and commented export",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.mjs":
				"/*\noutput: 'export',\n*/\n// output: 'export',\nexport default { output: 'standalone' };\n",
		},
		[],
		{
			detectedType: "nextjs_ssr",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Next.js SSR with conditional export vs standalone",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.mjs":
				"export default process.env.STATIC ? { output: 'export' } : { output: 'standalone' };\n",
		},
		[],
		{
			detectedType: "nextjs_ssr",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Next.js SSR with conditional export fallback to empty object",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.mjs":
				"export default process.env.STATIC ? { output: 'export' } : {};\n",
		},
		[],
		{
			detectedType: "nextjs_ssr",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Next.js SSR with conditional export inside if branch",
		{
			"package.json": '{"name":"web","dependencies":{"next":"^15"}}',
			"next.config.mjs":
				"let cfg = {};\nif (process.env.STATIC) { cfg = { output: 'export' }; }\nexport default cfg;\n",
		},
		[],
		{
			detectedType: "nextjs_ssr",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"Create React App",
		{ "package.json": '{"dependencies":{"react-scripts":"5.0.1"}}' },
		[],
		{
			detectedType: "create_react_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "build",
			confidence: "high",
		},
	],
	[
		"Gatsby",
		{ "package.json": '{"dependencies":{"gatsby":"^5"}}' },
		[],
		{
			detectedType: "gatsby",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "public",
			confidence: "high",
		},
	],
	[
		"Astro static (with vite devDependency)",
		{
			"package.json":
				'{"dependencies":{"astro":"^5"},"devDependencies":{"vite":"^6"}}',
			"astro.config.mjs": "export default { site: 'https://example.com' };\n",
		},
		[],
		{
			detectedType: "astro",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
		},
	],
	[
		"Astro server (adapter in config)",
		{
			"package.json": '{"dependencies":{"astro":"^5"}}',
			"astro.config.mjs":
				"import node from '@astrojs/node';\nexport default { output: 'server', adapter: node({ mode: 'standalone' }) };\n",
		},
		[],
		{
			detectedType: "astro",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: null,
			confidence: "high",
		},
	],
	[
		"SvelteKit static",
		{
			"package.json":
				'{"devDependencies":{"@sveltejs/kit":"^2","@sveltejs/adapter-static":"^3","vite":"^6"}}',
		},
		[],
		{
			detectedType: "svelte",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "build",
			confidence: "high",
		},
	],
	[
		"SvelteKit server",
		{
			"package.json": '{"devDependencies":{"@sveltejs/kit":"^2","vite":"^6"}}',
		},
		[],
		{
			detectedType: "svelte",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: null,
			confidence: "medium",
		},
	],
	[
		"Nuxt.js",
		{ "package.json": '{"dependencies":{"nuxt":"^3"}}' },
		[],
		{
			detectedType: "nuxtjs",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "medium",
		},
	],
	[
		"Angular static (:application builder)",
		{
			"package.json": '{"dependencies":{"@angular/core":"^19"}}',
			"angular.json": JSON.stringify({
				projects: {
					web: {
						architect: {
							build: {
								builder: "@angular-devkit/build-angular:application",
								options: { outputPath: "dist/web" },
							},
						},
					},
				},
			}),
		},
		[],
		{
			detectedType: "angular",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build -- --configuration production",
			recommendedPublishDirectory: "dist/web/browser",
			confidence: "medium",
		},
	],
	[
		"Angular static (targets.build with :application builder)",
		{
			"package.json": '{"dependencies":{"@angular/core":"^19"}}',
			"angular.json": JSON.stringify({
				projects: {
					web: {
						targets: {
							build: {
								builder: "@angular-devkit/build-angular:application",
								options: { outputPath: "dist/web" },
							},
						},
					},
				},
			}),
		},
		[],
		{
			detectedType: "angular",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build -- --configuration production",
			recommendedPublishDirectory: "dist/web/browser",
			confidence: "medium",
		},
	],
	[
		"Angular server (SSR enabled)",
		{
			"package.json": '{"dependencies":{"@angular/core":"^19"}}',
			"angular.json": JSON.stringify({
				projects: {
					web: {
						architect: {
							build: {
								builder: "@angular-devkit/build-angular:application",
								options: { outputPath: "dist/web", ssr: true },
							},
						},
					},
				},
			}),
		},
		[],
		{
			detectedType: "angular",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build -- --configuration production",
			recommendedPublishDirectory: null,
			confidence: "medium",
		},
	],
	[
		"Angular server (path traversal outputPath rejected)",
		{
			"package.json": '{"dependencies":{"@angular/core":"^19"}}',
			"angular.json": JSON.stringify({
				projects: {
					web: {
						architect: {
							build: {
								builder: "@angular-devkit/build-angular:application",
								options: {
									outputPath: { base: "dist/web", browser: "../../etc" },
								},
							},
						},
					},
				},
			}),
		},
		[],
		{
			detectedType: "angular",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build -- --configuration production",
			recommendedPublishDirectory: null,
			confidence: "medium",
		},
	],
	[
		"Vue CLI",
		{
			"package.json":
				'{"dependencies":{"vue":"^3"},"devDependencies":{"@vue/cli-service":"^5"}}',
		},
		[],
		{
			detectedType: "vue",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
		},
	],
	[
		"Vite (formatted package)",
		{ "package.json": '\n{ "dependencies": { "vite": "^6" } }\n' },
		[],
		{
			detectedType: "vite",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
		},
	],
	[
		"Vite with root index.html",
		{
			"package.json": '{"name":"vite-app","devDependencies":{"vite":"^6"}}',
			"index.html": html,
		},
		[],
		{
			detectedType: "vite",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
		},
	],
	[
		"Node app with build script",
		{ "package.json": '{"name":"api","scripts":{"build":"tsc"}}' },
		[],
		{
			detectedType: "node_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: null,
			confidence: "low",
		},
	],
	[
		"Node app 64 KiB manifest",
		{ "package.json": manifest.padEnd(65536) },
		[],
		{
			detectedType: "node_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "low",
		},
	],
	[
		"Node app with blank dependency version spec",
		{ "package.json": '{"name":"demo","dependencies":{"express":""}}' },
		[],
		{
			detectedType: "node_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "low",
		},
	],
];

for (const [label, files, dirs, expected] of supportedCases) {
	test(`detects ${label}`, async (t) => {
		const root = await fixture(t, files, dirs);
		const first = await scanRepository(root);
		const second = await scanRepository(root);
		assert.deepEqual(first, second);
		assert.equal(first.detectedType, expected.detectedType);
		assert.equal(first.recommendedBuildType, expected.recommendedBuildType);
		assert.equal(
			first.recommendedDeploymentTarget,
			expected.recommendedDeploymentTarget,
		);
		assert.equal(
			first.recommendedBuildCommand,
			expected.recommendedBuildCommand,
		);
		assert.equal(
			first.recommendedPublishDirectory,
			expected.recommendedPublishDirectory,
		);
		assert.equal(first.confidence, expected.confidence);
		assert.ok(Array.isArray(first.signals) && first.signals.length > 0);
		// Mutating one caller's result must not affect subsequent scans.
		first.signals.push("mutated");
		const third = await scanRepository(root);
		assert.deepEqual(third, second);
	});
}

const unknownCases = [
	["empty directory", {}],
	["unsupported Rust project", { "Cargo.toml": '[package]\nname = "demo"\n' }],
	[
		"pnpm workspace marker",
		{ "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
	],
	[
		"incomplete Hugo config without content dir",
		{ "hugo.toml": 'title = "x"\n' },
	],
	["mixed Go and HTML", { "go.mod": "module demo", "index.html": html }],
	[
		"mixed Docker and Node",
		{ Dockerfile: "FROM node:22", "package.json": manifest },
	],
	[
		"mixed Compose and Dockerfile",
		{ "compose.yml": "services: {}", Dockerfile: "FROM node:22" },
	],
	[
		"mixed Jekyll and Go",
		{ "_config.yml": "title: Docs", "go.mod": "module demo" },
	],
	[
		"Gradle Kotlin DSL with Node metadata",
		{ "build.gradle.kts": "plugins {}", "package.json": manifest },
	],
	[
		"Gradle Kotlin DSL with HTML",
		{ "build.gradle.kts": "plugins {}", "index.html": html },
	],
	["ambiguous entry points", { "package.json": manifest, "index.html": html }],
	[
		"Next.js with root index.html",
		{
			"package.json": '{"dependencies":{"next":"^15"}}',
			"index.html": html,
		},
	],
	[
		"Vite with non-HTML index.html",
		{
			"package.json": '{"devDependencies":{"vite":"^6"}}',
			"index.html": "not a site",
		},
	],
	["invalid JSON", { "package.json": "{" }],
	["empty manifest", { "package.json": "" }],
	["array manifest", { "package.json": "[]" }],
	["missing metadata", { "package.json": "{}" }],
	["malformed scripts", { "package.json": '{"scripts":{"build":1}}' }],
	["blank script value", { "package.json": '{"scripts":{"build":"   "}}' }],
	[
		"workspace root",
		{ "package.json": '{"name":"demo","workspaces":["apps/*"]}' },
	],
	["oversized manifest", { "package.json": manifest.padEnd(65537) }],
	[
		"malformed angular.json",
		{
			"package.json": '{"dependencies":{"@angular/core":"^19"}}',
			"angular.json": "{",
		},
	],
	[
		"oversized next.config.mjs",
		{
			"package.json": '{"dependencies":{"next":"^15"}}',
			"next.config.mjs": "export default { output: 'export' };".padEnd(65537),
		},
	],
	["plain text", { "index.html": "not a site" }],
	["incomplete tag", { "index.html": "<html " }],
	["markup beyond prefix", { "index.html": " ".repeat(4096) + html }],
	["empty HTML", { "index.html": "" }],
];

for (const [label, files] of unknownCases) {
	test(`returns unknown for ${label}`, async (t) => {
		const root = await fixture(t, files);
		const result = await scanRepository(root);
		assert.equal(result.detectedType, "unknown");
		assert.equal(result.recommendedBuildType, "nixpacks");
		assert.equal(result.recommendedDeploymentTarget, "server");
		assert.equal(result.recommendedBuildCommand, null);
		assert.equal(result.recommendedPublishDirectory, null);
		assert.equal(result.confidence, "low");
		assert.ok(result.signals.length > 0);
	});
}

for (const [name, content, extraFiles = {}] of [
	["index.html", html],
	["package.json", manifest],
	["Dockerfile", "FROM alpine\n"],
	["_config.yml", "title: Secret\n"],
	[
		"next.config.mjs",
		"export default { output: 'export' };\n",
		{ "package.json": '{"dependencies":{"next":"^15"}}' },
	],
	[
		"angular.json",
		'{"projects":{"web":{"architect":{"build":{"options":{"outputPath":"dist/web"}}}}}}',
		{ "package.json": '{"dependencies":{"@angular/core":"^19"}}' },
	],
]) {
	test(`rejects outside symlink for ${name}`, async (t) => {
		const root = await fixture(t, extraFiles);
		await writeFile(join(root, "..", "outside"), content);
		await symlink("../outside", join(root, name));
		const result = await scanRepository(root);
		assert.equal(result.detectedType, "unknown");
		assert.equal(result.recommendedBuildCommand, null);
		assert.equal(result.recommendedPublishDirectory, null);
	});
}

test("rejects a linked checkout and non-regular entry points", async (t) => {
	const root = await fixture(t, { "index.html": html });
	const link = join(root, "..", "link");
	await symlink(root, link);
	const linkedResult = await scanRepository(link);
	assert.equal(linkedResult.detectedType, "unknown");
	assert.equal(linkedResult.recommendedBuildCommand, null);
	assert.equal(linkedResult.recommendedPublishDirectory, null);

	await mkdir(join(root, "package.json"));
	const dirEntryResult = await scanRepository(root);
	assert.equal(dirEntryResult.detectedType, "unknown");
	assert.equal(dirEntryResult.recommendedBuildCommand, null);
	assert.equal(dirEntryResult.recommendedPublishDirectory, null);
});
