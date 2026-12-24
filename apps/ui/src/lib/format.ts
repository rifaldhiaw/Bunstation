import {
  isCommitSha,
  isFullGitRef,
  type DeploymentStatus,
  type DeploymentTrigger,
  type EnvironmentName,
  type SnapshotReason,
} from "@bunstation/shared";

export {
  APEX_SUBDOMAIN,
  DASHBOARD_LABEL,
  dashboardHostnameFor as dashboardHostname,
  errorMessage,
  formatBytes,
  hooksHostnameFor as hooksHostname,
  hostnameFor as publicHostname,
  subdomainLabelFor,
} from "@bunstation/shared";

export type StatusTone =
  "live" | "building" | "queued" | "failed" | "superseded" | "never";

export interface StatusMeta {
  label: string;
  tone: StatusTone;
}

export function deploymentStatusMeta(
  status: DeploymentStatus | null,
): StatusMeta {
  switch (status) {
    case "live":
      return { label: "Live", tone: "live" };
    case "building":
      return { label: "Building", tone: "building" };
    case "activating":
      return { label: "Activating", tone: "building" };
    case "queued":
      return { label: "Queued", tone: "queued" };
    case "failed":
      return { label: "Failed", tone: "failed" };
    case "superseded":
      return { label: "Superseded", tone: "superseded" };
    default:
      return { label: "Never deployed", tone: "never" };
  }
}

export function isActiveDeployment(status: DeploymentStatus): boolean {
  return (
    status === "queued" || status === "building" || status === "activating"
  );
}

export function environmentTitle(environment: EnvironmentName): string {
  return environment === "staging" ? "Staging" : "Production";
}

export function triggerLabel(trigger: DeploymentTrigger): string {
  switch (trigger) {
    case "api":
      return "Deploy API";
    case "dashboard":
      return "Dashboard";
    case "manual":
      return "Manual";
    case "promote":
      return "Promote";
    case "rollback":
      return "Rollback";
    case "rebuild":
      return "Rebuild";
    default:
      return "Webhook";
  }
}

export function snapshotReasonLabel(reason: SnapshotReason): string {
  switch (reason) {
    case "pre-production":
      return "Before production switch";
    case "pre-staging":
      return "Before staging deploy";
    case "pre-restore":
      return "Before restore";
    case "scheduled":
      return "Scheduled";
    default:
      return "Manual";
  }
}

export function defaultRef(
  environment: EnvironmentName,
  stagingBranch: string,
): string {
  return environment === "staging"
    ? `refs/heads/${stagingBranch}`
    : "refs/tags/";
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : "";
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (sameDay) return time;
  const day = date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
  return `${day} ${time}`;
}

export function validateDeployForm(
  ref: string,
  sha: string,
): { ref?: string; sha?: string } {
  const errors: { ref?: string; sha?: string } = {};
  if (!isFullGitRef(ref.trim())) {
    errors.ref = "Use a full ref, like refs/heads/main or refs/tags/v1.0.0.";
  }
  if (!isCommitSha(sha.trim())) {
    errors.sha = "Paste the full 40-character commit SHA.";
  }
  return errors;
}
