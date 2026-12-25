/**
 * AWS Static Deployment Service
 *
 * Handles automatic provisioning and deployment of static sites to:
 *   - AWS S3 + CloudFront  (via CDK synthesis → CloudFormation)
 *   - AWS Route 53          (automatic subdomain creation, direct SDK)
 *
 * Infrastructure lifecycle:
 *   provision  → synthesize CDK stack → deploy CloudFormation → create Route 53 record
 *   deploy     → sync files to S3 (upload + delete stale) → invalidate CloudFront cache
 */

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
	CloudFormationClient,
	CreateStackCommand,
	DeleteStackCommand,
	DescribeStacksCommand,
	type Output,
	type Stack,
	UpdateStackCommand,
	waitUntilStackDeleteComplete,
} from "@aws-sdk/client-cloudformation";
import {
	CloudFrontClient,
	CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import {
	ChangeResourceRecordSetsCommand,
	ListHostedZonesCommand,
	ListResourceRecordSetsCommand,
	Route53Client,
} from "@aws-sdk/client-route-53";
import {
	DeleteObjectsCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { db } from "@dokploy/server/db";
import { applications, awsDeployments } from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, eq, lt, ne, or } from "drizzle-orm";
import mime from "mime-types";
import type { AwsDeployment } from "../db/schema/aws-deployment";
import { synthesizeStaticSiteTemplate } from "./aws-cdk-stack";

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

// Stored separately from the database. Bind both values to their application
// and column so a copied ciphertext cannot be used by another application.
function storageKey() {
	const key = Buffer.from(
		process.env.DOKPLOY_AWS_ENCRYPTION_KEY ?? "",
		"base64",
	);
	if (key.length !== 32)
		throw new Error(
			"Configure DOKPLOY_AWS_ENCRYPTION_KEY with 32 random bytes encoded as base64",
		);
	return key;
}
function seal(value: string, context: string) {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", storageKey(), iv);
	cipher.setAAD(Buffer.from(context));
	return Buffer.concat([
		iv,
		cipher.update(value, "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]).toString("base64");
}
function openSecret(value: string, context: string) {
	const bytes = Buffer.from(value, "base64");
	const decipher = createDecipheriv(
		"aes-256-gcm",
		storageKey(),
		bytes.subarray(0, 12),
	);
	decipher.setAAD(Buffer.from(context));
	decipher.setAuthTag(bytes.subarray(-16));
	return Buffer.concat([
		decipher.update(bytes.subarray(12, -16)),
		decipher.final(),
	]).toString("utf8");
}
export function sealAwsCredentials(
	config: Pick<
		AwsDeployment,
		"applicationId" | "awsAccessKeyId" | "awsSecretAccessKey"
	>,
) {
	return {
		awsAccessKeyId: seal(config.awsAccessKeyId, config.applicationId + ":id"),
		awsSecretAccessKey: seal(
			config.awsSecretAccessKey,
			config.applicationId + ":secret",
		),
	};
}
function credentials(config: AwsDeployment) {
	return {
		accessKeyId: openSecret(
			config.awsAccessKeyId,
			config.applicationId + ":id",
		),
		secretAccessKey: openSecret(
			config.awsSecretAccessKey,
			config.applicationId + ":secret",
		),
	};
}

export const createAwsDeployment = async (
	input: Omit<
		typeof awsDeployments.$inferInsert,
		"awsDeploymentId" | "createdAt" | "updatedAt"
	>,
) => {
	const [record] = await db
		.insert(awsDeployments)
		.values({ ...input, updatedAt: new Date(), ...sealAwsCredentials(input) })
		.returning();
	if (!record) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating AWS deployment configuration",
		});
	}
	return record;
};

export const findAwsDeploymentByApplicationId = async (
	applicationId: string,
) => {
	return db.query.awsDeployments.findFirst({
		where: eq(awsDeployments.applicationId, applicationId),
	});
};

export const findAwsDeploymentById = async (awsDeploymentId: string) => {
	const record = await db.query.awsDeployments.findFirst({
		where: eq(awsDeployments.awsDeploymentId, awsDeploymentId),
	});
	if (!record) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "AWS deployment not found",
		});
	}
	return record;
};

