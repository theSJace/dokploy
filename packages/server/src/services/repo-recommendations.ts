export type DetectedProjectType =
	| "static_html"
	| "vite"
	| "create_react_app"
	| "nextjs_static"
	| "nextjs_ssr"
	| "nuxtjs"
	| "gatsby"
	| "hugo"
	| "jekyll"
	| "astro"
	| "svelte"
	| "angular"
	| "vue"
	| "node_app"
	| "python"
	| "go"
	| "ruby"
	| "java"
	| "php"
	| "docker"
	| "compose"
	| "unknown";

export type RecommendedBuildType =
	| "static"
	| "nixpacks"
	| "dockerfile"
	| "railpack"
	| "paketo_buildpacks";

export type RecommendedDeploymentTarget = "server" | "aws_static";

export type ScanConfidence = "high" | "medium" | "low";

export interface ScanResult {
	detectedType: DetectedProjectType;
	recommendedBuildType: RecommendedBuildType;
	recommendedDeploymentTarget: RecommendedDeploymentTarget;
	recommendedBuildCommand: string | null;
	recommendedPublishDirectory: string | null;
	confidence: ScanConfidence;
	signals: string[];
}

export interface ScanTemplate {
	readonly detectedType: DetectedProjectType;
	readonly recommendedBuildType: RecommendedBuildType;
	readonly recommendedDeploymentTarget: RecommendedDeploymentTarget;
	readonly recommendedBuildCommand: string | null;
	readonly recommendedPublishDirectory: string | null;
	readonly confidence: ScanConfidence;
	readonly signals: readonly string[];
}

export interface RootMarkerRule {
	readonly id:
		| "compose"
		| "docker"
		| "python"
		| "go"
		| "jekyll"
		| "ruby"
		| "java"
		| "php";
	readonly files: readonly string[];
	readonly recommendation: ScanTemplate;
}

export interface ManifestFrameworkRule {
	readonly kind: "nextjs" | "astro" | "svelte" | "angular" | "constant";
	readonly anyOf?: readonly string[];
	readonly allOf?: readonly string[];
	readonly recommendation?: ScanTemplate;
}

export const UNSUPPORTED_PROJECT_MARKERS = [
	"Cargo.toml",
	"pnpm-workspace.yaml",
] as const;

export const HUGO_CONFIG_FILES = [
	"hugo.toml",
	"config.toml",
	"config.yaml",
] as const;

export const HUGO_EXCLUSIVE_CONFIG_FILES = ["hugo.toml"] as const;

export const HUGO_DIRECTORIES = ["content", "themes", "layouts"] as const;

export const NEXT_CONFIG_FILES = [
	"next.config.js",
	"next.config.mjs",
	"next.config.cjs",
	"next.config.ts",
] as const;

export const ASTRO_CONFIG_FILES = [
	"astro.config.mjs",
	"astro.config.ts",
	"astro.config.js",
	"astro.config.cjs",
] as const;

export const ASTRO_SERVER_ADAPTERS = [
	"@astrojs/node",
	"@astrojs/vercel",
	"@astrojs/netlify",
	"@astrojs/cloudflare",
] as const;

export const ROOT_MARKER_RULES: readonly RootMarkerRule[] = [
	{
		id: "compose",
		files: [
			"compose.yml",
			"compose.yaml",
			"docker-compose.yml",
			"docker-compose.yaml",
		],
		recommendation: {
			detectedType: "compose",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found Docker Compose file"],
		},
	},
	{
		id: "docker",
		files: ["Dockerfile", "dockerfile"],
		recommendation: {
			detectedType: "docker",
			recommendedBuildType: "dockerfile",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found Dockerfile"],
		},
	},
	{
		id: "python",
		files: ["pyproject.toml", "requirements.txt", "setup.py"],
		recommendation: {
			detectedType: "python",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found Python project files"],
		},
	},
	{
		id: "go",
		files: ["go.mod"],
		recommendation: {
			detectedType: "go",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found go.mod"],
		},
	},
	{
		id: "jekyll",
		files: ["_config.yml", "_config.yaml"],
		recommendation: {
			detectedType: "jekyll",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "bundle exec jekyll build",
			recommendedPublishDirectory: "_site",
			confidence: "high",
			signals: ["Found Jekyll configuration"],
		},
	},
	{
		id: "ruby",
		files: ["Gemfile"],
		recommendation: {
			detectedType: "ruby",
			recommendedBuildType: "railpack",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found Gemfile (Ruby)"],
		},
	},
	{
		id: "java",
		files: ["pom.xml", "build.gradle", "build.gradle.kts"],
		recommendation: {
			detectedType: "java",
			recommendedBuildType: "paketo_buildpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found Java/JVM build file"],
		},
	},
	{
		id: "php",
		files: ["composer.json"],
		recommendation: {
			detectedType: "php",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "high",
			signals: ["Found composer.json (PHP)"],
		},
	},
];

export const HUGO_RECOMMENDATION: ScanTemplate = {
	detectedType: "hugo",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "aws_static",
	recommendedBuildCommand: "hugo --minify",
	recommendedPublishDirectory: "public",
	confidence: "high",
	signals: ["Found Hugo project structure"],
};

