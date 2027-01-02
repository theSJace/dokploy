// node --experimental-strip-types packages/server/tests/aws-static.test.mjs
// Exercise production modules with in-memory AWS, tRPC and DB boundaries.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const calls = [];
let stackOwner = "site-abc123";
let stackStatus;
const failures = new Map();
const uploadConditions = new Map();
let missingStack = false;
let deletedStack;
let missingOutputs = false;
let collision = false;
const uploaded = [];
const objects = new Map();
let staleAsset = false;
let assetTags = [];

let headCount = 0;
let peakHeads = 0;
let conflict = false;
let templates;
let inFlight = 0;
let peak = 0;
const site = {
	awsDeploymentId: "site-abc123",
	applicationId: "site",
	awsSecretAccessKey: "dummy",
	awsAccessKeyId: "dummy-id",
	s3BucketName: "bucket",
	status: "active",
};
let deny = false;
let failUpload = false;
let rolledBack = true;
const procedure = { input: () => ({ query: (f) => f, mutation: (f) => f }) };
class Client {
	async send(command) {
		const name = command.constructor.name;
		calls.push(name);
		if (name === "ChangeResourceRecordSetsCommand" && failures.has(name)) {
			assert.equal(site.route53HostedZoneId, command.input.HostedZoneId);
			conflict = true; // AWS applied the record, but its reply never reached the client.
		}
		if (failures.has(name)) throw failures.get(name);
		if (name === "CreateInvalidationCommand")
			return { Invalidation: { Id: "invalidation-1" } };
		if (
			name === "DescribeStacksCommand" &&
			deletedStack &&
			command.input.StackName === "unique-id"
		)
			return { Stacks: [deletedStack] };
		if (name === "DescribeStacksCommand" && missingStack)
			throw Object.assign(Error("Stack does not exist"), {
				name: "ValidationError",
			});
		if (name === "DescribeStacksCommand")
			return {
				Stacks: [
					{
						StackStatus:
							stackStatus ??
							(rolledBack ? "ROLLBACK_COMPLETE" : "CREATE_COMPLETE"),
						Tags: [{ Key: "DokployDeployment", Value: stackOwner }],
						StackId: deletedStack ? "replacement-id" : "unique-id",
						StackName: site.cfStackName,
						Outputs: missingOutputs
							? []
							: [
									{
										OutputKey: "BucketName",
										OutputValue: templates.bucketName,
									},
									{ OutputKey: "DistributionId", OutputValue: "cdn" },
									{
										OutputKey: "CloudFrontDomain",
										OutputValue: "cdn.example.org",
									},
								],
					},
				],
			};
		if (name === "DeleteStackCommand")
			assert.equal(command.input.StackName, "unique-id");
		if (name === "UpdateStackCommand" && stackStatus)
			throw Object.assign(Error("No updates are to be performed"), {
				name: "ValidationError",
			});
		if (name === "CreateStackCommand") {
			if (deletedStack) {
				assert.equal(site.cfStackId, null);
				missingStack = false;
				return { StackId: "replacement-id" };
			}
			if (["CREATE_FAILED", "ROLLBACK_FAILED"].includes(stackStatus))
				stackStatus = "CREATE_COMPLETE";
			rolledBack = false;
			return { StackId: "unique-id" };
		}
		if (name === "ListHostedZonesCommand")
			return command.input.Marker
				? { HostedZones: [{ Name: "example.org.", Id: "zone" }] }
				: { NextMarker: "page2" };
		if (name === "ListResourceRecordSetsCommand")
			return {
				ResourceRecordSets: conflict
					? [
							{
								Name: "site.example.org.",
								Type: "A",
								ResourceRecords: [{ Value: "192.0.2.1" }],
							},
						]
					: [],
			};
		if (name === "ChangeResourceRecordSetsCommand")
			assert.equal(command.input.ChangeBatch.Changes[0].Action, "CREATE");
		if (name === "ListObjectsV2Command")
			return {
				Contents: [
					{ Key: staleAsset ? "assets/app-abc123.js" : "old.html" },
					{ Key: "manual.html" },
					...(collision ? [{ Key: "index.html" }] : []),
				],
			};
		if (name === "HeadObjectCommand") {
			peakHeads = Math.max(peakHeads, ++headCount);
			await Promise.resolve();
			--headCount;
		}
		if (name === "HeadObjectCommand")
			return {
				ETag: '"original"',
				Metadata:
					command.input.Key !== "manual.html" &&
					command.input.Key !== "index.html"
						? { dokploy: site.awsDeploymentId }
						: {},
			};
		if (name === "GetObjectTaggingCommand") return { TagSet: assetTags };
		if (name === "PutObjectTaggingCommand")
			assetTags = command.input.Tagging.TagSet;
		if (name === "DeleteObjectCommand")
			assert.deepEqual(command.input, {
				Bucket: site.s3BucketName,
				Key: staleAsset ? "assets/app-abc123.js" : "old.html",
				IfMatch: '"original"',
			});
		return {};
	}
}
const find = async () => ({ ...site });
let locked = false;
const currentBuild = {
	deploymentId: "current",
	status: "running",
	createdAt: "2026-12-30T10:00:01.000Z",
};
let latestBuilds = [currentBuild];
const mocks = {
	deployments: {},
	desc: () => null,
	isNull: () => null,
	applications: {},
	db: {
		transaction: async (fn) => {
			if (locked) throw Error("already locked");
			locked = true;
			try {
				return await fn({
					query: {
						deployments: {
							findMany: async ({ limit }) => {
								assert.equal(locked, true);
								assert.equal(limit, 2);
								return latestBuilds.slice(0, limit);
							},
						},
					},
					update: () => ({ set: () => ({ where: () => {} }) }),
					delete: () => ({ where: () => {} }),
					select: () => ({
						from: () => ({ where: () => ({ for: () => [site] }) }),
					}),
				});
			} finally {
				locked = false;
			}
		},
		query: { awsDeployments: { findFirst: find } },
		update: () => ({
			set: (data) => ({
				where: () => {
					if (data.status === "provisioning" && failures.has("start"))
						throw failures.get("start");
					return {
						returning: () =>
							data.route53HostedZoneId && failures.has("reserveZone")
								? []
								: [Object.assign(site, data)],
					};
				},
			}),
		}),
	},
	awsDeployments: {},
	eq: () => null,
	and: () => null,
	ne: () => null,
	or: () => null,
	lt: () => null,
	provisionExpired: (config) => service.provisionExpired(config),
	withServerSftp: () => null,
	TRPCError: class extends Error {
		constructor({ message, code }) {
			super(message);
			this.code = code;
		}
	},
	startAWSProvisioning: (...args) => service.startAWSProvisioning(...args),
	default: { lookup: () => null },
	synthesizeStaticSiteTemplate: (params) => {
		templates = params;
		return "{}";
	},
	CloudFormationClient: Client,
	S3Client: Client,
	Route53Client: Client,
	CloudFrontClient: Client,
	waitUntilInvalidationCompleted: async (_, input) => {
		calls.push("waitInvalidation");
		assert.deepEqual(input, {
			DistributionId: site.cloudfrontDistributionId,
			Id: "invalidation-1",
		});
		if (failures.has("waitInvalidation"))
			throw failures.get("waitInvalidation");
	},
	waitUntilStackDeleteComplete: async () => {
		calls.push("wait");
		if (failures.has("wait")) throw failures.get("wait");
	},
	Upload: class {
		constructor({ params }) {
			this.body = params.Body;
			uploadConditions.set(params.Key, params.IfNoneMatch);
			uploaded.push(params.Key);
			objects.set(params.Key, {
				path: params.Body.path,
				type: params.ContentType,
				cache: params.CacheControl,
			});
		}
		async done() {
			peak = Math.max(peak, ++inFlight);
			for await (const chunk of this.body) assert.ok(chunk.length);
			--inFlight;
			calls.push("upload");
			if (failUpload) throw Error("upload failed");
		}
	},
	adminProcedure: procedure,
	protectedProcedure: procedure,
	createTRPCRouter: (r) => r,
	z: { object: () => null, string: () => ({ min: () => null }) },
	findApplicationById: async () => ({
		environment: { project: { organizationId: "org" } },
	}),
	findAwsDeploymentByApplicationId: find,
	checkServiceAccess: async (...args) => {
		assert.equal(args[0].user.id, "m");
		assert.equal(args[0].session.activeOrganizationId, "org");
		assert.deepEqual(args.slice(1), ["site", "read"]);
		if (deny) throw Error("denied");
	},
	quote: (args) => args.join(" "),
};
for (const n of [
	"apiCreateAwsDeployment",
	"apiRemoveAwsDeployment",
	"apiFindAwsDeployment",
	"createAwsDeployment",
	"findAwsDeploymentById",
	"getBuildAppDirectory",
	"provisionAWSInfrastructure",
	"removeAwsDeployment",
	"scanAwsRepository",
])
	mocks[n] = n === "provisionAWSInfrastructure" ? async () => site : () => site;
