import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRepository } from "@dokploy/server/services/repo-scanner";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "repo-scanner-"));
});
afterEach(async () => {
	await rm(root, { recursive: true });
});

// ccbb952c6b7a4a63
it("retries an HTML scan on an unknown project without saving settings", async () => {
	const html = join(root, "index.html");
	await writeFile(html, "<!DOCTYPE html><h1>Welcome</h1>");
	const first = await scanRepository(root);
	expect(first).toEqual({ detectedType: "static_html" });
	expect(await readdir(root)).toEqual(["index.html"]);
	await unlink(html);
	await writeFile(join(root, "README.md"), "unsupported");
	expect(await scanRepository(root)).toEqual({ detectedType: "unknown" });
	expect(first).toEqual({ detectedType: "static_html" });
	expect(await readdir(root)).toEqual(["README.md"]);
});

// eaa33ad494183ab8
it("scans private package fixtures without executing scripts or exposing metadata", async () => {
	const manifest = JSON.stringify({
		name: "private-fixture",
		private: true,
		scripts: { build: "touch EXECUTED", postinstall: "touch EXECUTED" },
	});
	const file = join(root, "package.json");
	await writeFile(file, manifest);
	const results = await Promise.all([
		scanRepository(root),
		scanRepository(root),
	]);
	expect(results).toEqual([
		{ detectedType: "node_app" },
		{ detectedType: "node_app" },
	]);
	expect(await readFile(file, "utf8")).toBe(manifest);
	expect(await readdir(root)).toEqual(["package.json"]);
	await writeFile(file, "{");
	expect(await scanRepository(root)).toEqual({ detectedType: "unknown" });
});
