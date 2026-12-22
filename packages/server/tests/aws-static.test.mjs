// node --experimental-strip-types packages/server/tests/aws-static.test.mjs
// Exercise production modules with in-memory AWS, tRPC and DB boundaries.
import assert from "node:assert/strict";
import {
	existsSync,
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
		if (name === "DescribeStacksCommand")
			return {
				Stacks: [
					{
						StackStatus: rolledBack ? "ROLLBACK_COMPLETE" : "CREATE_COMPLETE",
						StackId: "unique-id",
						Outputs: [],
					},
				],
			};
		if (name === "DeleteStackCommand")
			assert.equal(command.input.StackName, "unique-id");
		if (name === "CreateStackCommand") rolledBack = false;
		if (name === "ListObjectsV2Command")
			return { Contents: [{ Key: "old.html" }] };
		return {};
	}
}
const find = async () => ({ ...site });
const mocks = {
	db: {
		query: { awsDeployments: { findFirst: find } },
		update: () => ({
			set: (data) => ({
				where: () => ({ returning: () => [Object.assign(site, data)] }),
			}),
		}),
	},
	awsDeployments: {},
	eq: () => null,
	TRPCError: Error,
	default: { lookup: () => null },
	synthesizeStaticSiteTemplate: () => "{}",
	CloudFormationClient: Client,
	S3Client: Client,
	Route53Client: Client,
	CloudFrontClient: Client,
	waitUntilStackDeleteComplete: async () => calls.push("wait"),
	Upload: class {
		constructor({ params }) {
			this.body = params.Body;
		}
		async done() {
			for await (const chunk of this.body) assert.ok(chunk.length);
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
		assert.deepEqual(args, ["m", "site", "org", "access"]);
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
	"scanRepository",
	"updateAwsDeployment",
])
	mocks[n] = () => site;
const commands = [
	"CreateStack",
	"DeleteStack",
	"DescribeStacks",
	"UpdateStack",
	"CreateInvalidation",
	"ChangeResourceRecordSets",
	"ListHostedZones",
	"DeleteObjects",
	"ListObjectsV2",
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
	for (const role of ["member", "admin"]) {
		const config = await query(role);
		assert.equal(config.status, "active");
		for (const key of ["awsAccessKeyId", "awsSecretAccessKey"])
			assert.equal(key in config, false);
	}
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
	assert.deepEqual(calls, ["ListObjectsV2Command", "upload"]);
});
test("successful replacement precedes stale deletion", async () => {
	calls.length = 0;
	await sync();
	assert.deepEqual(calls, [
		"ListObjectsV2Command",
		"upload",
		"DeleteObjectsCommand",
	]);
});
test("an errored deployment retries the failed initial stack before S3", async () => {
	calls.length = 0;
	Object.assign(site, {
		status: "error",
		cfStackName: "dokploy-example-abc123",
	});
	await service.deployStaticToAWS("site", "example", dir, () => {});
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
test("build tools follow the requested site and isolate build scripts", () => {
	assert.ok(build);
	for (const command of ["hugo --minify", "bundle exec jekyll build", ""])
		assert.doesNotMatch(build.staticRecipe(command, "dist"), /npm install/);
	const recipe = build.staticRecipe("npm run build", "dist");
	assert.match(recipe, /if .*package.json.*--ignore-scripts/);
	assert.match(recipe, /RUN --network=none .*npm run build/);
	assert.throws(() => build.staticRecipe("", "../outside"));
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
