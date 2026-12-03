import * as core from "@actions/core";
import { context, getOctokit } from "@actions/github";
import type { RequestError } from "@octokit/request-error";
import type { Attributes } from "@opentelemetry/api";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { ATTR_SERVICE_INSTANCE_ID, ATTR_SERVICE_NAMESPACE } from "@opentelemetry/semantic-conventions/incubating";
import { getJobsAnnotations, getPRsLabels, getWorkflowRun, listJobsForWorkflowRun } from "./github";
import { traceWorkflowRun } from "./trace/workflow";
import { createTracerProvider, stringToRecord } from "./tracer";

/** Job conclusions whose check annotations are not fetched in `failed` mode. */
const CONCLUSIONS_WITHOUT_ANNOTATIONS = new Set<string | null>(["success", "skipped"]);

const ANNOTATION_MODES = ["failed", "all", "none"] as const;
type AnnotationMode = (typeof ANNOTATION_MODES)[number];

function isAnnotationMode(value: string): value is AnnotationMode {
  return (ANNOTATION_MODES as readonly string[]).includes(value);
}

/**
 * Parses the `annotations` input. An empty value means `failed`.
 * @throws Error when the value is not `failed`, `all` or `none`.
 */
function parseAnnotationMode(value: string): AnnotationMode {
  const mode = value || "failed";
  if (!isAnnotationMode(mode)) {
    throw new Error(`annotations must be one of ${ANNOTATION_MODES.join(", ")}, got "${value}"`);
  }
  return mode;
}

/**
 * Returns the IDs of the jobs whose check annotations to fetch. Each one costs one API request.
 */
function jobIdsForAnnotations(
  jobs: readonly { id: number; conclusion: string | null }[],
  mode: AnnotationMode
): number[] {
  switch (mode) {
    case "none":
      return [];
    case "all":
      return jobs.map((job) => job.id);
    case "failed":
      return jobs.filter((job) => !CONCLUSIONS_WITHOUT_ANNOTATIONS.has(job.conclusion)).map((job) => job.id);
  }
}

function isOctokitError(err: unknown): err is RequestError {
  return !!err && typeof err === "object" && "status" in err;
}

async function fetchGithub(token: string, runId: number, annotationMode: AnnotationMode) {
  const octokit = getOctokit(token);

  core.info(`Get workflow run for ${runId}`);
  const workflowRun = await getWorkflowRun(context, octokit, runId);

  core.info("Get jobs");
  const jobs = await listJobsForWorkflowRun(context, octokit, runId);

  core.info(`Get job annotations (${annotationMode})`);
  const jobsId = jobIdsForAnnotations(jobs ?? [], annotationMode);
  let jobAnnotations = {};
  try {
    jobAnnotations = await getJobsAnnotations(context, octokit, jobsId);
  } catch (error) {
    if (isOctokitError(error)) {
      core.info(`Failed to get job annotations: ${error.message}}`);
    } else {
      throw error;
    }
  }

  core.info("Get PRs labels");
  const prNumbers = (workflowRun.pull_requests ?? []).map((pr) => pr.number);
  let prLabels = {};
  try {
    prLabels = await getPRsLabels(context, octokit, prNumbers);
  } catch (error) {
    if (isOctokitError(error)) {
      core.info(`Failed to get PRs labels: ${error.message}}`);
    } else {
      throw error;
    }
  }

  return { workflowRun, jobs, jobAnnotations, prLabels };
}

async function run() {
  try {
    const otlpEndpoint = core.getInput("otlpEndpoint");
    const otlpHeaders = core.getInput("otlpHeaders");
    const otelServiceName = core.getInput("otelServiceName") || process.env["OTEL_SERVICE_NAME"] || "";
    const runId = Number.parseInt(core.getInput("runId") || `${context.runId}`, 10);
    const extraAttributes = stringToRecord(core.getInput("extraAttributes"));
    const ghToken = core.getInput("githubToken") || process.env["GITHUB_TOKEN"] || "";
    const annotationMode = parseAnnotationMode(core.getInput("annotations"));

    core.info("Use Github API to fetch workflow data");
    const { workflowRun, jobs, jobAnnotations, prLabels } = await fetchGithub(ghToken, runId, annotationMode);

    core.info(`Create tracer provider for ${otlpEndpoint}`);
    const attributes: Attributes = {
      [ATTR_SERVICE_NAME]: otelServiceName || workflowRun.name || `${workflowRun.workflow_id}`,
      [ATTR_SERVICE_INSTANCE_ID]: [
        workflowRun.repository.full_name,
        `${workflowRun.workflow_id}`,
        `${workflowRun.id}`,
        `${workflowRun.run_attempt ?? 1}`,
      ].join("/"),
      [ATTR_SERVICE_NAMESPACE]: workflowRun.repository.full_name,
      [ATTR_SERVICE_VERSION]: workflowRun.head_sha,
      ...extraAttributes,
    };
    const provider = createTracerProvider(otlpEndpoint, otlpHeaders, attributes);

    core.info(`Trace workflow run for ${runId} and export to ${otlpEndpoint}`);
    const traceId = traceWorkflowRun(workflowRun, jobs, jobAnnotations, prLabels);

    core.setOutput("traceId", traceId);
    core.info(`traceId: ${traceId}`);

    core.info("Flush and shutdown tracer provider");
    await provider.forceFlush();
    await provider.shutdown();
    core.info("Provider shutdown");
  } catch (error) {
    // This action is best-effort observability tooling; a failure to export
    // traces should never fail the user's workflow. Surface any error
    // (HttpError, GitHub API errors, etc.) as a warning instead.
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    core.warning(`otel-cicd-action failed but was ignored: ${message}`);
  }
}

export { run, isOctokitError, jobIdsForAnnotations, parseAnnotationMode };
