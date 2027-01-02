import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import {
	ANGULAR_BUILD_COMMAND,
	ASTRO_CONFIG_FILES,
	ASTRO_SERVER_ADAPTERS,
	ASTRO_SERVER_RECOMMENDATION,
	ASTRO_STATIC_RECOMMENDATION,
	createScanResult,
	HUGO_CONFIG_FILES,
	HUGO_DIRECTORIES,
	HUGO_EXCLUSIVE_CONFIG_FILES,
	HUGO_RECOMMENDATION,
	MANIFEST_FRAMEWORK_RULES,
	NEXT_CONFIG_FILES,
	NEXTJS_SSR_RECOMMENDATION,
	NEXTJS_STATIC_RECOMMENDATION,
	NODE_BUILD_RECOMMENDATION,
	NODE_PLAIN_RECOMMENDATION,
	ROOT_MARKER_RULES,
	type RootMarkerRule,
	type ScanResult,
	STATIC_HTML_RECOMMENDATION,
	SVELTE_SERVER_RECOMMENDATION,
	SVELTE_STATIC_RECOMMENDATION,
	UNSUPPORTED_PROJECT_MARKERS,
	unknownResult,
} from "./repo-recommendations";

export type {
	DetectedProjectType,
	RecommendedBuildType,
	RecommendedDeploymentTarget,
	ScanConfidence,
	ScanResult,
} from "./repo-recommendations";