export const updateAwsDeployment = async (
	awsDeploymentId: string,
	data: Partial<typeof awsDeployments.$inferInsert>,
	lease?: Date,
	expected?: Date,
) => {
	const changesKeys =
		data.awsAccessKeyId !== undefined || data.awsSecretAccessKey !== undefined;
	if (changesKeys) {
		if (!data.awsAccessKeyId || !data.awsSecretAccessKey)
			throw new Error("Both AWS credentials are required");
		const current = await findAwsDeploymentById(awsDeploymentId);
		const { applicationId } = current;
		expected ??= current.updatedAt;
		if (
			current.cfStackName ||
			current.cfStackId ||
			current.route53HostedZoneId ||
			current.cloudfrontDistributionId
		) {
			if (
				data.awsRegion !== current.awsRegion ||
				data.subdomain !== current.subdomain ||
				data.parentDomain !== current.parentDomain ||
				(data.s3BucketName &&
					current.s3BucketName &&
					data.s3BucketName !== current.s3BucketName)
			)
				throw new Error(
					"Clean up the existing AWS resources before changing region, DNS or bucket",
				);
			data.s3BucketName ??= current.s3BucketName;
			if (current.cfStackId) {
				const client = new CloudFormationClient({
					region: current.awsRegion,
					credentials: {
						accessKeyId: data.awsAccessKeyId,
						secretAccessKey: data.awsSecretAccessKey,
					},
				});
				const { Stacks } = await client.send(
					new DescribeStacksCommand({ StackName: current.cfStackId }),
				);
				if (
					Stacks?.[0]?.StackId !== current.cfStackId ||
					!Stacks[0].Tags?.some(
						(t) =>
							t.Key === "DokployDeployment" &&
							t.Value === current.awsDeploymentId,
					)
				)
					throw new Error(
						"New credentials must access the original deployment stack",
					);
			} else if (data.awsAccessKeyId !== credentials(current).accessKeyId) {
				throw new Error(
					"Verify the reserved stack before switching AWS credentials",
				);
			}
		}
		Object.assign(
			data,
			sealAwsCredentials({
				applicationId,
				awsAccessKeyId: data.awsAccessKeyId,
				awsSecretAccessKey: data.awsSecretAccessKey,
			}),
		);
	}
	const lock = changesKeys || data.status === "provisioning";
	const [updated] = await db
		.update(awsDeployments)
		.set({ ...data, updatedAt: lease && !data.status ? lease : new Date() })
		.where(
			and(
				eq(awsDeployments.awsDeploymentId, awsDeploymentId),
				expected ? eq(awsDeployments.updatedAt, expected) : undefined,
				lease
					? and(
							eq(awsDeployments.status, "provisioning"),
							eq(awsDeployments.updatedAt, lease),
						)
					: lock
						? or(
								ne(awsDeployments.status, "provisioning"),
								lt(awsDeployments.updatedAt, new Date(Date.now() - 3600000)),
							)
						: undefined,
			),
		)
		.returning();
	if (!updated)
		throw new TRPCError({
			code: "CONFLICT",
			message: "Deployment busy or no longer available",
		});
	return updated;
};

export const removeAwsDeployment = async (awsDeploymentId: string) => {
	return db.transaction(async (tx) => {
		const [config] = await tx
			.select()
			.from(awsDeployments)
			.where(eq(awsDeployments.awsDeploymentId, awsDeploymentId))
			.for("update");
		if (
			!config ||
			config.status === "provisioning" ||
			config.cfStackId ||
			config.cloudfrontDistributionId ||
			config.route53HostedZoneId
		)
			throw new TRPCError({
				code: "CONFLICT",
				message:
					"Keep provisioned AWS settings for reuse. Switch to server deployments to stop publishing. Manage stack and DNS cleanup separately.",
			});
		if (config.cfStackName) {
			// A name is reserved before CreateStack. Only an explicit absence is safe.
			try {
				await makeCFn(config).send(
					new DescribeStacksCommand({ StackName: config.cfStackName }),
				);
				throw new Error("A stack still exists for this deployment");
			} catch (error) {
				if (!stackMissing(error)) throw error;
			}
		}
		await tx
			.update(applications)
			.set({ deploymentTarget: "server" })
			.where(eq(applications.applicationId, config.applicationId));
		await tx
			.delete(awsDeployments)
			.where(eq(awsDeployments.awsDeploymentId, awsDeploymentId));
		return config;
	});
};

