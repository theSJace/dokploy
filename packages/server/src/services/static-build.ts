import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { quote } from "shell-quote";
import type { SFTPWrapper } from "ssh2";

// A Gemfile is executable Ruby. Only send literal package names and version
// requirements to the networked resolver, never project code or registry URLs.
const gemManifest = String.raw`require "json"
if File.file?("/src/Gemfile.lock")
  File.write("versions", File.read("/src/Gemfile.lock").scan(/^    ([\w.-]+) \(([\w.-]+)\)$/).map { |n,v| "#{n}-#{v}" }.join("\n"))
else
  File.open("Gemfile", "w") do |out|
    out.puts 'source "https://rubygems.org"'
    File.foreach("/src/Gemfile") do |line|
      match = line.match(/^\s*gem\s*\(?\s*['"]([\w.-]+)['"]((?:\s*,\s*['"][0-9.<>=~! A-Za-z_-]+['"])*)/)
      next unless match
      args = [match[1]] + match[2].scan(/['"]([^'"]+)['"]/).flatten
      out.puts "gem " + args.map(&:dump).join(", ")
    end
  end
end`;
const fetchGems = String.raw`require "net/http"
versions = File.file?("versions") ? File.readlines("versions", chomp: true) : File.read("Gemfile.lock").scan(/^    ([\w.-]+) \(([\w.-]+)\)$/).map { |n,v| "#{n}-#{v}" }
Dir.mkdir("cache")
Net::HTTP.start("rubygems.org", 443, use_ssl: true) do |http|
  versions.uniq.each do |name|
    raise "Invalid gem name" unless name.match?(/\A[\w.-]+\z/)
    response = http.get("/gems/#{name}.gem")
    response.value
    File.binwrite("cache/#{name}.gem", response.body)
  end
end`;

// Docker receives a generated recipe, never a repository Dockerfile. No host
// mounts, AWS environment, SSH forwarding or Docker socket enter the build.
export function staticRecipe(
	command: string,
	directory: string,
	envNames: string[] = [],
) {
	for (const name of envNames) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
			throw new Error(
				`Invalid static build environment variable name: ${name}`,
			);
	}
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
	const hugo = /^hugo(?:\s|$)/.test(build);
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
		"RUN chown 1000:1000 /workspace",
		"USER 1000:1000",
		"ENV HOME=/tmp",
	];
	if (build && !hugo && !image) {
		lines.push("WORKDIR /tmp/deps");
		if (ruby) {
			lines.push(
				`RUN --network=none --mount=type=bind,target=/src ${JSON.stringify(["ruby", "-e", gemManifest])}`,
				"RUN if [ -f Gemfile ]; then bundle lock; fi",
				`RUN ${JSON.stringify(["ruby", "-e", fetchGems])}`,
			);
		} else {
			lines.push(
				"RUN --network=none --mount=type=bind,target=/src if [ -f /src/package.json ]; then cp /src/package.json .; if [ -f /src/package-lock.json ]; then cp /src/package-lock.json .; fi; fi",
				"RUN if [ -f package.json ]; then npm install --include=dev --ignore-scripts --no-audit --no-fund; fi",
			);
		}
		lines.push("WORKDIR /workspace");
	}
	lines.push(
		"COPY --exclude=.git --exclude=.gitignore --exclude=.github --exclude=.gitattributes --exclude=.editorconfig --exclude=.dockerignore --exclude=README* --exclude=LICENSE* --exclude=CNAME --exclude=.env* --exclude=.npmrc --exclude=*.pem --exclude=*.key --exclude=node_modules --chown=1000:1000 . .",
	);
	if (build) {
		if (ruby)
			lines.push(
				"ENV BUNDLE_PATH=/tmp/bundle",
				...(!image
					? [
							"RUN --network=none mkdir -p vendor/cache && cp /tmp/deps/cache/*.gem vendor/cache/",
						]
					: []),
				"RUN --network=none bundle install --local",
			);
		else if (!hugo) {
			lines.push(
				image
					? "RUN --network=none if [ -f package.json ]; then npm install --offline --include=dev --ignore-scripts; fi"
					: "RUN --network=none if [ -d /tmp/deps/node_modules ]; then mv /tmp/deps/node_modules .; fi",
				"RUN --network=none if [ -f package.json ]; then npm rebuild; fi",
				// Keep dotenv syntax and framework precedence. Never source project
				// files in the shell or expose private settings to install scripts.
				"RUN --network=none --mount=type=bind,target=/src if [ -f /src/.env.production ] && [ ! -L /src/.env.production ]; then set -C; awk '/^[[:space:]]*(export[[:space:]]+)?(VITE_|REACT_APP_)[[:alnum:]_.-]+[[:space:]]*=/' /src/.env.production > .env.production; fi",
			);
		}
		// BuildKit excludes secret values from the cache key, so the build step
		// must differ per deployment without containing any value or its hash.
		const secrets = envNames.map(
			(name, i) =>
				`--mount=type=secret,id=DOKPLOY_BUILD_ENV_${i},env=${name},required=true`,
		);
		lines.push(
			`RUN --network=none ${secrets.length ? secrets.join(" ") + " " : ""}${JSON.stringify(
				[
					"/bin/sh",
					"-ec",
					envNames.length ? `: ${randomUUID()}\n${build}` : build,
				],
			)}`,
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
	env?: Record<string, string>;
}) {
	const { code, root, run, download, publish } = options;
	const entries = Object.entries(options.env ?? {});
	const recipe = staticRecipe(
		options.command,
		options.directory,
		entries.map(([name]) => name),
	);
	const local = await mkdtemp(path.join(tmpdir(), "dokploy-static-"));
	const target = download ? `/tmp/dokploy-static-${randomUUID()}` : local;
	const assignments = entries
		.map(([, value], i) => `DOKPLOY_BUILD_ENV_${i}=${quote([value])}`)
		.join(" ");
	const secrets = entries
		.map(
			(_, i) => `--secret id=DOKPLOY_BUILD_ENV_${i},env=DOKPLOY_BUILD_ENV_${i}`,
		)
		.join(" ");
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
				" | base64 -d | " +
				(assignments ? assignments + " " : "") +
				"DOCKER_BUILDKIT=1 docker build" +
				(secrets ? " " + secrets : "") +
				" -f - --output " +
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