export const STATIC_HTML_RECOMMENDATION: ScanTemplate = {
	detectedType: "static_html",
	recommendedBuildType: "static",
	recommendedDeploymentTarget: "aws_static",
	recommendedBuildCommand: null,
	recommendedPublishDirectory: ".",
	confidence: "high",
	signals: ["Found index.html without package.json"],
};

export const NEXTJS_STATIC_RECOMMENDATION: ScanTemplate = {
	detectedType: "nextjs_static",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "aws_static",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: "out",
	confidence: "high",
	signals: ["Found package.json", "Found 'next' dependency"],
};

export const NEXTJS_SSR_RECOMMENDATION: ScanTemplate = {
	detectedType: "nextjs_ssr",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "server",
	recommendedBuildCommand: null,
	recommendedPublishDirectory: null,
	confidence: "high",
	signals: ["Found package.json", "Found 'next' dependency"],
};

export const ASTRO_STATIC_RECOMMENDATION: ScanTemplate = {
	detectedType: "astro",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "aws_static",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: "dist",
	confidence: "high",
	signals: ["Found package.json", "Found Astro"],
};

export const ASTRO_SERVER_RECOMMENDATION: ScanTemplate = {
	detectedType: "astro",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "server",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: null,
	confidence: "high",
	signals: ["Found package.json", "Found Astro"],
};

export const SVELTE_STATIC_RECOMMENDATION: ScanTemplate = {
	detectedType: "svelte",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "aws_static",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: "build",
	confidence: "high",
	signals: [
		"Found package.json",
		"Found SvelteKit",
		"Found @sveltejs/adapter-static",
	],
};

export const SVELTE_SERVER_RECOMMENDATION: ScanTemplate = {
	detectedType: "svelte",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "server",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: null,
	confidence: "medium",
	signals: ["Found package.json", "Found SvelteKit"],
};

export const ANGULAR_BUILD_COMMAND =
	"npm run build -- --configuration production";

export const NODE_BUILD_RECOMMENDATION: ScanTemplate = {
	detectedType: "node_app",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "server",
	recommendedBuildCommand: "npm run build",
	recommendedPublishDirectory: null,
	confidence: "low",
	signals: [
		"Found package.json",
		"Found generic package.json with build script",
	],
};

export const NODE_PLAIN_RECOMMENDATION: ScanTemplate = {
	detectedType: "node_app",
	recommendedBuildType: "nixpacks",
	recommendedDeploymentTarget: "server",
	recommendedBuildCommand: null,
	recommendedPublishDirectory: null,
	confidence: "low",
	signals: [
		"Found package.json",
		"Found package.json without recognisable framework or build script",
	],
};

// Framework rules are evaluated in order; Vite must come after meta-frameworks that bundle it.
export const MANIFEST_FRAMEWORK_RULES: readonly ManifestFrameworkRule[] = [
	{ kind: "nextjs", anyOf: ["next"] },
	{
		kind: "constant",
		anyOf: ["react-scripts"],
		recommendation: {
			detectedType: "create_react_app",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "build",
			confidence: "high",
			signals: ["Found package.json", "Found react-scripts (Create React App)"],
		},
	},
	{
		kind: "constant",
		anyOf: ["gatsby"],
		recommendation: {
			detectedType: "gatsby",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "public",
			confidence: "high",
			signals: ["Found package.json", "Found Gatsby"],
		},
	},
	{ kind: "astro", anyOf: ["astro"] },
	{ kind: "svelte", anyOf: ["@sveltejs/kit"] },
	{
		kind: "constant",
		anyOf: ["nuxt", "nuxt3"],
		recommendation: {
			detectedType: "nuxtjs",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "server",
			recommendedBuildCommand: null,
			recommendedPublishDirectory: null,
			confidence: "medium",
			signals: ["Found package.json", "Found Nuxt.js"],
		},
	},
	{ kind: "angular", anyOf: ["@angular/core"] },
	{
		kind: "constant",
		allOf: ["vue", "@vue/cli-service"],
		recommendation: {
			detectedType: "vue",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
			signals: ["Found package.json", "Found Vue CLI"],
		},
	},
	{
		kind: "constant",
		anyOf: ["vite", "@vitejs/plugin-react", "@vitejs/plugin-vue"],
		recommendation: {
			detectedType: "vite",
			recommendedBuildType: "nixpacks",
			recommendedDeploymentTarget: "aws_static",
			recommendedBuildCommand: "npm run build",
			recommendedPublishDirectory: "dist",
			confidence: "high",
			signals: ["Found package.json", "Found Vite"],
		},
	},
];

export function createScanResult(
	template: ScanTemplate,
	extraSignals: readonly string[] = [],
): ScanResult {
	return {
		detectedType: template.detectedType,
		recommendedBuildType: template.recommendedBuildType,
		recommendedDeploymentTarget: template.recommendedDeploymentTarget,
		recommendedBuildCommand: template.recommendedBuildCommand,
		recommendedPublishDirectory: template.recommendedPublishDirectory,
		confidence: template.confidence,
		signals: [...template.signals, ...extraSignals],
	};
}

export function unknownResult(
	reason = "No recognisable project files found",
): ScanResult {
	return {
		detectedType: "unknown",
		recommendedBuildType: "nixpacks",
		recommendedDeploymentTarget: "server",
		recommendedBuildCommand: null,
		recommendedPublishDirectory: null,
		confidence: "low",
		signals: [reason],
	};
}