// ---------------------------------------------------------------------------
// AWS client factories
// ---------------------------------------------------------------------------

const makeCFn = (config: AwsDeployment) =>
	new CloudFormationClient({
		region: config.awsRegion,
		credentials: credentials(config),
	});

const makeS3 = (config: AwsDeployment) =>
	new S3Client({
		region: config.awsRegion,
		credentials: credentials(config),
	});

const makeCF = (config: AwsDeployment) =>
	new CloudFrontClient({
		region: "us-east-1",
		credentials: credentials(config),
	});

const makeR53 = (config: AwsDeployment) =>
	new Route53Client({
		region: "us-east-1",
		credentials: credentials(config),
	});

// ---------------------------------------------------------------------------
// CloudFormation stack deploy / teardown
// ---------------------------------------------------------------------------

/** Terminal stack statuses that end polling. */
const CF_TERMINAL = new Set([
	"CREATE_COMPLETE",
	"UPDATE_COMPLETE",
	"DELETE_COMPLETE",
	"CREATE_FAILED",
	"DELETE_FAILED",
	"ROLLBACK_COMPLETE",
	"ROLLBACK_FAILED",
	"UPDATE_ROLLBACK_COMPLETE",
	"UPDATE_ROLLBACK_FAILED",
]);

/** Statuses that indicate a failure. */
const CF_FAILED = new Set([
	"CREATE_FAILED",
	"DELETE_FAILED",
	"ROLLBACK_COMPLETE",
	"ROLLBACK_FAILED",
	"UPDATE_ROLLBACK_COMPLETE",
	"UPDATE_ROLLBACK_FAILED",
]);

/**
 * Poll a CloudFormation stack until it reaches a terminal state.
 * Throws on failure states.
 */
async function waitForStack(
	cfn: CloudFormationClient,
	stackName: string,
	logFn: (msg: string) => void | Promise<void>,
): Promise<void> {
	for (let attempt = 0; attempt < 300; attempt++) {
		await new Promise((r) => setTimeout(r, 6000)); // poll every 6 s
		const { Stacks } = await cfn.send(
			new DescribeStacksCommand({ StackName: stackName }),
		);
		const status = Stacks?.[0]?.StackStatus ?? "UNKNOWN";
		await logFn(`[AWS] Stack status: ${status}`);
		if (CF_TERMINAL.has(status)) {
			if (CF_FAILED.has(status)) {
				const reason = Stacks?.[0]?.StackStatusReason ?? "";
				throw new Error(
					`CloudFormation stack "${stackName}" failed (${status})${reason ? `: ${reason}` : ""}`,
				);
			}
			if (status === "DELETE_COMPLETE")
				throw new Error("Stack deleted during provisioning");
			return;
		}
	}
	throw new Error("CloudFormation operation timed out");
}

function stackMissing(error: unknown) {
	return (
		error instanceof Error &&
		error.name === "ValidationError" &&
		error.message.includes("does not exist")
	);
}

/**
 * Create or update a CloudFormation stack from a synthesized CDK template.
 * Waits for the operation to complete and returns the stack outputs.
 */
