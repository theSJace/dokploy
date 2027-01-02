import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	guard: vi.fn(),
	deleteApplication: vi.fn(),
	deleteProject: vi.fn(),
	deleteOrganization: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		delete: mocks.deleteApplication,
		query: {
			organization: { findFirst: async () => ({ ownerId: "user-1" }) },
			member: {
				findFirst: async () => ({ role: "owner" }),
				findMany: async () => [{}, {}],
			},
			projects: {
				findMany: async () => [
					{ environments: [{ applications: [{ applicationId: "app-1" }] }] },
				],
			},
		},
	},
}));

const server = vi.hoisted(
	() => async (importOriginal: () => Promise<object>) => ({
		...(await importOriginal()),
		assertAwsResourcesRemoved: mocks.guard,
		deleteOrganization: mocks.deleteOrganization,
		deleteProject: mocks.deleteProject,
		findApplicationById: async () => ({
			applicationId: "app-1",
			applicationStatus: "done",
			environment: { project: { organizationId: "org-1" } },
		}),
		findCloudServersByOrg: async () => [],
		findPreviewDeploymentsByApplicationId: async () => [],
		findProjectById: async () => ({
			organizationId: "org-1",
			environments: [{ applications: [{ applicationId: "app-1" }] }],
		}),
	}),
);
vi.mock("@dokploy/server", server);
vi.mock("@dokploy/server/index", server);
vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: async () => true,
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));
vi.mock("@dokploy/server/services/permission", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/services/permission")
	>()),
	checkProjectAccess: vi.fn(),
	checkServiceAccess: vi.fn(),
}));
vi.mock("@/server/api/utils/audit", () => ({ audit: vi.fn() }));
vi.mock("@/server/api/trpc", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/server/api/trpc")>()),
	assertSignInRequirementForOrganization: vi.fn(),
}));

const { applicationRouter } = await import("@/server/api/routers/application");
const { projectRouter } = await import("@/server/api/routers/project");
const { organizationRouter } = await import(
	"@/server/api/routers/organization"
);
const ctx = {
	user: { id: "user-1", role: "owner" },
	session: { id: "session-1", activeOrganizationId: "org-1" },
	req: { headers: {} },
} as never;

describe("deleting an owner of live AWS resources", () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([
		[
			"application",
			() =>
				applicationRouter.createCaller(ctx).delete({ applicationId: "app-1" }),
			mocks.deleteApplication,
		],
		[
			"project",
			() => projectRouter.createCaller(ctx).remove({ projectId: "project-1" }),
			mocks.deleteProject,
		],
		[
			"organization",
			() =>
				organizationRouter
					.createCaller(ctx)
					.delete({ organizationId: "org-1" }),
			mocks.deleteOrganization,
		],
	])("refuses to delete the %s first", async (_name, remove, deleted) => {
		mocks.guard.mockRejectedValue(new Error("AWS site still online"));
		await expect(remove()).rejects.toThrow("AWS site still online");
		expect(mocks.guard).toHaveBeenCalledWith(["app-1"]);
		expect(deleted).not.toHaveBeenCalled();
	});
});
