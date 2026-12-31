type SavedSettings = {
	awsRegion: string;
	certificateArn?: string | null;
	parentDomain?: string | null;
	subdomain?: string | null;
	buildCommand?: string | null;
	publishDirectory?: string | null;
	s3BucketName?: string | null;
};

export function polledFormValues(
	existing: SavedSettings | null | undefined,
	isDirty: boolean,
) {
	if (!existing || isDirty) return;
	return {
		awsAccessKeyId: "",
		awsSecretAccessKey: "",
		awsRegion: existing.awsRegion,
		certificateArn: existing.certificateArn ?? "",
		parentDomain: existing.parentDomain ?? "",
		subdomain: existing.subdomain ?? "",
		buildCommand: existing.buildCommand ?? "npm run build",
		publishDirectory: existing.publishDirectory ?? "dist",
		s3BucketName: existing.s3BucketName ?? "",
	};
}