async function deployCloudFormationStack(
	config: AwsDeployment,
	stackName: string,
	templateBody: string,
	logFn: (msg: string) => void | Promise<void>,
): Promise<Output[]> {
	const cfn = makeCFn(config);

	// Check whether the stack already exists
	let stack: Stack | undefined;
	try {
		const { Stacks } = await cfn.send(
			new DescribeStacksCommand({ StackName: stackName }),
		);
		stack = Stacks?.[0];
	} catch (error) {
		if (!stackMissing(error)) throw error;
	}
	if (!stack && config.cfStackId)
		throw new Error("Original stack is unavailable");

	const tags = [{ Key: "DokployDeployment", Value: config.awsDeploymentId }];
	if (
		stack &&
		(!stack.StackId ||
			(config.cfStackId
				? stack.StackId !== config.cfStackId
				: stack.StackName !== config.cfStackName ||
					stack.StackName !== stackName) ||
			!stack.Tags?.some(
				(t) => t.Key === tags[0]?.Key && t.Value === config.awsDeploymentId,
			))
	)
		throw new Error("Existing stack does not belong to this deployment");
	let arn = stack?.StackId;
	if (arn && !config.cfStackId)
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackId: arn },
			config.updatedAt,
		);
	// A failed initial create cannot be updated. Never remove a working stack
	// or a stack whose identity has changed since DescribeStacks.
	if (stack?.StackStatus === "ROLLBACK_COMPLETE") {
		if (!stack.StackId || stackName !== config.cfStackName)
			throw new Error("Cannot verify failed stack identity");
		const target = { StackName: stack.StackId };
		await cfn.send(new DeleteStackCommand(target));
		await waitUntilStackDeleteComplete(
			{ client: cfn, maxWaitTime: 900 },
			target,
		);
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackId: null },
			config.updatedAt,
		);
		stack = undefined;
	}

	if (stack) {
		await logFn("[AWS] Updating existing CloudFormation stack…");
		try {
			await cfn.send(
				new UpdateStackCommand({
					StackName: arn,
					Tags: tags,
					TemplateBody: templateBody,
					Capabilities: ["CAPABILITY_IAM", "CAPABILITY_AUTO_EXPAND"],
				}),
			);
		} catch (err: any) {
			// CloudFormation throws ValidationError when there are no changes —
			// treat this as success so we can still read the current outputs.
			if (
				err?.name === "ValidationError" &&
				err?.message?.includes("No updates are to be performed")
			) {
				await logFn(
					"[AWS] No infrastructure changes detected — skipping update",
				);
				if (
					stack.StackStatus === "UPDATE_ROLLBACK_COMPLETE" ||
					stack.StackStatus === "UPDATE_COMPLETE" ||
					stack.StackStatus === "CREATE_COMPLETE"
				)
					return stack.Outputs ?? [];
			} else {
				throw err;
			}
		}
	} else {
		await logFn("[AWS] Creating new CloudFormation stack…");
		const created = await cfn.send(
			new CreateStackCommand({
				Tags: tags,
				StackName: stackName,
				TemplateBody: templateBody,
				Capabilities: ["CAPABILITY_IAM", "CAPABILITY_AUTO_EXPAND"],
				OnFailure: "ROLLBACK",
			}),
		);
		arn = created.StackId;
		if (!arn) throw new Error("Missing stack ARN");
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackId: arn },
			config.updatedAt,
		);
	}
	if (!arn) throw new Error("Missing stack identity");
	await waitForStack(cfn, arn, logFn);

	const { Stacks } = await cfn.send(
		new DescribeStacksCommand({ StackName: arn }),
	);
	return Stacks?.[0]?.Outputs ?? [];
}

// ---------------------------------------------------------------------------
// Route 53 – automatic subdomain creation (direct SDK)
// ---------------------------------------------------------------------------

/**
 * Auto-discover the Route 53 hosted zone for a given fully-qualified domain
 * and create an A-alias record pointing to a CloudFront domain.
 *
 * Zone discovery walks up the subdomain tree until a matching hosted zone is
 * found in the account (e.g. "app.sub.example.com" → tries "sub.example.com"
 * then "example.com").
 */
