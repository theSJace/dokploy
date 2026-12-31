import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { quote } from "shell-quote";
import type { SFTPWrapper } from "ssh2";

// Docker receives a generated recipe, never a repository Dockerfile. No host
// mounts, AWS environment, SSH forwarding or Docker socket enter the build.
export function staticRecipe(command: string, directory: string) {
	// Removing "./" can expose an absolute Docker path, including "/" itself.
	const relative = directory.trim().replace(/^\.\//, "");
	if (path.posix.isAbsolute(relative))
		throw new Error("Publish directory must be relative");
	const output = relative.replace(/\/$/, "") || ".";
	if (
		!/^[\w./-]+$/.test(output) ||
		output.startsWith("-") ||
		output.split("/").includes("..")
	) {
		throw new Error("Publish directory must be inside the project");
	}
	const source = path.posix.resolve("/workspace", output);
	if (source === "/workspace" && command.trim())
		throw new Error("Choose a dedicated output directory for builds");
	const build = command.trim();
	const ruby = /^bundle\s/.test(build);
	const hugo = /^hugo\s/.test(build);
	const image = ruby
		? process.env.DOKPLOY_STATIC_RUBY_IMAGE
		: process.env.DOKPLOY_STATIC_NODE_IMAGE;
	if (image && !/^[a-z0-9][a-z0-9._:/@-]*$/i.test(image))
		throw new Error("Invalid static builder image");
	const lines = [
		"# syntax=docker/dockerfile:1.19",
		"FROM " +
			(image ?? (ruby ? "ruby:3.3-bookworm" : "node:22-bookworm-slim")) +
			" AS builder",
		...(hugo
			? [
					"RUN apt-get update && apt-get install -y --no-install-recommends hugo",
				]
			: []),
		"WORKDIR /workspace",
		"COPY --exclude=.git --exclude=.gitignore --exclude=.github --exclude=.gitattributes --exclude=.editorconfig --exclude=.dockerignore --exclude=README* --exclude=LICENSE* --exclude=CNAME --exclude=.env* --exclude=.npmrc --exclude=*.pem --exclude=*.key --exclude=node_modules --chown=1000:1000 . .",
		"RUN chown 1000:1000 /workspace",
		"USER 1000:1000",
		"ENV HOME=/tmp",
	];
	if (build) {
		if (ruby)
			lines.push(
				"ENV BUNDLE_PATH=/tmp/bundle",
				"RUN --network=none bundle install --local",
			);
		else if (!hugo) {
			lines.push(
				"RUN --network=none if [ -f package.json ]; then npm install --offline --include=dev --ignore-scripts; fi",
				"RUN --network=none if [ -f package.json ]; then npm rebuild; fi",
			);
		}
		lines.push(
			`RUN --network=none ${JSON.stringify(["/bin/sh", "-ec", build])}`,
		);
	}
	// Reject output symlinks including any symlink in the publish path.
	lines.push(
		'RUN --network=none test "$(realpath ' +
			output +
			')" = ' +
			source +
			" && test -d " +
			output +
			' && test -z "$(find ' +
			output +
			' ! -type d ! -type f -print -quit)"',
		"FROM scratch",
		`COPY --from=builder ${source}/ /`,
	);
	return `${lines.join("\n")}\n`;
}

export async function downloadOutput(
	sftp: SFTPWrapper,
	remote: string,
	local: string,
) {
	const entries = await new Promise<import("ssh2").FileEntryWithStats[]>(
		(resolve, reject) =>
			sftp.readdir(remote, (err, files) =>
				err ? reject(err) : resolve(files),
			),
	);
	for (const { filename, attrs } of entries) {
		if (
			filename === "." ||
			filename === ".." ||
			!filename ||
			filename.includes("/")
		)
			throw new Error("Invalid artifact path");
		const from = path.posix.join(remote, filename);
		const to = path.join(local, filename);
		if (attrs.isDirectory()) {
			await mkdir(to);
			await downloadOutput(sftp, from, to);
		} else if (attrs.isFile()) {
			await new Promise<void>((resolve, reject) =>
				sftp.fastGet(from, to, (err) => (err ? reject(err) : resolve())),
			);
		} else throw new Error("Unsupported remote artifact");
	}
}

export async function withStaticOutput(options: {
	code: string;
	root: string;
	command: string;
	directory: string;
	log: string;
	run: (cmd: string) => Promise<unknown>;
	download?: (remote: string, local: string) => Promise<void>;
	publish: (local: string) => Promise<void>;
}) {
	const { code, root, run, download, publish } = options;
	const recipe = staticRecipe(options.command, options.directory);
	const local = await mkdtemp(path.join(tmpdir(), "dokploy-static-"));
	const target = download ? `/tmp/dokploy-static-${randomUUID()}` : local;
	try {
		const cmd = [
			"set -eu",
			"umask 077",
			...(download ? [`mkdir ${quote([target])}`] : []),
			`root=$(realpath ${quote([root])})`,
			`src=$(realpath ${quote([code])})`,
			'case "$src/" in "$root/"*) ;; *) exit 1 ;; esac',
			"printf %s " +
				quote([Buffer.from(recipe).toString("base64")]) +
				" | base64 -d | DOCKER_BUILDKIT=1 docker build -f - --output " +
				quote([`type=local,dest=${target}`]) +
				' "$src" >> ' +
				quote([options.log]) +
				" 2>&1",
		].join("\n");
		await run(cmd);
		if (download) await download(target, local);
		await publish(local);
	} finally {
		await rm(local, { recursive: true, force: true });
		if (download) await run(`rm -rf -- ${quote([target])}`);
	}
}
