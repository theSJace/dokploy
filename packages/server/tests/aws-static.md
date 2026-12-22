# AWS static deployment

Apply migration 0148 before starting the updated server. Existing applications stay on server hosting. In the deployment environment, supply DOKPLOY_AWS_ENCRYPTION_KEY as 32 random bytes encoded in base64. Keep it outside the database and repository, consistent across all workers, and backed up separately. Losing or replacing it requires re-entering credentials.

An administrator can open AWS static hosting under General, scan a cloned repository, save the settings, and choose AWS for future deployments. A custom hostname requires a matching issued ACM certificate in us-east-1 and a public Route 53 zone. An occupied hostname or an unverified existing stack stops provisioning. Switching back to server deployments leaves AWS resources in place.

The build host needs BuildKit with Dockerfile frontend 1.19 and remote builds need SFTP. Use a dedicated output directory. For pre-built HTML only, leave the command empty and select a directory containing just public assets. Build commands run offline after dependency installation.

Run the offline suite from the repository root with Node 24 using
`node --experimental-strip-types packages/server/tests/aws-static.test.mjs`.
It uses mocked AWS and database calls and requires no cloud credentials.