export const provisionRoute53Subdomain = async (
	config: AwsDeployment,
	subdomain: string,
	cloudfrontDomainName: string,
): Promise<{ hostedZoneId: string }> => {
	const r53 = makeR53(config);
	const normalize = (name: string) => name.toLowerCase().replace(/\.$/, "");
	const host = normalize(subdomain);
	let hostedZoneId: string | undefined;
	let longest = 0;
	let marker: string | undefined;
	do {
		const page = await r53.send(
			new ListHostedZonesCommand({ Marker: marker, MaxItems: 100 }),
		);
		for (const zone of page.HostedZones ?? []) {
			if (!zone.Id || !zone.Name || zone.Config?.PrivateZone) continue;
			const suffix = normalize(zone.Name);
			if (
				(host === suffix || host.endsWith("." + suffix)) &&
				suffix.length > longest
			) {
				longest = suffix.length;
				hostedZoneId = zone.Id.replace("/hostedzone/", "");
			}
		}
		marker = page.NextMarker;
	} while (marker);

	if (!hostedZoneId) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Could not find a Route 53 hosted zone for "${subdomain}". Ensure the parent domain is hosted in Route 53 under the provided AWS account.`,
		});
	}

	const records = await r53.send(
		new ListResourceRecordSetsCommand({
			HostedZoneId: hostedZoneId,
			StartRecordName: host,
			StartRecordType: "A",
			MaxItems: 1,
		}),
	);
	const existing = records.ResourceRecordSets?.[0];
	if (
		existing?.Name &&
		normalize(existing.Name) === host &&
		existing.Type === "A"
	) {
		if (
			!existing.SetIdentifier &&
			normalize(existing.AliasTarget?.DNSName ?? "") ===
				normalize(cloudfrontDomainName)
		)
			return { hostedZoneId };
		throw new Error("DNS name already belongs to another target");
	}
	await r53.send(
		new ChangeResourceRecordSetsCommand({
			HostedZoneId: hostedZoneId,
			ChangeBatch: {
				Changes: [
					{
						Action: "CREATE",
						ResourceRecordSet: {
							Name: subdomain,
							Type: "A",
							AliasTarget: {
								// CloudFront's fixed hosted zone ID (globally constant)
								HostedZoneId: "Z2FDTNDATAQYW2",
								DNSName: cloudfrontDomainName,
								EvaluateTargetHealth: false,
							},
						},
					},
				],
			},
		}),
	);

	return { hostedZoneId };
};

// ---------------------------------------------------------------------------
// Full provisioning (orchestrator)
// ---------------------------------------------------------------------------

/**
 * Provision all AWS infrastructure for a static site:
 *   1. Synthesize CDK stack → CloudFormation template (in-process, no CLI)
 *   2. Create / update CloudFormation stack  → S3 bucket + CloudFront distribution
 *   3. Read stack outputs → persist resource IDs to DB
 *   4. Optionally create Route 53 A-alias record (direct SDK)
 *
 * On retry the same stack name and bucket name are reused, so CloudFormation
 * simply performs an idempotent update.
 */
export const provisionExpired = (config: AwsDeployment) =>
	config.status === "provisioning" &&
	config.updatedAt.getTime() < Date.now() - 3600000;
export const provisionAWSInfrastructure = async (
	awsDeploymentId: string,
	appName: string,
	logFn: (msg: string) => void | Promise<void> = console.log,
	expected?: Date,
): Promise<AwsDeployment> => {
	const config = await updateAwsDeployment(
		awsDeploymentId,
		{
			status: "provisioning",
		},
		undefined,
		expected,
	);
	const save = (data: Partial<typeof awsDeployments.$inferInsert>) =>
		updateAwsDeployment(awsDeploymentId, data, config.updatedAt);

	try {
		// Derive safe, URL-friendly name fragments
		const safeApp =
			appName
				.slice(0, 38)
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "") || "site";
		const shortId = createHash("sha256")
			.update(config.awsDeploymentId)
			.digest("hex")
			.slice(0, 16);

		// CloudFormation stack name must start with a letter, max 128 chars
		const stackName = config.cfStackName ?? `dokploy-${safeApp}-${shortId}`;
		// S3 bucket name: globally unique, same derivation
		const bucketName = config.s3BucketName ?? `dokploy-${safeApp}-${shortId}`;

		// Resolve effective subdomain (explicit > auto-generated > none)
		let effectiveSubdomain = config.subdomain ?? null;
		if (!effectiveSubdomain && config.parentDomain) {
			effectiveSubdomain = `${safeApp}.${config.parentDomain}`;
			await save({
				subdomain: effectiveSubdomain,
			});
			await logFn(`[AWS] Auto-generated subdomain: ${effectiveSubdomain}`);
		}

		// ── Step 1: CDK synthesis (in-process, no CLI required) ───────────────
		await logFn("[AWS] Synthesizing CDK stack → CloudFormation template…");
		const templateBody = synthesizeStaticSiteTemplate({
			stackName,
			bucketName,
			domain: effectiveSubdomain ?? undefined,
			certificateArn: config.certificateArn ?? undefined,
		});
		await logFn("[AWS] Synthesis complete");
		// Reserve only after local validation, before the first AWS mutation.
		credentials(config);
		await save({ cfStackName: stackName });

		// ── Step 2: Deploy via CloudFormation ─────────────────────────────────
		await logFn("[AWS] Deploying CloudFormation stack (S3 + CloudFront)…");
		const outputs = await deployCloudFormationStack(
			config,
			stackName,
			templateBody,
			logFn,
		);

		// ── Step 3: Read stack outputs ────────────────────────────────────────
		const out = Object.fromEntries(
			outputs
				.filter((o) => o.OutputKey && o.OutputValue)
				.map((o) => [o.OutputKey!, o.OutputValue!]),
		);

		const cloudfrontDomain = out.CloudFrontDomain;
		if (
			out.BucketName !== bucketName ||
			!out.DistributionId?.trim() ||
			!cloudfrontDomain?.trim()
		)
			throw new Error("Missing or inconsistent stack outputs");
		await save({
			s3BucketName: bucketName,
			cloudfrontDistributionId: out.DistributionId,
			cloudfrontDomainName: cloudfrontDomain,
		});
		await logFn(`[AWS] Stack deployed — CloudFront: ${cloudfrontDomain}`);

		// ── Step 4: Route 53 (direct SDK, needs runtime zone discovery) ───────
		if (effectiveSubdomain) {
			await logFn(`[AWS] Creating Route 53 record for ${effectiveSubdomain}…`);
			const { hostedZoneId } = await provisionRoute53Subdomain(
				config,
				effectiveSubdomain,
				cloudfrontDomain,
			);
			await save({
				route53HostedZoneId: hostedZoneId,
			});
			await logFn(
				`[AWS] ${effectiveSubdomain} → ${cloudfrontDomain} (DNS active in ~60s)`,
			);
		}

		const active = await save({
			status: "active",
			provisioningLog: null,
		});
		await logFn("[AWS] Infrastructure provisioning complete ✓");
		return active;
	} catch (err) {
		const cause = err instanceof Error ? err.message : "";
		const message = cause.startsWith("Could not find a Route 53 hosted zone")
			? "No matching public Route 53 hosted zone. Check the domain and AWS account."
			: cause.startsWith("Configure DOKPLOY_AWS_ENCRYPTION_KEY")
				? "Configure DOKPLOY_AWS_ENCRYPTION_KEY on the server."
				: [
							"DNS name already belongs to another target",
							"Existing stack does not belong to this deployment",
							"CloudFormation operation timed out",
						].includes(cause)
					? cause
					: "Provisioning failed. Check the CloudFormation events and deployment settings.";
		try {
			await save({ status: "error", provisioningLog: message });
		} catch {
			console.warn("Could not record provisioning failure");
		}
		try {
			await logFn("[AWS] " + message);
		} catch {
			console.warn("Could not log provisioning failure");
		}
		throw err;
	}
};

// ---------------------------------------------------------------------------
// File upload to S3
// ---------------------------------------------------------------------------

async function collectFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const results: string[] = [];
	for (const entry of entries) {
		if (entry.name.includes("\\"))
			throw new Error("Invalid static output path");
		const full = path.join(dir, entry.name);
		if (
			(entry.name.startsWith(".") &&
				!(entry.isDirectory() && entry.name === ".well-known")) ||
			/^(?:secrets?|credentials?|id_rsa|id_ed25519|node_modules)(?:[.-]|$)|\.(?:pem|key|p12|pfx|jks|env|sql|sqlite|bak)$/i.test(
				entry.name,
			)
		)
			throw new Error("Refusing sensitive or hidden static output");
		if (entry.isDirectory()) {
			results.push(...(await collectFiles(full)));
		} else if (entry.isFile()) {
			results.push(full);
		} else {
			throw new Error("Unsupported static output entry");
		}
	}
	return results;
}

async function inBatches(keys: string[], run: (key: string) => Promise<void>) {
	for (let i = 0; i < keys.length; i += 8) {
		const results = await Promise.allSettled(keys.slice(i, i + 8).map(run));
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}
}

/** Upload replacements before pruning obsolete assets. */
export const syncStaticFilesWithS3 = async (
	config: AwsDeployment,
	localDir: string,
	logFn: (msg: string) => void | Promise<void> = console.log,
): Promise<void> => {
	const s3 = makeS3(config);
	const bucketName = config.s3BucketName;
	if (!bucketName) {
		throw new Error("S3 bucket name not configured — run provisioning first");
	}

	// ── Step 1: Collect local file keys ───────────────────────────────────
	const localFiles = await collectFiles(localDir);
	if (
		path.resolve("/workspace", config.publishDirectory?.trim() || "dist") ===
		"/workspace"
	) {
		const allowed =
			/\.(?:html?|css|js|mjs|svg|png|webp|avif|jpe?g|gif|ico|woff2?|ttf|otf|webmanifest|mp[34]|webm|wasm|ogg|pdf)$/i;
		if (
			localFiles.some(
				(f) =>
					!allowed.test(f) &&
					![
						".well-known/assetlinks.json",
						".well-known/apple-app-site-association",
						".well-known/security.txt",
					].includes(path.relative(localDir, f)) &&
					!["robots.txt", "sitemap.xml", "manifest.json"].includes(
						path.relative(localDir, f),
					),
			)
		)
			throw new Error(
				"Publish only site assets or choose a dedicated output directory",
			);
	}
	const localKeys = new Set(
		localFiles.map((f) => path.relative(localDir, f).replace(/\\/g, "/")),
	);

	if (!localFiles.length)
		throw new Error("Refusing to publish an empty directory");
	if (!localKeys.has("index.html"))
		throw new Error("Static site requires index.html at the publish root");
	// ── Step 2: List all existing S3 keys (paginated) ─────────────────────
	const existingKeys = new Set<string>();
	let continuationToken: string | undefined;
	do {
		const res = await s3.send(
			new ListObjectsV2Command({
				Bucket: bucketName,
				ContinuationToken: continuationToken,
			}),
		);
		for (const obj of res.Contents ?? []) {
			if (obj.Key) existingKeys.add(obj.Key);
		}
		continuationToken = res.NextContinuationToken;
	} while (continuationToken);

	// Check ownership before the first write, including keys we will replace.
	const staleKeys: string[] = [];
	const versions = new Map<string, string>();
	await inBatches([...existingKeys], async (key) => {
		const object = await s3.send(
			new HeadObjectCommand({ Bucket: bucketName, Key: key }),
		);
		if (localKeys.has(key)) {
			if (object.Metadata?.dokploy !== config.awsDeploymentId || !object.ETag)
				throw new Error("Refusing to replace an unowned S3 object");
			versions.set(key, object.ETag);
		} else if (object.Metadata?.dokploy === config.awsDeploymentId)
			staleKeys.push(key);
	});
	await logFn(
		`[AWS] Uploading ${localFiles.length} files to s3://${bucketName}…`,
	);
	const publish = async (key: string) => {
		const filePath = path.join(localDir, key);
		const version = versions.get(key);
		await new Upload({
			client: s3,
			params: {
				Bucket: bucketName,
				Key: key,
				Body: createReadStream(filePath),
				ContentType: mime.lookup(filePath) || "application/octet-stream",
				Metadata: { dokploy: config.awsDeploymentId },
				...(version ? { IfMatch: version } : { IfNoneMatch: "*" }),
			},
		}).done();
	};
	await inBatches(
		[...localKeys].filter((k) => k !== "index.html"),
		publish,
	);
	await publish("index.html");
	if (staleKeys.length > 0) {
		await logFn(
			`[AWS] Removing ${staleKeys.length} stale file(s) from s3://${bucketName}…`,
		);
		// DeleteObjects accepts max 1000 keys per request
		for (let i = 0; i < staleKeys.length; i += 1000) {
			const batch = staleKeys.slice(i, i + 1000);
			const deletion = await s3.send(
				new DeleteObjectsCommand({
					Bucket: bucketName,
					Delete: {
						Objects: batch.map((Key) => ({ Key })),
						Quiet: true,
					},
				}),
			);
			if (deletion.Errors?.length)
				throw new Error("S3 failed to remove stale files");
		}
		await logFn(`[AWS] Removed ${staleKeys.length} stale file(s)`);
	}

	await logFn(
		`[AWS] Sync complete — ${localFiles.length} uploaded, ${staleKeys.length} removed`,
	);
};

