import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";

export type DetectedProjectType = "static_html" | "node_app" | "unknown";
export interface ScanResult {
	detectedType: DetectedProjectType;
}

const manifestLimit = 64 * 1024;
const htmlPrefix = 4096;

// Probe fixed names only. A conflicting project marker rules out a single type.
const otherProjects = [
	"Dockerfile",
	"compose.yml",
	"compose.yaml",
	"docker-compose.yml",
	"docker-compose.yaml",
	"pyproject.toml",
	"requirements.txt",
	"go.mod",
	"Gemfile",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"composer.json",
	"Cargo.toml",
	"pnpm-workspace.yaml",
];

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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isManifest(value: unknown) {
	if (!isRecord(value) || "workspaces" in value) return false;
	let identified = false;
	if ("name" in value) {
		if (typeof value.name !== "string" || !value.name.trim()) return false;
		identified = true;
	}
	for (const field of ["scripts", "dependencies", "devDependencies"]) {
		if (!(field in value)) continue;
		const map = value[field];
		if (!isRecord(map)) return false;
		for (const [name, spec] of Object.entries(map)) {
			if (!name.trim() || typeof spec !== "string" || !spec.trim())
				return false;
			identified = true;
		}
	}
	return identified;
}

/** Inspect a caller-provided local checkout without loading project code. */
export async function scanRepository(repoPath: string): Promise<ScanResult> {
	const unknown: ScanResult = { detectedType: "unknown" };
	if (!repoPath.trim()) return unknown;
	try {
		const root = resolve(repoPath);
		if (!(await lstat(root)).isDirectory()) return unknown;
		const manifest = join(root, "package.json");
		const html = join(root, "index.html");
		const pkg = await entry(manifest);
		const page = await entry(html);
		if (pkg && page) return unknown;
		if (!pkg?.isFile() && !page?.isFile()) return unknown;
		for (const marker of otherProjects) {
			if (await entry(join(root, marker))) return unknown;
		}
		if (pkg) {
			if (pkg.size > manifestLimit) return unknown;
			const data = await readPrefix(manifest, manifestLimit + 1);
			if (data.length > manifestLimit) return unknown;
			const json = new TextDecoder("utf-8", { fatal: true }).decode(data);
			return isManifest(JSON.parse(json))
				? { detectedType: "node_app" }
				: unknown;
		}
		const prefix = await readPrefix(html, htmlPrefix);
		let markup = prefix.toString().trimStart();
		while (markup.startsWith("<!--")) {
			const end = markup.indexOf("-->", 4);
			if (end < 0) return unknown;
			markup = markup.slice(end + 3).trimStart();
		}
		return /^<(?:!doctype\s+html|html|head|body|title|main|div|h1|p)(?:\s[^<>]*)?>/i.test(
			markup,
		)
			? { detectedType: "static_html" }
			: unknown;
	} catch {
		return unknown;
	}
}