const configurationWrites = [];
mocks.updateAwsDeployment = (...args) => configurationWrites.push(args);
const commands = [
	"CreateStack",
	"DeleteStack",
	"DescribeStacks",
	"UpdateStack",
	"CreateInvalidation",
	"ChangeResourceRecordSets",
	"ListHostedZones",
	"ListResourceRecordSets",
	"DeleteObjects",
	"DeleteObject",
	"GetDistribution",
	"ListObjectsV2",
	"HeadObject",
	"GetObjectTagging",
	"PutObjectTagging",
];
globalThis.awsFixture = mocks;
const source =
	Object.keys(mocks)
		.map(
			(n) =>
				"export { " +
				(n === "default" ? "mime" : n) +
				" as " +
				n +
				" }; const " +
				(n === "default" ? "mime" : n) +
				"=globalThis.awsFixture." +
				n +
				";",
		)
		.join("\n") +
	commands
		.map(
			(n) =>
				"export class " +
				n +
				"Command { constructor(input){this.input=input} }",
		)
		.join("\n");
const hooks = registerHooks({
	resolve(name, ctx, next) {
		if (
			/^(?:@aws-sdk\/|@dokploy\/|@trpc\/|@\/server\/|drizzle-orm$|mime-types$|zod$|shell-quote$|\.\/aws-cdk-stack$)/.test(
				name,
			)
		)
			return {
				shortCircuit: true,
				url: `data:text/javascript,${encodeURIComponent(source)}`,
			};
		return next(name, ctx);
	},
});
const service = await import("../src/services/aws-deployment.ts");
const { awsDeploymentRouter: router } = await import(
	"../../../apps/dokploy/server/api/routers/aws-deployment.ts"
);
const build = existsSync(
	new URL("../src/services/static-build.ts", import.meta.url),
)
	? await import("../src/services/static-build.ts")
	: null;
hooks.deregister();
delete globalThis.awsFixture;
process.env.DOKPLOY_AWS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
if (service.sealAwsCredentials)
	Object.assign(site, service.sealAwsCredentials(site));
