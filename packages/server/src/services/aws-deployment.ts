/**
 * AWS Static Deployment Service
 *
 * Handles automatic provisioning and deployment of static sites to:
 *   - AWS S3 + CloudFront  (via CDK synthesis → CloudFormation)
 *   - AWS Route 53          (automatic subdomain creation, direct SDK)
 *
 * Infrastructure lifecycle:
 *   provision  → synthesize CDK stack → deploy CloudFormation → create Route 53 record
 *   deploy     → upload → invalidate CloudFront cache → prune stale files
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
	GetDistributionCommand,
	waitUntilInvalidationCompleted,
} from "@aws-sdk/client-cloudfront";
import {
	ChangeResourceRecordSetsCommand,
	ListHostedZonesCommand,
	ListResourceRecordSetsCommand,
	Route53Client,
} from "@aws-sdk/client-route-53";
import {
	DeleteObjectCommand,
	GetObjectTaggingCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectTaggingCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { db } from "@dokploy/server/db";
import {
	applications,
	awsDeployments,
	deployments,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull, lt, ne, or } from "drizzle-orm";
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
	const key = storageKey();
	try {
		const bytes = Buffer.from(value, "base64");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			bytes.subarray(0, 12),
		);
		decipher.setAAD(Buffer.from(context));
		decipher.setAuthTag(bytes.subarray(-16));
		return Buffer.concat([
			decipher.update(bytes.subarray(12, -16)),
			decipher.final(),
		]).toString("utf8");
	} catch {
		throw new Error(
			"Cannot decrypt AWS credentials. Check DOKPLOY_AWS_ENCRYPTION_KEY or re-enter credentials.",
		);
	}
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
	let expectedVersion = expected;
	const changesKeys =
		data.awsAccessKeyId !== undefined || data.awsSecretAccessKey !== undefined;
	if (changesKeys) {
		if (!data.awsAccessKeyId || !data.awsSecretAccessKey)
			throw new Error("Both AWS credentials are required");
		const current = await findAwsDeploymentById(awsDeploymentId);
		const { applicationId } = current;
		expectedVersion ??= current.updatedAt;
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
				if (current.cloudfrontDistributionId || current.route53HostedZoneId)
					throw new Error(
						"Verify existing resources before switching AWS credentials",
					);
				await verifyStackRemoved(current);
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
				expectedVersion
					? eq(awsDeployments.updatedAt, expectedVersion)
					: undefined,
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

async function verifyStackRemoved(config: AwsDeployment) {
	const target = config.cfStackId ?? config.cfStackName;
	if (!target) return;
	try {
		const { Stacks } = await makeCFn(config).send(
			new DescribeStacksCommand({ StackName: target }),
		);
		// AWS retains deleted stacks by ARN for 90 days.
		const stack = Stacks?.[0];
		if (
			config.cfStackId &&
			stack?.StackId === config.cfStackId &&
			stack.StackStatus === "DELETE_COMPLETE"
		)
			return;
		throw new Error("A stack still exists for this deployment");
	} catch (error) {
		if (!stackMissing(error)) throw error;
	}
}

async function verifyResourcesRemoved(config: AwsDeployment) {
	await verifyStackRemoved(config);
	if (config.cloudfrontDistributionId) {
		try {
			await makeCF(config).send(
				new GetDistributionCommand({ Id: config.cloudfrontDistributionId }),
			);
			throw new Error("CloudFront distribution still exists");
		} catch (error) {
			if (!(error instanceof Error && error.name === "NoSuchDistribution"))
				throw error;
		}
	}
	if (config.route53HostedZoneId) {
		if (!config.subdomain)
			throw new Error("Cannot verify the original DNS name");
		const host = config.subdomain.toLowerCase().replace(/\.$/, "");
		try {
			const { ResourceRecordSets } = await makeR53(config).send(
				new ListResourceRecordSetsCommand({
					HostedZoneId: config.route53HostedZoneId,
					StartRecordName: host,
					StartRecordType: "A",
					MaxItems: 1,
				}),
			);
			if (!ResourceRecordSets) throw new Error("Cannot verify DNS cleanup");
			const record = ResourceRecordSets[0];
			if (
				record?.Type === "A" &&
				record.Name?.toLowerCase().replace(/\.$/, "") === host
			)
				throw new Error("Route 53 record still exists");
		} catch (error) {
			if (!(error instanceof Error && error.name === "NoSuchHostedZone"))
				throw error;
		}
	}
	// The stack intentionally retains the S3 bucket. Never delete its contents here.
}

/**
 * Deleting an application or project cascades to its AWS record, the only place
 * that knows which live resources belong to it. Refuse until they are gone.
 */
