import type {
  DeploymentStatus,
  DeploymentTrigger,
  EnvironmentName,
  SnapshotReason,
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
    case "pre-restore":
      return "Before restore";
    case "scheduled":
      return "Scheduled";
    default:
      return "Manual";
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function defaultRef(
  environment: EnvironmentName,
  stagingBranch: string,
): string {
  return environment === "staging"
    ? `refs/heads/${stagingBranch}`
    : "refs/tags/";
}

export function publicHostname(
  appName: string,
  environment: EnvironmentName,
  zoneName: string,
): string {
  return `${appName}${environment === "staging" ? "-staging" : ""}.${zoneName}`;
}

export function hooksHostname(zoneName: string): string {
  return `hooks.${zoneName}`;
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function validateDeployForm(
  ref: string,
  sha: string,
): { ref?: string; sha?: string } {
  const errors: { ref?: string; sha?: string } = {};
  if (!/^refs\/(heads|tags)\/.+$/.test(ref.trim())) {
    errors.ref = "Use a full ref, like refs/heads/main or refs/tags/v1.0.0.";
  }
  if (!/^[0-9a-f]{40}$/i.test(sha.trim())) {
    errors.sha = "Paste the full 40-character commit SHA.";
  }
  return errors;
}