const { scanAwsRepository } = await import(
	"../src/services/aws-repo-scanner.ts"
);
const dir = mkdtempSync(path.join(tmpdir(), "aws-test-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const sync = () => service.syncStaticFilesWithS3(site, dir, () => {});
test("service permissions and credential-free responses", async () => {
	const query = (role) =>
		router.getByApplicationId({
			input: { applicationId: "site" },
			ctx: {
				user: { role, id: "m" },
				session: { activeOrganizationId: "org" },
			},
		});
	deny = true;
	try {
		await assert.rejects(query("member"), /denied/);
	} finally {
		deny = false;
	}
	const identifiers = [
		"parentDomain",
		"subdomain",
		"s3BucketName",
		"cloudfrontDomainName",
		"cloudfrontDistributionId",
	];
	const before = { ...site };
	try {
		for (const key of identifiers) site[key] = "private-" + key;
		for (const role of ["member", "admin"]) {
			const config = await query(role);
			assert.equal(config.status, "active");
			for (const key of identifiers)
				assert.equal(config[key], role === "member" ? undefined : site[key]);
			for (const key of ["awsAccessKeyId", "awsSecretAccessKey"])
				assert.equal(key in config, false);
		}
	} finally {
		for (const key of identifiers) {
			if (key in before) site[key] = before[key];
			else delete site[key];
		}
	}
});
test("polling preserves credentials and edits across status and identity changes", async () => {
	const { polledFormValues } = await import(
		"../../../apps/dokploy/src/components/dashboard/application/aws-deployment/aws-form-values.ts"
	);
	const saved = {
		awsRegion: "us-east-1",
		status: "pending",
		publishDirectory: "old",
	};
	assert.equal(polledFormValues(saved, false).publishDirectory, "old");
	for (const status of ["pending", "active"])
		assert.equal(
			polledFormValues({ ...saved, status, updatedAt: new Date() }, true),
			undefined,
		);
});
test("empty output leaves S3 untouched", async () => {
	calls.length = 0;
	await assert.rejects(sync(), /empty/);
	assert.deepEqual(calls, []);
});
test("failed replacements never trigger stale deletion", async () => {
	writeFileSync(path.join(dir, "index.html"), "new");
	calls.length = 0;
	failUpload = true;
	try {
		await assert.rejects(sync(), /upload failed/);
	} finally {
		failUpload = false;
	}
	assert.deepEqual(calls, [
		"ListObjectsV2Command",
		"HeadObjectCommand",
		"HeadObjectCommand",
		"upload",
	]);
});
test("successful replacement defers conditional deletion", async () => {
	calls.length = 0;
	const prune = await sync();
	assert.ok(
		!calls.some(
			(name) =>
				name === "DeleteObjectCommand" || name === "DeleteObjectsCommand",
		),
	);
	await prune();
	assert.deepEqual(calls, [
		"ListObjectsV2Command",
		"HeadObjectCommand",
		"HeadObjectCommand",
		"upload",
		"DeleteObjectCommand",
	]);
});
test("stale bundles get a full day after first successful invalidation", async () => {
	staleAsset = true;
	assetTags = [{ Key: "keep", Value: "yes" }];
	try {
		const prune = await sync();
		assert.equal(assetTags.length, 1);
		calls.length = 0;
		await prune();
		assert.equal(assetTags[0].Value, "yes");
		const marker = assetTags.find((t) => t.Key === "dokploy-stale-since");
		assert.ok(Number(marker.Value) > 0);
		await (await sync())();
		assert.ok(!calls.includes("DeleteObjectCommand"));
		marker.Value = String(Date.now() - 86400001);
		await (await sync())();
		assert.equal(calls.at(-1), "DeleteObjectCommand");
	} finally {
		staleAsset = false;
	}
});
test("missing tag permissions preserve cached dependencies", async () => {
	staleAsset = true;
	failures.set(
		"GetObjectTaggingCommand",
		Object.assign(Error("denied"), { name: "AccessDenied" }),
	);
	try {
		calls.length = 0;
		const logs = [];
		const prune = await service.syncStaticFilesWithS3(site, dir, (msg) => {
			logs.push(msg);
		});
		await prune();
		assert.ok(!calls.includes("DeleteObjectCommand"));
		assert.match(logs.at(-1), /GetObjectTagging/);
	} finally {
		failures.clear();
		staleAsset = false;
	}
});
test("an errored deployment retries the failed initial stack before S3", async () => {
	calls.length = 0;
	Object.assign(site, {
		status: "error",
		cfStackName: "dokploy-example-abc123",
		cfStackId: "unique-id",
	});
	await service.deployStaticToAWS(
		{ ...site },
		"example",
		dir,
		() => {},
		"current",
	);
	assert.deepEqual(calls.slice(0, 7), [
		"DescribeStacksCommand",
		"DeleteStackCommand",
		"wait",
		"CreateStackCommand",
		"DescribeStacksCommand",
		"DescribeStacksCommand",
		"ListObjectsV2Command",
	]);
	assert.equal(site.status, "active");
});
test("HEAD races preserve create-only writes and access failures still abort", async () => {
	collision = true;
	try {
		for (const err of [
			Object.assign(Error("gone"), { name: "NotFound" }),
			Object.assign(Error("gone"), { $metadata: { httpStatusCode: 404 } }),
		]) {
			failures.set("HeadObjectCommand", err);
			calls.length = 0;
			uploadConditions.clear();
			const prune = await sync();
			await prune();
			assert.equal(uploadConditions.get("index.html"), "*");
			assert.ok(
				!calls.some(
					(name) =>
						name === "DeleteObjectCommand" || name === "DeleteObjectsCommand",
				),
			);
		}
		failures.set("HeadObjectCommand", Error("denied"));
		calls.length = 0;
		await assert.rejects(sync(), /denied/);
		assert.ok(!calls.includes("upload"));
	} finally {
		collision = false;
		failures.clear();
	}
});
test("stale assets survive invalidation failure, timeout and concurrent replacement", async () => {
	const deploy = () =>
		service.deployStaticToAWS({ ...site }, "example", dir, () => {}, "current");
	try {
		for (const stage of ["CreateInvalidationCommand", "waitInvalidation"]) {
			failures.set(stage, Error("invalidation failed"));
			calls.length = 0;
			await assert.rejects(deploy(), /invalidation failed/);
			assert.ok(
				!calls.some(
					(name) =>
						name === "DeleteObjectCommand" || name === "DeleteObjectsCommand",
				),
			);
			failures.clear();
		}
		calls.length = 0;
		failures.set("DeleteObjectCommand", Error("PreconditionFailed"));
		await assert.rejects(deploy(), /PreconditionFailed/);
		assert.deepEqual(calls.slice(-3), [
			"CreateInvalidationCommand",
			"waitInvalidation",
			"DeleteObjectCommand",
		]);
	} finally {
		failures.clear();
	}
});
test("build tools follow the requested site and isolate build scripts", () => {
	assert.ok(build);
	for (const command of ["hugo --minify", "bundle exec jekyll build", ""])
		assert.doesNotMatch(build.staticRecipe(command, "dist"), /npm install/);
	const recipe = build.staticRecipe("npm run build", "dist");
	assert.match(recipe, /if .*package.json.*--ignore-scripts/);
	assert.match(recipe, /RUN --network=none .*npm run build/);
	assert.throws(() => build.staticRecipe("", "../outside"));
});
test("plain hugo installs hugo without dependency installation", () => {
	assert.ok(build);
	const recipe = build.staticRecipe("hugo", "public");
	assert.match(recipe, /apt-get install -y --no-install-recommends hugo/);
	assert.doesNotMatch(recipe, /npm install/);
	assert.doesNotMatch(recipe, /npm rebuild/);
});
test("Node builds load only public production settings after dependency scripts", () => {
	const recipe = build.staticRecipe("npm run build", "dist", ["VITE_URL"]);
	const step = recipe
		.split("\n")
		.find((line) => line.includes("/src/.env.production"));
	assert.ok(step);
	assert.ok(recipe.indexOf(step) > recipe.indexOf("npm rebuild"));
	assert.ok(recipe.indexOf(step) < recipe.indexOf("npm run build"));
	assert.match(recipe, /--exclude=\.env\*/);
	assert.doesNotMatch(build.staticRecipe("", "."), /\/src\/\.env\.production/);
	const folder = mkdtempSync(path.join(tmpdir(), "static-env-"));
	try {
		const source = path.join(folder, "src");
		mkdirSync(source);
		const run = () =>
			execFileSync(
				"/bin/sh",
				[
					"-ec",
					step
						.replace("RUN --network=none --mount=type=bind,target=/src ", "")
						.replaceAll("/src/", "src/"),
				],
				{ cwd: folder },
			);
		const output = path.join(folder, ".env.production");
		run();
		assert.equal(existsSync(output), false);
		writeFileSync(
			path.join(source, ".env.production"),
			'VITE_URL="hello world"\nAPI_SECRET=hidden\nexport REACT_APP_TITLE=demo\n',
		);
		writeFileSync(path.join(source, ".env.local"), "VITE_PRIVATE=hidden");
		run();
		assert.equal(
			readFileSync(output, "utf8"),
			'VITE_URL="hello world"\nexport REACT_APP_TITLE=demo\n',
		);
	} finally {
		rmSync(folder, { recursive: true });
	}
});
test("application variables reach only the build command through BuildKit secrets", () => {
	assert.ok(build);
	const names = ["VITE_API_URL", "REACT_APP_URL"];
	const recipe = build.staticRecipe("npm run build", "dist", names);
	const lines = recipe.split("\n");
	const buildLine = lines.find(
		(line) =>
			line.startsWith("RUN --network=none ") && line.includes("/bin/sh"),
	);
	assert.ok(buildLine);
	for (const [i, name] of names.entries()) {
		const mount = `--mount=type=secret,id=DOKPLOY_BUILD_ENV_${i},env=${name},required=true`;
		assert.ok(buildLine.includes(mount));
	}
	assert.equal(buildLine.match(/type=secret/g)?.length, names.length);
	assert.ok(
		lines.every((line) => line === buildLine || !line.includes("type=secret")),
	);
	assert.doesNotMatch(recipe, /DOKPLOY_BUILD_ENV_\d+=/);
	const again = build.staticRecipe("npm run build", "dist", names);
	const buildLineAgain = again
		.split("\n")
		.find(
			(line) =>
				line.startsWith("RUN --network=none ") && line.includes("/bin/sh"),
		);
	assert.notEqual(buildLineAgain, buildLine);
	assert.equal(
		again
			.split("\n")
			.filter((line) => line !== buildLineAgain)
			.join("\n"),
		lines.filter((line) => line !== buildLine).join("\n"),
	);
	const plain = build.staticRecipe("npm run build", "dist");
	assert.doesNotMatch(plain, /type=secret/);
	assert.ok(
		plain.includes('RUN --network=none ["/bin/sh","-ec","npm run build"]'),
	);
	assert.equal(build.staticRecipe("npm run build", "dist", []), plain);
});
test("static build secrets pass values to docker build without putting them in the recipe", async () => {
	assert.ok(build);
	const env = {
		VITE_API_URL: "https://api.example.test/a b",
		REACT_APP_TITLE: "it's $HOME\nsecond line",
		PATH: "/usr/local/bin",
	};
	const entries = Object.entries(env);
	let cmd;
	await build.withStaticOutput({
		code: "/srv/app",
		root: "/srv/app",
		command: "npm run build",
		directory: "dist",
		log: "/log",
		env,
		run: async (command) => {
			cmd = command;
		},
		publish: async () => {},
	});
	assert.ok(cmd);
	const pipe = cmd.indexOf("base64 -d |");
	const docker = cmd.indexOf("DOCKER_BUILDKIT=1 docker build");
	assert.ok(pipe >= 0 && docker > pipe);
	const assignments = cmd.slice(pipe + "base64 -d |".length, docker);
	for (const [i] of entries.entries()) {
		assert.ok(assignments.includes(`DOKPLOY_BUILD_ENV_${i}=`));
		assert.ok(
			cmd.includes(
				`--secret id=DOKPLOY_BUILD_ENV_${i},env=DOKPLOY_BUILD_ENV_${i}`,
			),
		);
	}
	assert.doesNotMatch(assignments, /(?:^|\s)(?:PATH|DOCKER_HOST)=/);
	const encoded = cmd.match(/printf %s ([^\s|]+) \| base64 -d/);
	assert.ok(encoded);
	const recipe = Buffer.from(encoded[1], "base64").toString();
	for (const [i, [name, value]] of entries.entries()) {
		assert.ok(
			recipe.includes(
				`--mount=type=secret,id=DOKPLOY_BUILD_ENV_${i},env=${name},required=true`,
			),
		);
		assert.equal(recipe.includes(value), false);
	}
});
test("invalid static build variable names are rejected without the value", async () => {
	assert.ok(build);
	for (const name of ["1BAD", "BAD-NAME", "A B"])
		assert.throws(
			() => build.staticRecipe("npm run build", "dist", [name]),
			(error) =>
				error instanceof Error &&
				error.message.includes(name) &&
				/Invalid static build environment variable name/.test(error.message),
		);
	let ran = false;
	await assert.rejects(
		build.withStaticOutput({
			code: "/srv/app",
			root: "/srv/app",
			command: "npm run build",
			directory: "dist",
			log: "/log",
			env: { "BAD-NAME": "private-value" },
			run: async () => {
				ran = true;
			},
			publish: async () => {},
		}),
		(error) =>
			error instanceof Error &&
			error.message.includes("BAD-NAME") &&
			!error.message.includes("private-value"),
	);
	assert.equal(ran, false);
});
test("publish paths stay inside the builder workspace after stripping ./", () => {
	assert.ok(build);
	for (const directory of [".//tmp", " .///tmp/ ", ".//", "/tmp", "../tmp"]) {
		for (const command of ["npm run build", ""]) {
			assert.throws(
				() => build.staticRecipe(command, directory),
				/Publish directory/,
			);
		}
	}
	const recipe = build.staticRecipe("npm run build", "./dist/site/");
	assert.ok(recipe.includes("COPY --from=builder /workspace/dist/site/ /"));
});
test("remote output comes from this build and the local copy is removed", async () => {
	assert.ok(build);
	let temp;
	let remote;
	await build.withStaticOutput({
		code: "/srv/app",
		root: "/srv/app",
		directory: "dist",
		command: "",
		log: "/log",
		run: async (cmd) => {
			if (!remote) remote = cmd.match(/dest=([\w/-]+)/)[1];
			else assert.ok(cmd.includes(remote));
		},
		download: async (from, to) => {
			assert.equal(from, remote);
			temp = to;
			await build.downloadOutput(
				{
					readdir: (_p, cb) =>
						cb(null, [
							{
								filename: "index.html",
								attrs: { isDirectory: () => false, isFile: () => true },
							},
						]),
					fastGet: (src, dest, cb) => {
						assert.equal(src, `${remote}/index.html`);
						writeFileSync(dest, "remote");
						cb();
					},
				},
				from,
				to,
			);
		},
		publish: async (local) =>
			assert.equal(
				readFileSync(path.join(local, "index.html"), "utf8"),
				"remote",
			),
	});
	assert.equal(existsSync(temp), false);
});
test("stack updates require the original ARN and owner tag", async () => {
	calls.length = 0;
	stackOwner = "another";
	try {
		await assert.rejects(
			service.provisionAWSInfrastructure(
				site.awsDeploymentId,
				"example",
				() => {},
			),
			/does not belong/,
		);
	} finally {
		stackOwner = site.awsDeploymentId;
	}
	assert.deepEqual(calls, ["DescribeStacksCommand"]);
});
test("encrypted values are bound to the application", async () => {
	assert.notEqual(site.awsSecretAccessKey, "dummy");
	await assert.rejects(
		service.syncStaticFilesWithS3(
			{ ...site, applicationId: "other" },
			dir,
			() => {},
		),
	);
});
test("no-change rollback recovery uses valid bounded resource names", async () => {
	Object.assign(site, {
		cfStackName: null,
		s3BucketName: null,
		subdomain: null,
	});
	stackStatus = "UPDATE_ROLLBACK_COMPLETE";
	try {
		await service.provisionAWSInfrastructure(
			site.awsDeploymentId,
			"HELLO__".repeat(22),
			() => {},
		);
	} finally {
		stackStatus = undefined;
	}
	assert.match(templates.bucketName, /^[a-z0-9-]{3,63}$/);
	assert.equal(site.status, "active");
	assert.equal(
		service.provisionExpired({
			status: "provisioning",
			updatedAt: new Date(0),
		}),
		true,
	);
});
test("alias creation follows pagination and refuses occupied names", async () => {
	calls.length = 0;
	conflict = true;
	try {
		await assert.rejects(
			service.provisionRoute53Subdomain(site, "site.example.org", "target.net"),
			/already belongs/,
		);
	} finally {
		conflict = false;
	}
	assert.deepEqual(calls, [
		"ListHostedZonesCommand",
		"ListHostedZonesCommand",
		"ListResourceRecordSetsCommand",
	]);
	await service.provisionRoute53Subdomain(
		site,
		"site.example.org",
		"target.net",
	);
	assert.equal(calls.at(-1), "ChangeResourceRecordSetsCommand");
});
test("site output refuses secrets and root config files", async () => {
	for (const name of [".npmrc", "credentials.pem", "package.json"]) {
		const file = path.join(dir, name);
		writeFileSync(file, "fixture");
		try {
			await assert.rejects(
				service.syncStaticFilesWithS3(
					{ ...site, publishDirectory: "." },
					dir,
					() => {},
				),
			);
		} finally {
			rmSync(file);
		}
	}
});
test("uploads are bounded and async logging errors are observed", async () => {
	for (let i = 0; i < 18; i++)
		writeFileSync(path.join(dir, i + ".html"), "doc");
	peak = 0;
	await sync();
	assert.ok(peak > 0 && peak <= 8);
	const seen = [];
	await service.syncStaticFilesWithS3(site, dir, async (msg) => {
		await Promise.resolve();
		seen.push(msg);
	});
	assert.match(seen.at(-1), /Sync complete/);
});
test("local classification stays separate from AWS deployment recommendations", async () => {
	const { scanRepository } = await import("../src/services/repo-scanner.ts");
	const root = mkdtempSync(path.join(tmpdir(), "scanner-contract-"));
	try {
		writeFileSync(
			path.join(root, "index.html"),
			"<!doctype html><h1>Demo</h1>",
		);
		assert.deepEqual(await scanRepository(root), {
			detectedType: "static_html",
		});
		assert.equal(
			(await scanAwsRepository(root)).recommendedDeploymentTarget,
			"aws_static",
		);
		writeFileSync(path.join(root, "Dockerfile"), "FROM scratch");
		assert.deepEqual(await scanRepository(root), { detectedType: "unknown" });
		const recommendation = await scanAwsRepository(root);
		assert.equal(recommendation.detectedType, "docker");
		assert.equal(recommendation.recommendedDeploymentTarget, "server");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
test("scanner uses remote config, distinguishes SSR, and reports missing clones", async () => {
	await assert.rejects(scanAwsRepository(path.join(dir, "missing")), /cloned/);
	for (const output of ["standalone", "export"]) {
		const remote = {
			readdir: (_dir, cb) =>
				cb(
					null,
					["package.json", "next.config.js"].map((filename) => ({
						filename,
						attrs: { isFile: () => true, isDirectory: () => false },
					})),
				),
			readFile: (file, cb) =>
				cb(
					null,
					Buffer.from(
						file.endsWith("json")
							? '{"dependencies":{"next":"15"}}'
							: 'export default { output: "' + output + '" }',
					),
				),
		};
		const result = await scanAwsRepository("/remote", remote);
		assert.equal(
			result.recommendedDeploymentTarget,
			output === "export" ? "aws_static" : "server",
		);
	}
});
test("incomplete outputs cannot prune the previous release", async () => {
	const partial = mkdtempSync(path.join(dir, "partial-"));
	try {
		writeFileSync(path.join(partial, "asset.js"), "");
		calls.length = 0;
		await assert.rejects(
			service.syncStaticFilesWithS3(site, partial, () => {}),
			/index.html/,
		);
		assert.deepEqual(calls, []);
	} finally {
		rmSync(partial, { recursive: true });
	}
});
test("publishing rejects stale settings and overlapping deployments", async () => {
	calls.length = 0;
	await assert.rejects(
		service.deployStaticToAWS(
			{ ...site, updatedAt: new Date(0) },
			"site",
			dir,
			() => {},
			"current",
		),
		/settings changed/,
	);
	assert.deepEqual(calls, []);
	let checked = false;
	await service.deployStaticToAWS(
		{ ...site },
		"site",
		dir,
		async () => {
			if (!checked) {
				checked = true;
				await assert.rejects(
					service.deployStaticToAWS(
						{ ...site },
						"site",
						dir,
						() => {},
						"current",
					),
					/already locked/,
				);
			}
		},
		"current",
	);
	assert.ok(checked);
});
test("an older build cannot overwrite or prune a newer release after the lock is released", async () => {
	const older = { ...site };
	const newer = { ...site };
	const previous = {
		...currentBuild,
		deploymentId: "older",
		createdAt: "2026-12-30T10:00:00.000Z",
	};
	try {
		latestBuilds = [currentBuild, previous];
		calls.length = 0;
		await service.deployStaticToAWS(newer, "site", dir, () => {}, "current");
		assert.ok(calls.includes("upload"));
		assert.equal(locked, false);
		latestBuilds = [{ ...currentBuild, status: "done" }, previous];
		calls.length = 0;
		await assert.rejects(
			service.deployStaticToAWS(older, "site", dir, () => {}, "older"),
			/superseded/,
		);
		assert.deepEqual(calls, []);
	} finally {
		latestBuilds = [currentBuild];
	}
});
test("missing, cancelled and tied deployment records cannot publish", async () => {
	try {
		for (const records of [
			[],
			[{ ...currentBuild, status: "cancelled" }],
			[currentBuild, { ...currentBuild, deploymentId: "concurrent" }],
		]) {
			latestBuilds = records;
			calls.length = 0;
			await assert.rejects(
				service.deployStaticToAWS(
					{ ...site },
					"site",
					dir,
					() => {},
					"current",
				),
				/superseded/,
			);
			assert.deepEqual(calls, []);
		}
	} finally {
		latestBuilds = [currentBuild];
	}
});
test("stack creation can recover the missing ARN by matching persisted name and owner", async () => {
	site.cfStackId = null;
	stackStatus = "CREATE_COMPLETE";
	try {
		await service.provisionAWSInfrastructure(
			site.awsDeploymentId,
			"site",
			() => {},
		);
		assert.equal(site.cfStackId, "unique-id");
	} finally {
		stackStatus = undefined;
	}
	await assert.rejects(service.removeAwsDeployment(site.awsDeploymentId));
});
test("framework detection takes precedence over generic tooling", async () => {
	const project = mkdtempSync(path.join(dir, "repo-"));
	try {
		const write = (file, data) =>
			writeFileSync(path.join(project, file), JSON.stringify(data));
		write("package.json", {
			dependencies: { "@sveltejs/kit": "2", vite: "5" },
		});
		assert.equal(
			(await scanAwsRepository(project)).recommendedDeploymentTarget,
			"server",
		);
		write("package.json", {
			name: "@org/site",
			dependencies: { "@angular/core": "19" },
		});
		write("angular.json", {
			projects: {
				web: {
					architect: {
						build: {
							builder: "@angular/build:application",
							options: { outputPath: "dist/custom" },
						},
					},
				},
			},
		});
		assert.equal(
			(await scanAwsRepository(project)).recommendedPublishDirectory,
			"dist/custom/browser",
		);
		write("Gemfile", "");
		write("_config.yml", "");
		assert.equal((await scanAwsRepository(project)).detectedType, "jekyll");
	} finally {
		rmSync(project, { recursive: true });
	}
});
test("fresh builders fetch dependencies before copying repository scripts", () => {
	const node = build.staticRecipe("npm run build", "dist");
	const ruby = build.staticRecipe("bundle exec jekyll build", "_site");
	for (const recipe of [node, ruby]) {
		for (const pattern of [".git", ".gitignore", "README*", "LICENSE*"])
			assert.ok(recipe.includes("--exclude=" + pattern + " "));
		const copied = recipe.slice(recipe.indexOf("COPY --exclude"));
		for (const line of copied.split("\n").filter((l) => l.startsWith("RUN ")))
			assert.match(line, /^RUN --network=none /);
	}
	assert.match(node, /RUN if .*npm install --include=dev --ignore-scripts/);
	assert.match(node, /RUN --network=none .*npm rebuild/);
	assert.match(ruby, /RUN --network=none --mount=.*Gemfile/);
	assert.match(ruby, /RUN if .*bundle lock/);
	assert.match(ruby, /RUN --network=none bundle install --local/);
});
test("a failed asset blocks nested and flat HTML including aliases", async () => {
	const folder = mkdtempSync(path.join(tmpdir(), "routes-"));
	try {
		mkdirSync(path.join(folder, "blog"));
		for (const key of [
			"index.html",
			"about.html",
			"blog/index.html",
			"main.js",
			"literal",
			"literal.html",
		])
			writeFileSync(path.join(folder, key), "site");
		const publish = () => service.syncStaticFilesWithS3(site, folder, () => {});
		uploaded.length = 0;
		failUpload = true;
		try {
			await assert.rejects(publish(), /upload failed/);
		} finally {
			failUpload = false;
		}
		assert.deepEqual(uploaded.sort(), ["literal", "main.js"]);
		objects.clear();
		await publish();
		for (const [alias, file] of [
			["about", "about.html"],
			["blog", "blog/index.html"],
		]) {
			assert.deepEqual(objects.get(alias), {
				path: path.join(folder, file),
				type: "text/html",
				cache: "no-cache",
			});
		}
		assert.equal(objects.get("literal").path, path.join(folder, "literal"));
	} finally {
		rmSync(folder, { recursive: true });
	}
});
test("foreign collisions stop every upload, assets finish before the entry point", async () => {
	uploaded.length = 0;
	collision = true;
	try {
		await assert.rejects(sync(), /unowned/);
	} finally {
		collision = false;
	}
	assert.deepEqual(uploaded, []);
	failUpload = true;
	try {
		await assert.rejects(sync(), /upload failed/);
	} finally {
		failUpload = false;
	}
	assert.ok(!uploaded.includes("index.html"));
	await sync();
	assert.equal(uploaded.at(-1), "index.html");
	assert.ok(peakHeads > 1 && peakHeads <= 8);
});
test("reserved stack names require verified absence before removal", async () => {
	const original = { ...site };
	try {
		Object.assign(site, {
			cfStackId: null,
			cloudfrontDistributionId: null,
			route53HostedZoneId: null,
			status: "error",
		});
		await assert.rejects(service.removeAwsDeployment(site.awsDeploymentId));
		missingStack = true;
		assert.equal(
			(await service.removeAwsDeployment(site.awsDeploymentId)).awsDeploymentId,
			site.awsDeploymentId,
		);
	} finally {
		missingStack = false;
		Object.assign(site, original);
	}
});
test("deleting an application waits until its AWS resources are gone", async () => {
	const original = { ...site };
	const check = () => service.assertAwsResourcesRemoved([site.applicationId]);
	try {
		Object.assign(site, {
			cfStackId: null,
			cloudfrontDistributionId: null,
			route53HostedZoneId: null,
			status: "active",
		});
		await assert.rejects(check(), /leave an AWS static site online/);
		missingStack = true;
		await check();
		Object.assign(site, { status: "provisioning", updatedAt: new Date() });
		await assert.rejects(check(), /leave an AWS static site online/);
	} finally {
		missingStack = false;
		Object.assign(site, original);
	}
});
test("reconfiguration preserves account, region and DNS identity", async () => {
	const original = { ...site };
	try {
		Object.assign(site, {
			awsRegion: "us-west-2",
			subdomain: "a.example.org",
			parentDomain: null,
		});
		const settings = {
			awsRegion: site.awsRegion,
			subdomain: site.subdomain,
			parentDomain: null,
			awsAccessKeyId: "new",
			awsSecretAccessKey: "new",
		};
		for (const changes of [
			{ awsRegion: "us-east-1" },
			{ subdomain: null },
			{ subdomain: "b.example.org" },
		]) {
			await assert.rejects(
				service.updateAwsDeployment(site.awsDeploymentId, {
					...settings,
					...changes,
				}),
				/Clean up/,
			);
		}
		missingStack = true;
		await assert.rejects(
			service.updateAwsDeployment(site.awsDeploymentId, { ...settings }),
			/does not exist/,
		);
		missingStack = false;
		await service.updateAwsDeployment(site.awsDeploymentId, { ...settings });
	} finally {
		missingStack = false;
		Object.assign(site, original);
	}
});
test("incomplete CloudFormation outputs cannot activate a site", async () => {
	stackStatus = "CREATE_COMPLETE";
	missingOutputs = true;
	try {
		await assert.rejects(
			service.provisionAWSInfrastructure(
				site.awsDeploymentId,
				"site",
				() => {},
			),
		);
		assert.equal(site.status, "error");
	} finally {
		missingOutputs = false;
		stackStatus = undefined;
	}
});
test("scanner reads only listed regular Angular configs and never publishes generic server output", async () => {
	let pkg = { dependencies: { "@angular/core": "19" } };
	const reads = [];
	const remote = {
		readdir: (_, cb) =>
			cb(null, [
				{
					filename: "package.json",
					attrs: { isFile: () => true, isDirectory: () => false },
				},
				{
					filename: "angular.json",
					attrs: { isFile: () => false, isDirectory: () => false },
				},
			]),
		readFile: (file, cb) => {
			reads.push(file);
			cb(null, Buffer.from(JSON.stringify(pkg)));
		},
	};
	await scanAwsRepository("/repo", remote);
	assert.deepEqual(reads, ["/repo/package.json"]);
	for (const build of [
		"tsc",
		"tsc --outDir ../private",
		"builder --dest /etc",
	]) {
		pkg = { scripts: { build }, dependencies: { "@nestjs/core": "10" } };
		const result = await scanAwsRepository("/repo", remote);
		assert.equal(result.recommendedDeploymentTarget, "server");
		assert.equal(result.recommendedPublishDirectory, null);
	}
});

test("manual cleanup permits removal only after stack, distribution and DNS checks", async () => {
	const original = { ...site };
	try {
		Object.assign(site, {
			status: "active",
			cfStackId: "unique-id",
			cloudfrontDistributionId: "cdn",
			route53HostedZoneId: "zone",
			subdomain: "SITE.example.org",
		});
		const remove = () => service.removeAwsDeployment(site.awsDeploymentId);
		await assert.rejects(remove(), /stack still exists/);
		stackStatus = "DELETE_COMPLETE";
		await assert.rejects(remove(), /distribution still exists/);
		failures.set("GetDistributionCommand", Error("access denied"));
		await assert.rejects(remove(), /access denied/);
		failures.set(
			"GetDistributionCommand",
			Object.assign(Error(), { name: "NoSuchDistribution" }),
		);
		conflict = true;
		await assert.rejects(remove(), /record still exists/);
		conflict = false;
		await remove();
		missingStack = true;
		failures.set("ListResourceRecordSetsCommand", Error("denied"));
		await assert.rejects(remove(), /denied/);
		failures.set(
			"ListResourceRecordSetsCommand",
			Object.assign(Error(), { name: "NoSuchHostedZone" }),
		);
		await remove();
	} finally {
		Object.assign(site, original);
		stackStatus = undefined;
		conflict = false;
		missingStack = false;
		failures.clear();
	}
});
test("failed initial authentication leaves credentials replaceable and settings removable", async () => {
	const original = { ...site };
	try {
		Object.assign(site, {
			status: "pending",
			cfStackName: null,
			cfStackId: null,
			route53HostedZoneId: null,
			cloudfrontDistributionId: null,
		});
		failures.set("DescribeStacksCommand", Error("InvalidClientTokenId"));
		await assert.rejects(
			service.provisionAWSInfrastructure(
				site.awsDeploymentId,
				"example",
				() => {},
			),
			/InvalidClientTokenId/,
		);
		assert.equal(site.cfStackName, null);
		await service.updateAwsDeployment(site.awsDeploymentId, {
			awsAccessKeyId: "replacement",
			awsSecretAccessKey: "replacement",
		});
		await service.removeAwsDeployment(site.awsDeploymentId);
		failures.clear();
		missingStack = true;
		failures.set("CreateStackCommand", Error("lost response"));
		await assert.rejects(
			service.provisionAWSInfrastructure(
				site.awsDeploymentId,
				"example",
				() => {},
			),
			/lost response/,
		);
		assert.match(site.cfStackName, /^dokploy-example-/);
		missingStack = false;
		await assert.rejects(
			service.removeAwsDeployment(site.awsDeploymentId),
			/stack still exists/,
		);
	} finally {
		Object.assign(site, original);
		missingStack = false;
		failures.clear();
	}
});

test("persist the selected DNS zone before CREATE and verify it after a lost reply", async () => {
	const original = { ...site };
	try {
		Object.assign(site, {
			subdomain: "site.example.org",
			route53HostedZoneId: null,
			cfStackId: "unique-id",
			status: "pending",
		});
		stackStatus = "CREATE_COMPLETE";
		const provision = () =>
			service.provisionAWSInfrastructure(
				site.awsDeploymentId,
				"example",
				() => {},
			);
		failures.set("reserveZone", Error("lease lost"));
		calls.length = 0;
		await assert.rejects(provision());
		assert.ok(!calls.includes("ChangeResourceRecordSetsCommand"));
		failures.clear();
		failures.set("ChangeResourceRecordSetsCommand", Error("lost DNS response"));
		await assert.rejects(provision(), /lost DNS response/);
		assert.equal(site.status, "error");
		assert.equal(site.route53HostedZoneId, "zone");
		missingStack = true;
		failures.set(
			"GetDistributionCommand",
			Object.assign(Error(), { name: "NoSuchDistribution" }),
		);
		await assert.rejects(
			service.removeAwsDeployment(site.awsDeploymentId),
			/record still exists/,
		);
		conflict = false;
		await service.removeAwsDeployment(site.awsDeploymentId);
	} finally {
		Object.assign(site, original);
		missingStack = false;
		stackStatus = undefined;
		conflict = false;
		failures.clear();
	}
});

test("a timed-out rollback deletion resumes only after AWS confirms the saved stack was deleted", async () => {
	const original = { ...site };
	const provision = () =>
		service.provisionAWSInfrastructure(
			site.awsDeploymentId,
			"example",
			() => {},
		);
	try {
		Object.assign(site, {
			cfStackId: "unique-id",
			cfStackName: "dokploy-example-abc123",
			subdomain: null,
			cloudfrontDistributionId: null,
			cloudfrontDomainName: null,
			route53HostedZoneId: null,
		});
		stackStatus = "ROLLBACK_COMPLETE";
		failures.set("wait", Error("deletion timed out"));
		calls.length = 0;
		await assert.rejects(provision(), /deletion timed out/);
		assert.deepEqual(calls, [
			"DescribeStacksCommand",
			"DeleteStackCommand",
			"wait",
		]);
		assert.equal(site.cfStackId, "unique-id");
		failures.clear();
		missingStack = true;
		stackStatus = "CREATE_COMPLETE";
		const prior = {
			StackId: "unique-id",
			StackName: site.cfStackName,
			StackStatus: "DELETE_COMPLETE",
			Tags: [{ Key: "DokployDeployment", Value: site.awsDeploymentId }],
		};
		for (const mismatch of [
			{ StackStatus: "DELETE_IN_PROGRESS" },
			{ StackId: "foreign" },
			{ StackName: "another" },
			{ Tags: [] },
		]) {
			deletedStack = { ...prior, ...mismatch };
			calls.length = 0;
			await assert.rejects(provision());
			assert.equal(site.cfStackId, "unique-id");
			assert.deepEqual(calls, [
				"DescribeStacksCommand",
				"DescribeStacksCommand",
			]);
		}
		deletedStack = prior;
		calls.length = 0;
		await provision();
		assert.deepEqual(calls.slice(0, 3), [
			"DescribeStacksCommand",
			"DescribeStacksCommand",
			"CreateStackCommand",
		]);
		assert.equal(site.cfStackId, "replacement-id");
		assert.equal(site.status, "active");
	} finally {
		Object.assign(site, original);
		missingStack = false;
		deletedStack = undefined;
		stackStatus = undefined;
		failures.clear();
	}
});

for (const failure of ["CREATE_FAILED", "ROLLBACK_FAILED"]) {
	test(
		"retry replaces an owned initial " +
			failure +
			" stack without attempting an update",
		async () => {
			const original = { ...site };
			try {
				Object.assign(site, {
					cfStackName: "dokploy-example-abc123",
					cfStackId: "unique-id",
					cloudfrontDistributionId: null,
					cloudfrontDomainName: null,
					route53HostedZoneId: null,
					subdomain: null,
					status: "error",
				});
				stackStatus = failure;
				const retry = () =>
					service.provisionAWSInfrastructure(
						site.awsDeploymentId,
						"example",
						() => {},
					);
				stackOwner = "another";
				calls.length = 0;
				await assert.rejects(retry(), /does not belong/);
				assert.deepEqual(calls, ["DescribeStacksCommand"]);
				stackOwner = site.awsDeploymentId;
				calls.length = 0;
				await retry();
				assert.deepEqual(calls.slice(0, 4), [
					"DescribeStacksCommand",
					"DeleteStackCommand",
					"wait",
					"CreateStackCommand",
				]);
				assert.equal(site.status, "active");
			} finally {
				Object.assign(site, original);
				stackOwner = site.awsDeploymentId;
				stackStatus = undefined;
			}
		},
	);
}
test("configure rejects an active provisioning lease and fences a save after expiry", async () => {
	const { status, updatedAt } = site;
	const configure = () =>
		router.configure({
			input: {
				applicationId: "site",
				awsAccessKeyId: "test",
				awsSecretAccessKey: "test",
			},
			ctx: { session: { activeOrganizationId: "org" } },
		});
	try {
		site.status = "provisioning";
		site.updatedAt = new Date();
		await assert.rejects(configure(), { code: "CONFLICT" });
		assert.equal(configurationWrites.length, 0);
		site.updatedAt = new Date(Date.now() - 3601000);
		await configure();
		assert.equal(configurationWrites.length, 1);
		const [id, patch, lease, expected] = configurationWrites[0];
		assert.equal(id, site.awsDeploymentId);
		assert.equal(patch.status, "pending");
		assert.equal(lease, undefined);
		assert.equal(expected, site.updatedAt);
	} finally {
		configurationWrites.length = 0;
		Object.assign(site, { status, updatedAt });
	}
});
test("provision reports failed database acquisition before acknowledging a background job", async () => {
	const original = { ...site };
	try {
		site.status = "pending";
		failures.set("start", Error("private database message"));
		calls.length = 0;
		await assert.rejects(
			router.provision({
				input: { applicationId: "site" },
				ctx: { session: { activeOrganizationId: "org" } },
			}),
			/start AWS provisioning/,
		);
		assert.deepEqual(calls, []);
		assert.equal(site.status, "error");
		assert.match(site.provisioningLog, /start AWS provisioning/);
	} finally {
		Object.assign(site, original);
		failures.clear();
	}
});
test("administrator diagnostics distinguish AWS failures without echoing secrets", async () => {
	const original = { ...site };
	const key = process.env.DOKPLOY_AWS_ENCRYPTION_KEY;
	const provision = () =>
		service.provisionAWSInfrastructure(
			site.awsDeploymentId,
			"example",
			() => {},
		);
	try {
		for (const [name, pattern] of [
			["InvalidClientTokenId", /credentials/],
			["AccessDeniedException", /permissions/],
			["InvalidRegion", /region/],
			["ValidationError", /CloudFormation/],
		]) {
			failures.set(
				"DescribeStacksCommand",
				Object.assign(Error("private service response"), { name }),
			);
			await assert.rejects(provision());
			assert.match(site.provisioningLog, pattern);
			assert.doesNotMatch(site.provisioningLog, /private/);
		}
		failures.clear();
		missingStack = true;
		site.cfStackId = "unique-id";
		site.cloudfrontDistributionId = "cdn";
		await assert.rejects(provision());
		assert.match(site.provisioningLog, /Original stack is unavailable/);
		missingStack = false;
		process.env.DOKPLOY_AWS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
		await assert.rejects(provision());
		assert.match(site.provisioningLog, /decrypt.*DOKPLOY_AWS_ENCRYPTION_KEY/);
	} finally {
		Object.assign(site, original);
		process.env.DOKPLOY_AWS_ENCRYPTION_KEY = key;
		failures.clear();
		missingStack = false;
	}
});

// The isolated worker runs the service tests without installing packages.
// With workspace dependencies, exercise the actual CloudFormation output.
let hasCdk = true;
try {
	import.meta.resolve("aws-cdk-lib");
} catch (error) {
	if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
	hasCdk = false;
}
test("static site template", {
	skip: hasCdk ? false : "requires the server's CDK dependencies",
}, async (t) => {
	const { synthesizeStaticSiteTemplate } = await import(
		"../src/services/aws-cdk-stack.ts"
	);
	const template = JSON.parse(
		synthesizeStaticSiteTemplate({
			stackName: "dokploy-test-site",
			bucketName: "dokploy-test-site",
		}),
	);
	const resource = (type) =>
		Object.entries(template.Resources).find(([, r]) => r.Type === type);
	await t.test(
		"direct deployment needs no CDK bootstrap parameter or rule",
		() => {
			assert.doesNotMatch(
				JSON.stringify(template),
				/BootstrapVersion|cdk-bootstrap|CheckBootstrapVersion/i,
			);
		},
	);
	await t.test(
		"rollback releases a new bucket but normal removal and replacement retain site data",
		() => {
			const [, bucket] = resource("AWS::S3::Bucket");
			assert.equal(bucket.DeletionPolicy, "RetainExceptOnCreate");
			assert.equal(bucket.UpdateReplacePolicy, "Retain");
		},
	);
	await t.test(
		"directory URLs select generated pages before SPA fallback",
		async () => {
			const { runInNewContext } = await import("node:vm");
			const [, dist] = resource("AWS::CloudFront::Distribution");
			const config = dist.Properties.DistributionConfig;
			const [id, fn] = resource("AWS::CloudFront::Function");
			assert.deepEqual(config.DefaultCacheBehavior.FunctionAssociations, [
				{
					EventType: "viewer-request",
					FunctionARN: { "Fn::GetAtt": [id, "FunctionARN"] },
				},
			]);
			const handler = runInNewContext(`${fn.Properties.FunctionCode}\nhandler`);
			const pages = new Map([
				["/index.html", "home"],
				["/about/index.html", "about"],
				["/docs/v1.2/index.html", "docs"],
				["/assets/app.js", "script"],
				["/manifest", "manifest"],
			]);
			const fallback = config.CustomErrorResponses.find(
				(r) => r.ErrorCode === 403,
			);
			for (const [uri, expected] of [
				["/", "home"],
				["/about/", "about"],
				["/docs/v1.2/", "docs"],
				["/assets/app.js", "script"],
				["/manifest", "manifest"],
				["/app/profile/", "home"],
			]) {
				const querystring = { p: { value: "2" } };
				const request = await handler({ request: { uri, querystring } });
				assert.deepEqual(request.querystring, querystring);
				assert.equal(
					pages.get(request.uri) ?? pages.get(fallback.ResponsePagePath),
					expected,
					uri,
				);
			}
		},
	);
});