export async function assertAwsResourcesRemoved(applicationIds: string[]) {
	for (const applicationId of applicationIds) {
		const config = await findAwsDeploymentByApplicationId(applicationId);
		if (!config) continue;
		try {
			if (config.status === "provisioning" && !provisionExpired(config))
				throw new Error("AWS provisioning is still running");
			await verifyResourcesRemoved(config);
		} catch (cause) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message:
					"This would leave an AWS static site online. Remove its Route 53 record and CloudFormation stack in AWS first. If they are already gone, check the saved AWS credentials and try again.",
				cause,
			});
		}
	}
}

export const removeAwsDeployment = async (awsDeploymentId: string) => {
	return db.transaction(async (tx) => {
		const [config] = await tx
			.select()
			.from(awsDeployments)
			.where(eq(awsDeployments.awsDeploymentId, awsDeploymentId))
			.for("update");
		if (!config || config.status === "provisioning")
			throw new TRPCError({
				code: "CONFLICT",
				message: "Deployment busy or no longer available",
			});
		await verifyResourcesRemoved(config);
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
		if (!stack) throw new Error("Cannot verify stack identity");
	} catch (error) {
		if (!stackMissing(error)) throw error;
	}
	const tags = [{ Key: "DokployDeployment", Value: config.awsDeploymentId }];
	const owned = (candidate: Stack) =>
		candidate.Tags?.some(
			(t) =>
				t.Key === "DokployDeployment" && t.Value === config.awsDeploymentId,
		);
	if (!stack && config.cfStackId) {
		// A rollback deletion can finish after the waiter times out. A name
		// lookup no longer finds it, but the ARN still identifies the deleted stack.
		if (
			config.cfStackName !== stackName ||
			config.cloudfrontDistributionId ||
			config.route53HostedZoneId
		)
			throw new Error("Original stack is unavailable");
		const { Stacks } = await cfn.send(
			new DescribeStacksCommand({ StackName: config.cfStackId }),
		);
		const prior = Stacks?.[0];
		if (
			!prior ||
			prior.StackId !== config.cfStackId ||
			prior.StackName !== stackName ||
			prior.StackStatus !== "DELETE_COMPLETE" ||
			!owned(prior)
		)
			throw new Error("Cannot verify deletion of the original stack");
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackId: null },
			config.updatedAt,
		);
	}

	if (
		stack &&
		(!stack.StackId ||
			(config.cfStackId
				? stack.StackId !== config.cfStackId
				: stack.StackName !== config.cfStackName ||
					stack.StackName !== stackName) ||
			!owned(stack))
	)
		throw new Error("Existing stack does not belong to this deployment");
	// Persist only after a successful ownership check or confirmed absence.
	// A failed initial login must not reserve a name. Keep the reservation
	// if CreateStack is sent but its response is lost.
	if (!config.cfStackName)
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackName: stackName },
			config.updatedAt,
		);
	let arn = stack?.StackId;
	if (arn && !config.cfStackId)
		await updateAwsDeployment(
			config.awsDeploymentId,
			{ cfStackId: arn },
			config.updatedAt,
		);
	// A failed initial create cannot be updated. Never remove a working stack
	// or a stack whose identity has changed since DescribeStacks.
	if (
		stack &&
		(stack.StackStatus === "ROLLBACK_COMPLETE" ||
			stack.StackStatus === "CREATE_FAILED" ||
			stack.StackStatus === "ROLLBACK_FAILED")
	) {
		if (
			!stack.StackId ||
			stack.StackName !== stackName ||
			stackName !== config.cfStackName ||
			config.cloudfrontDistributionId ||
			config.route53HostedZoneId
		)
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
		if (stack.StackStatus?.endsWith("_IN_PROGRESS"))
			throw new Error(
				"CloudFormation operation still in progress. Retry after it finishes.",
			);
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

	// Never overwrite a zone reservation on retry. An earlier CREATE may
	// have succeeded even if its response did not reach this worker.
	if (config.route53HostedZoneId && config.route53HostedZoneId !== hostedZoneId)
		throw new Error("The original Route 53 hosted zone no longer matches");
	const records = await r53.send(
		new ListResourceRecordSetsCommand({
			HostedZoneId: hostedZoneId,
			StartRecordName: host,
			StartRecordType: "A",
			MaxItems: 1,
		}),
	);
	const existing = records.ResourceRecordSets?.[0];
	const occupied =
		existing?.Name &&
		normalize(existing.Name) === host &&
		existing.Type === "A";
	if (
		occupied &&
		(existing.SetIdentifier ||
			normalize(existing.AliasTarget?.DNSName ?? "") !==
				normalize(cloudfrontDomainName))
	)
		throw new Error("DNS name already belongs to another target");
	// Persist under the provisioning lease before mutating Route 53. A lost
	// response must not let cleanup skip this record.
	await updateAwsDeployment(
		config.awsDeploymentId,
		{ route53HostedZoneId: hostedZoneId },
		config.updatedAt,
	);
	if (occupied) return { hostedZoneId };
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
// Only known, non-sensitive diagnostics may reach the database and build logs.
function provisioningMessage(error: unknown) {
	const cause = error instanceof Error ? error.message : "";
	if (cause.startsWith("Could not find a Route 53 hosted zone"))
		return "No matching public Route 53 hosted zone. Check the domain and AWS account.";
	if (cause.startsWith("Configure DOKPLOY_AWS_ENCRYPTION_KEY"))
		return "Configure DOKPLOY_AWS_ENCRYPTION_KEY on the server.";
	if (
		[
			"DNS name already belongs to another target",
			"The original Route 53 hosted zone no longer matches",
			"Existing stack does not belong to this deployment",
			"CloudFormation operation timed out",
			"Original stack is unavailable",
			"New credentials must access the original deployment stack",
			"Cannot verify stack identity",
			"Cannot verify failed stack identity",
			"Cannot verify deletion of the original stack",
			"Missing or inconsistent stack outputs",
			"Missing stack ARN",
			"Missing stack identity",
			"Stack deleted during provisioning",
			"CloudFormation operation still in progress. Retry after it finishes.",
			"Cannot decrypt AWS credentials. Check DOKPLOY_AWS_ENCRYPTION_KEY or re-enter credentials.",
		].includes(cause)
	)
		return cause;
	const status = cause.match(
		/^CloudFormation stack "[^"]+" failed \(([A-Z_]+)\)/,
	)?.[1];
	if (status && CF_FAILED.has(status))
		return `CloudFormation stack reached ${status}. Check stack events before retrying.`;
	const name = error instanceof Error ? error.name : "";
	if (
		[
			"InvalidClientTokenId",
			"UnrecognizedClientException",
			"SignatureDoesNotMatch",
			"InvalidAccessKeyId",
			"ExpiredToken",
			"ExpiredTokenException",
			"CredentialsProviderError",
		].some((code) => code === name || code === cause)
	)
		return "AWS rejected the credentials. Check the access key, secret and expiration.";
	if (
		["AccessDenied", "AccessDeniedException", "UnauthorizedOperation"].includes(
			name,
		)
	)
		return "AWS denied access. Check IAM permissions for the deployment account.";
	if (
		["InvalidRegion", "InvalidEndpoint", "UnknownEndpoint"].includes(name) ||
		cause === "Region is missing" ||
		(error instanceof Error && "code" in error && error.code === "ENOTFOUND")
	)
		return "Cannot reach the AWS endpoint. Check the configured region and network.";
	if (name === "ValidationError")
		return "AWS rejected the CloudFormation settings. Check the region, bucket name and stack events.";
	return "Provisioning failed. Check the CloudFormation events and deployment settings.";
}

