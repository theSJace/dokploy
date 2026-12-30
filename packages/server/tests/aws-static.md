# AWS static deployment

Apply migration 0226 before starting the updated server. Existing applications stay on server hosting. In the deployment environment, supply DOKPLOY_AWS_ENCRYPTION_KEY as 32 random bytes encoded in base64. Keep it outside the database and repository, consistent across all workers, and backed up separately. Losing or replacing it requires re-entering credentials.

An administrator can open AWS static hosting under General, scan a cloned repository, save the settings, and choose AWS for future deployments. A custom hostname requires a matching issued ACM certificate in us-east-1 and a public Route 53 zone. An occupied hostname or an unverified existing stack stops provisioning. Switching back to server deployments leaves AWS resources in place.

The build host needs BuildKit with Dockerfile frontend 1.19 and remote builds need SFTP. Use a dedicated output directory. For pre-built HTML only, leave the command empty and select a directory containing just public assets. Dependency installation and build commands run offline. Vendor dependencies or configure a trusted DOKPLOY_STATIC_NODE_IMAGE with a prefilled npm cache for UID 1000 (HOME=/tmp), or DOKPLOY_STATIC_RUBY_IMAGE with cached gems. The default images cannot fetch missing packages.

The stack deploys directly through CloudFormation without CDK bootstrap resources. Allow CloudFormation to create, publish and associate a CloudFront Function. It maps directory URLs such as `/about/` to `/about/index.html` before cache lookup. Exact file paths stay unchanged. Missing pages still use the SPA fallback.

Publish a root index.html and use a dedicated bucket. Grant CloudFront GetInvalidation so publishing can wait for all edge locations before removing old assets. An invalidation failure leaves stale assets for a later deployment. Only objects marked with this deployment's ID and still matching their observed ETag are eligible for deletion.

An initial rollback releases the newly created empty bucket so a retry can use the same name. An initial authentication failure leaves settings editable. If a stack creation request may have reached AWS, keep the original credentials until the reserved stack has been checked. To retire a provisioned configuration, manually remove its Route 53 A record and CloudFormation stack first. Allow the distribution to finish deleting. Removal checks the recorded stack, distribution (CloudFront GetDistribution) and DNS record, and leaves the retained S3 bucket and its data alone. Choose a free bucket name when provisioning a replacement.

Run the offline suite from the repository root with Node 26 using
`node --experimental-strip-types packages/server/tests/aws-static.test.mjs`.
It uses mocked AWS and database calls and requires no cloud credentials. With server dependencies installed, it also synthesizes the real CDK template and runs the generated CloudFront function. The dependency-free worker skips that template test.