const manifestLimit = 64 * 1024;
const htmlPrefix = 4096;
const safeRelativePath = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/;
const nextStaticExportPattern =
	/(?:^|[,{])\s*(?:(["'])output\1|output)\s*:\s*(["'])export\2(?:\s+as\s+const)?\s*(?=[,}])/m;
const nextNonExportOutputPattern =
	/(?:^|[,{])\s*(?:(["'])output\1|output)\s*:\s*(["'])(?!export\2)[^"']+\2(?:\s+as\s+const)?\s*(?=[,}])/m;
const astroServerOutputPattern =
	/(?:^|[,{])\s*(?:(["'])output\1|output)\s*:\s*(["'])(?:server|hybrid)\2\s*(?=[,}])/m;

async function entry(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function readPrefix(path: string, limit: number) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		if (!(await file.stat()).isFile())
			throw new Error("Expected a regular file");
		const buffer = Buffer.alloc(limit);
		let offset = 0;
		while (offset < limit) {
			const { bytesRead } = await file.read(
				buffer,
				offset,
				limit - offset,
				offset,
			);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	} finally {
		await file.close();
	}
}

async function verifyReadableRegularFile(path: string) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		return (await file.stat()).isFile();
	} finally {
		await file.close();
	}
}

async function readBoundedUtf8(path: string, limit: number) {
	const stat = await entry(path);
	if (!stat?.isFile() || stat.size > limit) return null;
	const data = await readPrefix(path, limit + 1);
	if (data.length > limit) return null;
	return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string) {
	return Object.hasOwn(record, key);
}

function isManifest(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value) || hasOwn(value, "workspaces")) return false;
	let identified = false;
	if (hasOwn(value, "name")) {
		if (typeof value.name !== "string" || !value.name.trim()) return false;
		identified = true;
	}
	for (const field of ["scripts", "dependencies", "devDependencies"] as const) {
		if (!hasOwn(value, field)) continue;
		const map = value[field];
		if (!isRecord(map)) return false;
		for (const [name, spec] of Object.entries(map)) {
			if (!name.trim() || typeof spec !== "string") return false;
			if (field === "scripts" && !spec.trim()) return false;
			identified = true;
		}
	}
	return identified;
}

function stripJsComments(source: string) {
	let output = "";
	let index = 0;
	let quote: "'" | '"' | "`" | null = null;
	let prevSignificant = "";

	while (index < source.length) {
		const ch = source[index] ?? "";
		const next = source[index + 1] ?? "";

		if (quote) {
			output += ch;
			if (ch === "\\" && index + 1 < source.length) {
				output += next;
				index += 2;
				continue;
			}
			if (ch === quote) quote = null;
			index += 1;
			continue;
		}

		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			output += ch;
			prevSignificant = ch;
			index += 1;
			continue;
		}

		if (ch === "/" && next === "/") {
			index += 2;
			while (index < source.length && source[index] !== "\n") index += 1;
			continue;
		}

		if (ch === "/" && next === "*") {
			index += 2;
			while (
				index + 1 < source.length &&
				!(source[index] === "*" && source[index + 1] === "/")
			) {
				index += 1;
			}
			index = index + 1 < source.length ? index + 2 : source.length;
			output += " ";
			continue;
		}

		if (
			ch === "/" &&
			(prevSignificant === "" || "([=,;:!&|?{\n".includes(prevSignificant))
		) {
			let inClass = false;
			output += ch;
			index += 1;
			while (index < source.length) {
				const rch = source[index] ?? "";
				output += rch;
				if (rch === "\\" && index + 1 < source.length) {
					output += source[index + 1] ?? "";
					index += 2;
					continue;
				}
				if (rch === "[") inClass = true;
				else if (rch === "]") inClass = false;
				else if (rch === "/" && !inClass) {
					index += 1;
					break;
				}
				index += 1;
			}
			prevSignificant = "/";
			continue;
		}

		output += ch;
		if (ch !== " " && ch !== "\t" && ch !== "\r") prevSignificant = ch;
		index += 1;
	}

	return output;
}

function isSafeRelativeSegment(value: string) {
	return (
		value.length > 0 &&
		!value.startsWith("/") &&
		!value.includes("\\") &&
		safeRelativePath.test(value) &&
		!value.split("/").includes("..")
	);
}

async function isRecognisableHtml(htmlPath: string) {
	const prefix = await readPrefix(htmlPath, htmlPrefix);
	let markup = prefix.toString().trimStart();
	while (markup.startsWith("<!--")) {
		const end = markup.indexOf("-->", 4);
		if (end < 0) return false;
		markup = markup.slice(end + 3).trimStart();
	}
	return /^<(?:!doctype\s+html|html|head|body|title|main|div|h1|p)(?:\s[^<>]*)?>/i.test(
		markup,
	);
}

function isConditionalBrace(source: string, braceIndex: number) {
	let i = braceIndex - 1;
	while (i >= 0 && /\s/.test(source[i] ?? "")) i -= 1;
	if (i < 0) return false;

	const ch = source[i] ?? "";
	if (ch === "?" || ch === ":") return true;
	if ((ch === "&" || ch === "|") && source[i - 1] === ch) return true;

	if (ch === ")") {
		let depth = 1;
		i -= 1;
		while (i >= 0 && depth > 0) {
			const c = source[i] ?? "";
			if (c === ")") depth += 1;
			else if (c === "(") depth -= 1;
			i -= 1;
		}
		while (i >= 0 && /\s/.test(source[i] ?? "")) i -= 1;
		const end = i + 1;
		while (i >= 0 && /[a-zA-Z0-9_$]/.test(source[i] ?? "")) i -= 1;
		return source.slice(i + 1, end) === "if";
	}

	const end = i + 1;
	while (i >= 0 && /[a-zA-Z0-9_$]/.test(source[i] ?? "")) i -= 1;
	return source.slice(i + 1, end) === "else";
}

function isUnconditionalStaticExport(stripped: string) {
	if (nextNonExportOutputPattern.test(stripped)) return false;
	const match = nextStaticExportPattern.exec(stripped);
	if (!match || match.index === undefined) return false;

	const keyOffset = match[0].search(/["']?output/);
	const targetIndex = match.index + Math.max(0, keyOffset);

	const braceStack: boolean[] = [];
	let quote: "'" | '"' | "`" | null = null;
	for (let i = 0; i < targetIndex; i += 1) {
		const ch = stripped[i] ?? "";
		if (quote) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") {
			braceStack.push(isConditionalBrace(stripped, i));
		} else if (ch === "}") {
			braceStack.pop();
		}
	}

	return braceStack.length > 0 && braceStack.every((cond) => !cond);
}

async function detectNextJs(root: string): Promise<ScanResult> {
	let configCount = 0;
	let exportConfigFile: string | null = null;

	for (const cfgFile of NEXT_CONFIG_FILES) {
		const cfgPath = join(root, cfgFile);
		const stat = await entry(cfgPath);
		if (!stat) continue;
		const content = await readBoundedUtf8(cfgPath, manifestLimit);
		if (content === null)
			return unknownResult("Unreadable Next.js configuration");
		configCount += 1;
		const stripped = stripJsComments(content);
		if (isUnconditionalStaticExport(stripped)) exportConfigFile = cfgFile;
	}

	if (configCount === 1 && exportConfigFile) {
		return createScanResult(NEXTJS_STATIC_RECOMMENDATION, [
			`${exportConfigFile} has output: 'export'`,
		]);
	}
	return createScanResult(NEXTJS_SSR_RECOMMENDATION);
}

async function detectAstro(
	root: string,
	deps: Record<string, string>,
): Promise<ScanResult> {
	const adapterReasons: string[] = [];
	if (ASTRO_SERVER_ADAPTERS.some((adapter) => hasOwn(deps, adapter))) {
		adapterReasons.push("Found Astro server adapter dependency");
	}

	for (const cfgFile of ASTRO_CONFIG_FILES) {
		const cfgPath = join(root, cfgFile);
		const stat = await entry(cfgPath);
		if (!stat) continue;
		const content = await readBoundedUtf8(cfgPath, manifestLimit);
		if (content === null)
			return unknownResult("Unreadable Astro configuration");
		const stripped = stripJsComments(content);
		const hasServerAdapter = ASTRO_SERVER_ADAPTERS.some((adapter) =>
			stripped.includes(adapter),
		);
		if (hasServerAdapter || astroServerOutputPattern.test(stripped)) {
			adapterReasons.push(`${cfgFile} uses a server adapter`);
		}
	}

	if (adapterReasons.length > 0) {
		return createScanResult(ASTRO_SERVER_RECOMMENDATION, adapterReasons);
	}
	return createScanResult(ASTRO_STATIC_RECOMMENDATION);
}

async function detectAngular(root: string): Promise<ScanResult> {
	const angularPath = join(root, "angular.json");
	const angularStat = await entry(angularPath);
	let workspace: Record<string, unknown> | null = null;

	if (angularStat) {
		const content = await readBoundedUtf8(angularPath, manifestLimit);
		if (content === null)
			return unknownResult("Unreadable Angular configuration");
		const parsed: unknown = JSON.parse(content);
		if (!isRecord(parsed))
			return unknownResult("Invalid Angular configuration");
		workspace = parsed;
	}

	const projects =
		workspace && isRecord(workspace.projects) ? workspace.projects : null;
	const projectNames = projects ? Object.keys(projects) : [];
	const defaultProject =
		workspace && typeof workspace.defaultProject === "string"
			? workspace.defaultProject
			: projectNames.length === 1
				? (projectNames[0] ?? null)
				: null;

	const definition =
		projects && defaultProject && hasOwn(projects, defaultProject)
			? projects[defaultProject]
			: null;
	const architect =
		isRecord(definition) && isRecord(definition.architect)
			? definition.architect
			: isRecord(definition) && isRecord(definition.targets)
				? definition.targets
				: null;
	const buildTarget =
		architect && isRecord(architect.build) ? architect.build : null;

	const baseOptions =
		buildTarget && isRecord(buildTarget.options) ? buildTarget.options : {};
	const configurations =
		buildTarget && isRecord(buildTarget.configurations)
			? buildTarget.configurations
			: null;
	const prodOptions =
		configurations && isRecord(configurations.production)
			? configurations.production
			: {};
	const options: Record<string, unknown> = { ...baseOptions, ...prodOptions };

	const builder =
		buildTarget && typeof buildTarget.builder === "string"
			? buildTarget.builder
			: "";
	const out = options.outputPath;
	let base: string | null = null;
	let browser = "";

	if (typeof out === "string") {
		base = out;
		browser = builder.endsWith(":application") ? "browser" : "";
	} else if (isRecord(out)) {
		base =
			typeof out.base === "string"
				? out.base
				: defaultProject
					? `dist/${defaultProject}`
					: null;
		browser = builder.endsWith(":application")
			? typeof out.browser === "string"
				? out.browser
				: "browser"
			: "";
	} else if (out === undefined) {
		base = defaultProject ? `dist/${defaultProject}` : null;
		browser = builder.endsWith(":application") ? "browser" : "";
	}

	const segmentsValid =
		base !== null &&
		isSafeRelativeSegment(base) &&
		(browser === "" || isSafeRelativeSegment(browser));
	const output = segmentsValid
		? posix.join(base as string, browser).replace(/\/+$/, "")
		: "";
	const isValidStatic =
		Boolean(buildTarget) &&
		segmentsValid &&
		output !== "." &&
		isSafeRelativeSegment(output) &&
		!options.ssr &&
		!options.server;

	return {
		detectedType: "angular",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: isValidStatic ? "aws_static" : "server",
		recommendedBuildCommand: ANGULAR_BUILD_COMMAND,
		recommendedPublishDirectory: isValidStatic ? output : null,
		confidence: "medium",
		signals: ["Found package.json", "Found Angular"],
	};
}

async function detectNodeProject(
	root: string,
	manifest: Record<string, unknown>,
): Promise<ScanResult> {
	const deps: Record<string, string> = Object.create(null);
	for (const field of ["dependencies", "devDependencies"] as const) {
		const map = manifest[field];
		if (!isRecord(map)) continue;
		for (const [name, version] of Object.entries(map)) {
			if (typeof version === "string") deps[name] = version;
		}
	}

	for (const rule of MANIFEST_FRAMEWORK_RULES) {
		const anyMatched =
			!rule.anyOf || rule.anyOf.some((dep) => hasOwn(deps, dep));
		const allMatched =
			!rule.allOf || rule.allOf.every((dep) => hasOwn(deps, dep));
		if (!anyMatched || !allMatched) continue;

		if (rule.kind === "nextjs") return detectNextJs(root);
		if (rule.kind === "astro") return detectAstro(root, deps);
		if (rule.kind === "svelte") {
			return hasOwn(deps, "@sveltejs/adapter-static")
				? createScanResult(SVELTE_STATIC_RECOMMENDATION)
				: createScanResult(SVELTE_SERVER_RECOMMENDATION);
		}
		if (rule.kind === "angular") return detectAngular(root);
		if (rule.recommendation) return createScanResult(rule.recommendation);
	}

	const scripts = isRecord(manifest.scripts) ? manifest.scripts : null;
	const hasBuildScript =
		scripts !== null &&
		typeof scripts.build === "string" &&
		scripts.build.trim().length > 0;
	return hasBuildScript
		? createScanResult(NODE_BUILD_RECOMMENDATION)
		: createScanResult(NODE_PLAIN_RECOMMENDATION);
}

/** Inspect a caller-provided local checkout without loading project code. */
export async function scanRepository(repoPath: string): Promise<ScanResult> {
	if (!repoPath.trim()) return unknownResult("Repository path is empty");
	try {
		const root = resolve(repoPath);
		if (!(await lstat(root)).isDirectory()) {
			return unknownResult("Repository path is not a local directory");
		}

		for (const marker of UNSUPPORTED_PROJECT_MARKERS) {
			if (await entry(join(root, marker))) {
				return unknownResult("Unsupported or multi-project repository marker");
			}
		}

		const matchedRules: Array<{ rule: RootMarkerRule; files: string[] }> = [];
		for (const rule of ROOT_MARKER_RULES) {
			const files: string[] = [];
			for (const file of rule.files) {
				const fullPath = join(root, file);
				const stat = await entry(fullPath);
				if (!stat) continue;
				if (!stat.isFile()) {
					return unknownResult("Project marker is not a regular file");
				}
				files.push(fullPath);
			}
			if (files.length > 0) matchedRules.push({ rule, files });
		}

		// Jekyll repositories routinely include a Gemfile for Bundler.
		const jekyllMatch = matchedRules.find((m) => m.rule.id === "jekyll");
		const rubyIndex = matchedRules.findIndex((m) => m.rule.id === "ruby");
		if (jekyllMatch && rubyIndex >= 0) {
			const rubyMatch = matchedRules[rubyIndex];
			if (rubyMatch) jekyllMatch.files.push(...rubyMatch.files);
			matchedRules.splice(rubyIndex, 1);
		}

		const hugoConfigPaths: string[] = [];
		let hasExclusiveHugoConfig = false;
		for (const file of HUGO_CONFIG_FILES) {
			const fullPath = join(root, file);
			const stat = await entry(fullPath);
			if (!stat) continue;
			if (!stat.isFile()) {
				return unknownResult("Project marker is not a regular file");
			}
			hugoConfigPaths.push(fullPath);
			if ((HUGO_EXCLUSIVE_CONFIG_FILES as readonly string[]).includes(file)) {
				hasExclusiveHugoConfig = true;
			}
		}

		let hasHugoDir = false;
		if (hugoConfigPaths.length > 0) {
			for (const dir of HUGO_DIRECTORIES) {
				const stat = await entry(join(root, dir));
				if (stat?.isDirectory()) {
					hasHugoDir = true;
					break;
				}
			}
		}
		const hugoMatched = hugoConfigPaths.length > 0 && hasHugoDir;

		const manifestPath = join(root, "package.json");
		const htmlPath = join(root, "index.html");
		const pkgStat = await entry(manifestPath);
		const htmlStat = await entry(htmlPath);
		if ((pkgStat && !pkgStat.isFile()) || (htmlStat && !htmlStat.isFile())) {
			return unknownResult("Project entry point is not a regular file");
		}

		if (
			hasExclusiveHugoConfig &&
			!hugoMatched &&
			(matchedRules.length > 0 || pkgStat || htmlStat)
		) {
			return unknownResult("Conflicting project markers found");
		}

		const nonWebCount = matchedRules.length + (hugoMatched ? 1 : 0);
		if (nonWebCount > 1 || (nonWebCount === 1 && (pkgStat || htmlStat))) {
			return unknownResult("Conflicting project markers found");
		}

		if (hugoMatched) {
			for (const filePath of hugoConfigPaths) {
				if (!(await verifyReadableRegularFile(filePath))) {
					return unknownResult("Project marker is unreadable");
				}
			}
			return createScanResult(HUGO_RECOMMENDATION);
		}

		if (matchedRules.length === 1) {
			const match = matchedRules[0];
			if (!match) return unknownResult();
			for (const filePath of match.files) {
				if (!(await verifyReadableRegularFile(filePath))) {
					return unknownResult("Project marker is unreadable");
				}
			}
			return createScanResult(match.rule.recommendation);
		}

		if (pkgStat) {
			const json = await readBoundedUtf8(manifestPath, manifestLimit);
			if (json === null) return unknownResult("Unreadable package.json");
			const parsed: unknown = JSON.parse(json);
			if (!isManifest(parsed)) return unknownResult("Invalid package.json");
			const result = await detectNodeProject(root, parsed);
			if (htmlStat) {
				// Vite uses a root index.html entry point alongside package.json.
				if (
					result.detectedType !== "vite" ||
					!(await isRecognisableHtml(htmlPath))
				) {
					return unknownResult("Conflicting project markers found");
				}
			}
			return result;
		}

		if (htmlStat) {
			return (await isRecognisableHtml(htmlPath))
				? createScanResult(STATIC_HTML_RECOMMENDATION)
				: unknownResult("index.html does not contain recognisable HTML");
		}

		return unknownResult();
	} catch {
		return unknownResult("Repository could not be read safely");
	}
}