async function claimProvisioning(awsDeploymentId: string, expected?: Date) {
	try {
		return await updateAwsDeployment(
			awsDeploymentId,
			{ status: "provisioning", provisioningLog: null },
			undefined,
			expected,
		);
	} catch (error) {
		if (error instanceof TRPCError && error.code === "CONFLICT") throw error;
		const message =
			"Could not start AWS provisioning. Check the database connection and retry.";
		// A competing request may already have acquired the lease. Only mark
		// the unchanged snapshot, and surface the error even if storage is down.
		if (expected) {
			try {
				await updateAwsDeployment(
					awsDeploymentId,
					{ status: "error", provisioningLog: message },
					undefined,
					expected,
				);
			} catch {
				console.warn("Could not record AWS provisioning startup failure");
			}
		}
		throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message });
	}
}

// The API acknowledges the request only after acquiring the provisioning lease.
export async function startAWSProvisioning(
	snapshot: AwsDeployment,
	appName: string,
) {
	const config = await claimProvisioning(
		snapshot.awsDeploymentId,
		snapshot.updatedAt,
	);
	void runProvisioning(config, appName, console.log).catch(() =>
		console.warn("AWS provisioning failed. Check the deployment status."),
	);
}

export const provisionAWSInfrastructure = async (
	awsDeploymentId: string,
	appName: string,
	logFn: (msg: string) => void | Promise<void> = console.log,
	expected?: Date,
): Promise<AwsDeployment> =>
	runProvisioning(
		await claimProvisioning(awsDeploymentId, expected),
		appName,
		logFn,
	);