/** Invalidate the CloudFront cache for all paths. */
export const invalidateCloudFrontCache = async (
	config: AwsDeployment,
	logFn: (msg: string) => void | Promise<void> = console.log,
): Promise<void> => {
	if (!config.cloudfrontDistributionId)
		throw new Error("Missing distribution ID");

	const cf = makeCF(config);
	await cf.send(
		new CreateInvalidationCommand({
			DistributionId: config.cloudfrontDistributionId,
			InvalidationBatch: {
				CallerReference: `dokploy-deploy-${Date.now()}`,
				Paths: { Quantity: 1, Items: ["/*"] },
			},
		}),
	);
	await logFn("[AWS] CloudFront cache invalidated");
};

// ---------------------------------------------------------------------------
// Main deploy function
// ---------------------------------------------------------------------------

/**
 * Full deploy cycle for an AWS static site:
 *   1. Ensure infrastructure is provisioned (CDK → CloudFormation → Route 53)
 *   2. Sync static files: upload new/changed files, then remove stale objects
 *   3. Invalidate CloudFront cache
 */
export const deployStaticToAWS = async (
	snapshot: AwsDeployment,
	appName: string,
	localPublishDir: string,
	logFn: (msg: string) => void | Promise<void> = console.log,
): Promise<void> => {
	let config = snapshot;
	if (
		config.status !== "active" ||
		!config.s3BucketName ||
		!config.cloudfrontDistributionId ||
		!config.cloudfrontDomainName
	) {
		config = await provisionAWSInfrastructure(
			config.awsDeploymentId,
			appName,
			logFn,
			config.updatedAt,
		);
	}
	// Hold a database row lock through publication across all deployment workers.
	await db.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(awsDeployments)
			.where(eq(awsDeployments.awsDeploymentId, config.awsDeploymentId))
			.for("update", { noWait: true });
		if (
			!locked ||
			locked.status !== "active" ||
			locked.applicationId !== config.applicationId ||
			locked.updatedAt.getTime() !== config.updatedAt.getTime()
		)
			throw new Error(
				"AWS settings changed during build. Rebuild before publishing.",
			);
		await syncStaticFilesWithS3(locked, localPublishDir, logFn);
		await invalidateCloudFrontCache(locked, logFn);
	});

	const liveUrl = config.subdomain
		? `https://${config.subdomain}`
		: config.cloudfrontDomainName
			? `https://${config.cloudfrontDomainName}`
			: "(CloudFront domain pending)";
	await logFn(`[AWS] Site live at: ${liveUrl}`);
};