async function runProvisioning(
	config: AwsDeployment,
	appName: string,
	logFn: (msg: string) => void | Promise<void>,
): Promise<AwsDeployment> {
	const { awsDeploymentId } = config;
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
			await provisionRoute53Subdomain(
				config,
				effectiveSubdomain,
				cloudfrontDomain,
			);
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
		const message = provisioningMessage(err);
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
}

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

/** Return deferred cleanup so cached HTML can still load the previous assets. */
export const syncStaticFilesWithS3 = async (
	config: AwsDeployment,
	localDir: string,
	logFn: (msg: string) => void | Promise<void> = console.log,
): Promise<() => Promise<void>> => {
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
	// CloudFront forwards slashless paths unchanged. Publish HTML aliases
	// without shadowing literal files. Prefer flat exports over directory indexes.
	const sources = new Map([...localKeys].map((key) => [key, key]));
	for (const key of localKeys) {
		if (key.endsWith(".html") && key !== "index.html") {
			const alias = key.slice(0, -".html".length);
			if (!localKeys.has(alias)) sources.set(alias, key);
		}
	}
	for (const key of localKeys) {
		if (key.endsWith("/index.html")) {
			const alias = key.slice(0, -"/index.html".length);
			if (!sources.has(alias)) sources.set(alias, key);
		}
	}
	const isPage = (key: string) => /\.html?$/i.test(key);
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
	const stale = new Map<string, string>();
	const assets = new Set<string>();
	const versions = new Map<string, string>();
	await inBatches([...existingKeys], async (key) => {
		const object = await s3
			.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }))
			.catch((error: unknown) => {
				if (
					error instanceof Error &&
					(error.name === "NotFound" ||
						error.name === "NoSuchKey" ||
						("$metadata" in error &&
							(error.$metadata as { httpStatusCode?: number } | undefined)
								?.httpStatusCode === 404))
				)
					return undefined;
				throw error;
			});
		// A concurrent deletion makes this a new key. IfNoneMatch still protects a recreation.
		if (!object) return;
		if (sources.has(key)) {
			if (object.Metadata?.dokploy !== config.awsDeploymentId || !object.ETag)
				throw new Error("Refusing to replace an unowned S3 object");
			versions.set(key, object.ETag);
		} else if (
			object.Metadata?.dokploy === config.awsDeploymentId &&
			object.ETag
		) {
			stale.set(key, object.ETag);
			if (!isPage(key) && object.ContentType?.split(";")[0] !== "text/html")
				assets.add(key);
		}
	});
	await logFn(`[AWS] Uploading ${sources.size} files to s3://${bucketName}…`);
	const publish = async (key: string) => {
		const filePath = path.join(localDir, sources.get(key) ?? key);
		const version = versions.get(key);
		await new Upload({
			client: s3,
			params: {
				Bucket: bucketName,
				Key: key,
				Body: createReadStream(filePath),
				...(isPage(filePath) ? { CacheControl: "no-cache" } : {}),
				ContentType: isPage(filePath)
					? "text/html"
					: mime.lookup(filePath) || "application/octet-stream",
				Metadata: { dokploy: config.awsDeploymentId },
				...(version ? { IfMatch: version } : { IfNoneMatch: "*" }),
			},
		}).done();
	};
	await inBatches(
		[...localKeys].filter((k) => !isPage(k)),
		publish,
	);
	await inBatches(
		[...sources]
			.filter(([key, file]) => key !== "index.html" && isPage(file))
			.map(([key]) => key),
		publish,
	);
	await publish("index.html");
	await logFn(
		`[AWS] Sync complete — ${sources.size} uploaded, ${stale.size} pending cleanup`,
	);
	return async () => {
		let removed = 0;
		await inBatches([...stale.keys()], async (key) => {
			const etag = stale.get(key);
			if (!etag) return;
			// Start the grace period after successful invalidation, not at upload.
			// A new PUT replaces the object's tags if the asset becomes live again.
			if (assets.has(key)) {
				try {
					const object = { Bucket: bucketName, Key: key };
					const { TagSet = [] } = await s3.send(
						new GetObjectTaggingCommand(object),
					);
					const tag = "dokploy-stale-since";
					const since = Number(TagSet.find((t) => t.Key === tag)?.Value);
					if (!Number.isSafeInteger(since) || since <= 0) {
						const keep = TagSet.filter((t) => t.Key !== tag);
						if (keep.length < 10)
							await s3.send(
								new PutObjectTaggingCommand({
									...object,
									Tagging: {
										TagSet: [...keep, { Key: tag, Value: String(Date.now()) }],
									},
								}),
							);
						return;
					}
					if (Date.now() - since < 24 * 60 * 60 * 1000) return;
				} catch (error) {
					if (!(error instanceof Error) || error.name !== "AccessDenied")
						throw error;
					await logFn(
						"[AWS] Retaining stale asset. Grant s3:GetObjectTagging and s3:PutObjectTagging for delayed cleanup.",
					);
					return;
				}
			}
			await s3.send(
				new DeleteObjectCommand({
					Bucket: bucketName,
					Key: key,
					IfMatch: etag,
				}),
			);
			removed++;
		});
		if (removed) await logFn(`[AWS] Removed ${removed} stale file(s)`);
	};
};

/** Invalidate the CloudFront cache for all paths. */
export const invalidateCloudFrontCache = async (
	config: AwsDeployment,
	logFn: (msg: string) => void | Promise<void> = console.log,
): Promise<void> => {
	if (!config.cloudfrontDistributionId)
		throw new Error("Missing distribution ID");

	const cf = makeCF(config);
	const { Invalidation } = await cf.send(
		new CreateInvalidationCommand({
			DistributionId: config.cloudfrontDistributionId,
			InvalidationBatch: {
				CallerReference: `dokploy-deploy-${Date.now()}`,
				Paths: { Quantity: 1, Items: ["/*"] },
			},
		}),
	);
	if (!Invalidation?.Id) throw new Error("Missing CloudFront invalidation ID");
	await waitUntilInvalidationCompleted(
		{ client: cf, maxWaitTime: 900 },
		{ DistributionId: config.cloudfrontDistributionId, Id: Invalidation.Id },
	);
	await logFn("[AWS] CloudFront cache invalidated");
};

// ---------------------------------------------------------------------------
// Main deploy function
// ---------------------------------------------------------------------------

/**
 * Full deploy cycle for an AWS static site:
 *   1. Ensure infrastructure is provisioned (CDK → CloudFormation → Route 53)
 *   2. Upload new/changed files
 *   3. Wait for CloudFront invalidation before pruning stale objects
 */
export const deployStaticToAWS = async (
	snapshot: AwsDeployment,
	appName: string,
	localPublishDir: string,
	logFn: (msg: string) => void | Promise<void>,
	deploymentId: string,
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
		// Settings can stay unchanged across builds. Check the deployment rows
		// under the publication lock, including builds that already finished.
		// Equal creation timestamps cannot establish a safe order.
		const [latest, previous] = await tx.query.deployments.findMany({
			columns: { deploymentId: true, createdAt: true, status: true },
			where: and(
				eq(deployments.applicationId, locked.applicationId),
				isNull(deployments.previewDeploymentId),
			),
			orderBy: desc(deployments.createdAt),
			limit: 2,
		});
		if (
			!latest ||
			latest.deploymentId !== deploymentId ||
			latest.status !== "running" ||
			latest.createdAt === previous?.createdAt
		)
			throw new Error(
				"AWS deployment superseded or no longer active. Rebuild before publishing.",
			);
		const prune = await syncStaticFilesWithS3(locked, localPublishDir, logFn);
		await invalidateCloudFrontCache(locked, logFn);
		await prune();
	});

	const liveUrl = config.subdomain
		? `https://${config.subdomain}`
		: config.cloudfrontDomainName
			? `https://${config.cloudfrontDomainName}`
			: "(CloudFront domain pending)";
	await logFn(`[AWS] Site live at: ${liveUrl}`);
};
