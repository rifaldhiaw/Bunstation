import type { Database } from "bun:sqlite";
import {
  APEX_SUBDOMAIN,
  ENVIRONMENT_NAMES,
  dashboardHostnameFor,
  hooksHostnameFor,
  hostnameFor,
  subdomainLabelFor,
  type App,
  type AppWithEnvironments,
  type CloudflareHostname,
  type CloudflareStatus,
  type CustomDomainInfo,
  type Environment,
  type EnvironmentName,
} from "@bunstation/shared";
import type { AppService } from "../services/apps.ts";
import type { Cloudflared } from "./cloudflared.ts";
import { LocalCloudflared } from "./cloudflared.ts";
import {
  badRequest,
  conflict,
  errorMessage,
  HttpError,
  notFound,
} from "../lib/errors.ts";
import { newId, nowIso } from "../lib/ids.ts";
import type { SecretBox } from "../lib/secrets.ts";
import { asRecord, getString, parseEnvironment } from "../lib/validation.ts";

export type CloudflareFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CloudflareServiceOptions {
  fetch?: CloudflareFetch;
  baseUrl?: string;
  cloudflaredPath?: string;
  cloudflared?: Cloudflared;
  deployPort?: number;
  managementPort?: number;
  log?: (line: string) => void;
}

interface CloudflareRow {
  id: number;
  mode: string;
  account_id: string;
  zone_id: string;
  zone_name: string;
  tunnel_id: string;
  tunnel_name: string;
  tunnel_token_encrypted: string;
  api_token_encrypted: string;
  dashboard_access: number;
  dashboard_access_app_id: string | null;
  dashboard_access_policy_id: string | null;
  dashboard_subdomain: string | null;
  created_at: string;
  updated_at: string;
  last_sync_at: string | null;
  last_sync_error: string | null;
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result: T;
}

interface CfZone {
  id: string;
  name: string;
  account?: { id?: string };
}

interface CfTunnel {
  id: string;
  name?: string;
  token?: string;
}

interface CfDnsRecord {
  id: string;
  type?: string;
  name?: string;
  content?: string;
  proxied?: boolean;
}

interface CfAccessApp {
  id: string;
  name?: string;
  domain?: string;
  destinations?: Array<{ type?: string; uri?: string }>;
}

interface CfAccessPolicy {
  id: string;
}

interface DesiredHostname extends CloudflareHostname {
  port: number;
  zoneId?: string;
}

interface CustomDomainRow {
  id: string;
  app_id: string;
  environment: EnvironmentName;
  hostname: string;
  zone_id: string;
  zone_name: string;
  created_at: string;
  updated_at: string;
}

const CUSTOM_DOMAIN_COLUMNS = `id, app_id, environment, hostname, zone_id,
  zone_name, created_at, updated_at`;

const SELECT_COLUMNS = `id, mode, account_id, zone_id, zone_name, tunnel_id,
  tunnel_name, tunnel_token_encrypted, api_token_encrypted, dashboard_access,
  dashboard_access_app_id, dashboard_access_policy_id, dashboard_subdomain,
  created_at, updated_at, last_sync_at, last_sync_error`;

const DASHBOARD_ACCESS_NAME = "Bunstation dashboard";
const DASHBOARD_ACCESS_SESSION = "24h";
const LEGACY_DASHBOARD_LABEL = "dashboard";

export class CloudflareService {
  private readonly fetchImpl: CloudflareFetch;
  private readonly baseUrl: string;
  private readonly deployPort: number;
  private readonly managementPort: number;
  private readonly cloudflared: Cloudflared;
  private readonly log?: (line: string) => void;

  constructor(
    private readonly db: Database,
    private readonly secrets: SecretBox,
    private readonly apps: AppService,
    options: CloudflareServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = (
      options.baseUrl ?? "https://api.cloudflare.com/client/v4"
    ).replace(/\/+$/, "");
    this.deployPort = options.deployPort ?? 7778;
    this.managementPort = options.managementPort ?? 7777;
    this.log = options.log;
    this.cloudflared =
      options.cloudflared ??
      new LocalCloudflared({
        path: options.cloudflaredPath,
        log: options.log,
      });
  }

  status(): CloudflareStatus {
    const row = this.getRow();
    if (!row) {
      return {
        connected: false,
        mode: null,
        zoneName: null,
        zoneId: null,
        accountId: null,
        tunnelId: null,
        tunnelName: null,
        cloudflaredRunning: false,
        cloudflaredError: this.cloudflared.error,
        hostnames: [],
        dashboardAccess: disabledDashboardAccess(),
        lastSyncAt: null,
        lastSyncError: null,
      };
    }

    if (row.mode === "token") {
      return {
        connected: true,
        mode: "token",
        zoneName: null,
        zoneId: null,
        accountId: null,
        tunnelId: null,
        tunnelName: null,
        cloudflaredRunning: this.cloudflared.running,
        cloudflaredError: this.cloudflared.error,
        hostnames: [],
        dashboardAccess: disabledDashboardAccess(),
        lastSyncAt: row.last_sync_at,
        lastSyncError: row.last_sync_error,
      };
    }

    const dashboardHostname = dashboardHostnameFor(
      row.zone_name,
      row.dashboard_subdomain,
    );
    return {
      connected: true,
      mode: "api",
      zoneName: row.zone_name,
      zoneId: row.zone_id,
      accountId: row.account_id,
      tunnelId: row.tunnel_id,
      tunnelName: row.tunnel_name,
      cloudflaredRunning: this.cloudflared.running,
      cloudflaredError: this.cloudflared.error,
      hostnames: this.desiredHostnames(row.zone_name).map((entry) =>
        toPublicHostname(entry),
      ),
      dashboardAccess: {
        enabled: row.dashboard_access === 1,
        subdomain: row.dashboard_subdomain,
        hostname: dashboardHostname,
        url: `https://${dashboardHostname}`,
      },
      lastSyncAt: row.last_sync_at,
      lastSyncError: row.last_sync_error,
    };
  }

  resume(): void {
    const row = this.getRow();
    if (!row) return;
    try {
      this.cloudflared.start(this.secrets.decrypt(row.tunnel_token_encrypted));
    } catch (error) {
      this.setSyncError(errorMessage(error));
    }
  }

  async stop(): Promise<void> {
    await this.cloudflared.stop();
  }

  async shutdown(): Promise<void> {
    if (this.cloudflared.shutdown) {
      await this.cloudflared.shutdown();
    } else {
      await this.cloudflared.stop();
    }
  }

  async connect(input: unknown): Promise<CloudflareStatus> {
    const record = asRecord(input);
    const modeField = getString(record, "mode");
    if (modeField !== null && modeField !== "api" && modeField !== "token") {
      throw badRequest(
        "mode must be 'api' or 'token'",
        "INVALID_CLOUDFLARE_MODE",
      );
    }
    const tunnelTokenRaw = getString(record, "tunnelToken");
    if (
      modeField === "token" ||
      (modeField === null && tunnelTokenRaw !== null)
    ) {
      return this.connectToken(tunnelTokenRaw ?? "");
    }

    const apiToken = getString(record, "apiToken", {
      required: true,
    })!.trim();
    if (apiToken === "") {
      throw badRequest("apiToken is required", "INVALID_API_TOKEN");
    }

    const zoneNameRaw = getString(record, "zoneName", {
      required: true,
    })!
      .trim()
      .toLowerCase()
      .replace(/\.+$/, "");
    if (
      zoneNameRaw === "" ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(zoneNameRaw) ||
      zoneNameRaw.includes("..")
    ) {
      throw badRequest(
        "zoneName must be a domain like example.com",
        "INVALID_ZONE_NAME",
      );
    }

    const verified = await this.cfFetch<{ status?: string }>(
      apiToken,
      "/user/tokens/verify",
    );
    if (verified.status !== "active") {
      throw new HttpError(
        400,
        "CLOUDFLARE_TOKEN_INVALID",
        "Cloudflare API token is not active.",
      );
    }

    const zones = await this.cfFetch<CfZone[]>(
      apiToken,
      `/zones?name=${encodeURIComponent(zoneNameRaw)}&status=active&per_page=50`,
    );
    const zone = zones.find((item) => item.name.toLowerCase() === zoneNameRaw);
    if (!zone) {
      throw new HttpError(
        400,
        "CLOUDFLARE_ZONE_NOT_FOUND",
        `Zone '${zoneNameRaw}' was not found on this Cloudflare account. Make sure the domain is on Cloudflare, then check the token's Zone policy has DNS & Zones → Zone: Read and DNS: Edit.`,
      );
    }
    const accountId = zone.account?.id;
    if (!accountId) {
      throw new HttpError(
        400,
        "CLOUDFLARE_ACCOUNT_NOT_FOUND",
        "Could not read the Cloudflare account id from the zone.",
      );
    }

    const tunnelName = `bunstation-${zone.name}`;
    const existing = await this.cfFetch<CfTunnel[]>(
      apiToken,
      `/accounts/${accountId}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false`,
    );
    let tunnel = existing.find((item) => item.name === tunnelName) ?? null;
    if (!tunnel) {
      tunnel = await this.cfFetch<CfTunnel>(
        apiToken,
        `/accounts/${accountId}/cfd_tunnel`,
        {
          method: "POST",
          body: JSON.stringify({
            name: tunnelName,
            config_src: "cloudflare",
          }),
        },
      );
    }
    if (!tunnel?.id) {
      throw new HttpError(
        502,
        "CLOUDFLARE_TUNNEL_FAILED",
        "Cloudflare did not return a tunnel id.",
      );
    }

    let tunnelToken = typeof tunnel.token === "string" ? tunnel.token : null;
    if (tunnelToken === null) {
      const tokenResult = await this.cfFetch<string | { token?: string }>(
        apiToken,
        `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/token`,
      );
      tunnelToken =
        typeof tokenResult === "string"
          ? tokenResult
          : (tokenResult?.token ?? null);
    }
    if (!tunnelToken) {
      throw new HttpError(
        502,
        "CLOUDFLARE_TUNNEL_TOKEN_MISSING",
        "Cloudflare did not return a tunnel token.",
      );
    }

    const now = nowIso();
    this.saveConnection({
      mode: "api",
      accountId,
      zoneId: zone.id,
      zoneName: zone.name,
      tunnelId: tunnel.id,
      tunnelName,
      tunnelToken,
      apiToken,
      now,
    });

    this.cloudflared.start(tunnelToken);
    await this.trySync();
    return this.status();
  }

  private async connectToken(rawToken: string): Promise<CloudflareStatus> {
    const tunnelToken = rawToken.trim();
    if (tunnelToken === "" || /\s/.test(tunnelToken)) {
      throw badRequest("tunnelToken is required", "INVALID_TUNNEL_TOKEN");
    }
    this.saveConnection({
      mode: "token",
      accountId: "",
      zoneId: "",
      zoneName: "",
      tunnelId: "",
      tunnelName: "",
      tunnelToken,
      apiToken: "",
      now: nowIso(),
    });
    this.cloudflared.start(tunnelToken);
    await this.trySync();
    return this.status();
  }

  private saveConnection(connection: {
    mode: "api" | "token";
    accountId: string;
    zoneId: string;
    zoneName: string;
    tunnelId: string;
    tunnelName: string;
    tunnelToken: string;
    apiToken: string;
    now: string;
  }): void {
    this.db
      .query(
        `INSERT INTO cloudflare
          (id, mode, account_id, zone_id, zone_name, tunnel_id, tunnel_name,
           tunnel_token_encrypted, api_token_encrypted, created_at, updated_at,
           last_sync_at, last_sync_error)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(id) DO UPDATE SET
           mode = excluded.mode,
           account_id = excluded.account_id,
           zone_id = excluded.zone_id,
           zone_name = excluded.zone_name,
           tunnel_id = excluded.tunnel_id,
           tunnel_name = excluded.tunnel_name,
           tunnel_token_encrypted = excluded.tunnel_token_encrypted,
           api_token_encrypted = excluded.api_token_encrypted,
           updated_at = excluded.updated_at,
           last_sync_at = NULL,
           last_sync_error = NULL`,
      )
      .run(
        connection.mode,
        connection.accountId,
        connection.zoneId,
        connection.zoneName,
        connection.tunnelId,
        connection.tunnelName,
        this.secrets.encrypt(connection.tunnelToken),
        connection.apiToken === ""
          ? ""
          : this.secrets.encrypt(connection.apiToken),
        connection.now,
        connection.now,
      );
  }

  async disconnect(): Promise<CloudflareStatus> {
    await this.cloudflared.stop();
    const row = this.getRow();
    if (
      row !== null &&
      row.mode !== "token" &&
      row.dashboard_access_app_id !== null
    ) {
      try {
        await this.deleteAccessResources(
          row,
          this.secrets.decrypt(row.api_token_encrypted),
          row.dashboard_access_app_id,
          row.dashboard_access_policy_id,
        );
      } catch {
        // Disconnect forgets the credentials anyway; a leftover app is inert.
      }
    }
    this.db.query("DELETE FROM cloudflare WHERE id = 1").run();
    return this.status();
  }

  async setDashboardAccess(input: unknown): Promise<CloudflareStatus> {
    const record = asRecord(input);
    const enabled = record.enabled;
    if (typeof enabled !== "boolean") {
      throw badRequest(
        "enabled must be true or false",
        "INVALID_DASHBOARD_ACCESS",
      );
    }
    const row = this.requireApiRow();
    const apiToken = this.secrets.decrypt(row.api_token_encrypted);
    if (enabled) {
      await this.enableDashboardAccess(row, apiToken);
    } else {
      await this.disableDashboardAccess(row, apiToken);
    }
    return this.status();
  }

  async setDashboardSubdomain(input: unknown): Promise<CloudflareStatus> {
    const record = asRecord(input);
    const raw = record.subdomain;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      throw badRequest(
        "subdomain must be a string or null",
        "INVALID_SUBDOMAIN",
      );
    }
    const subdomain = normalizeSubdomain(raw ?? null);
    if (
      subdomain !== null &&
      subdomain !== APEX_SUBDOMAIN &&
      !SUBDOMAIN_RE.test(subdomain)
    ) {
      throw badRequest(
        "subdomain must be one DNS label like studio, or @ for the zone root",
        "INVALID_SUBDOMAIN",
      );
    }
    const row = this.requireApiRow();
    if (subdomain === "hooks") {
      throw conflict(
        "'hooks' is reserved for the deploy API hostname.",
        "SUBDOMAIN_CONFLICT",
      );
    }
    const hostname = dashboardHostnameFor(row.zone_name, subdomain);
    this.assertDashboardHostnameFree(row, hostname);
    if (row.dashboard_subdomain === subdomain) return this.status();

    const previous = row.dashboard_subdomain;
    const previousHostname = dashboardHostnameFor(row.zone_name, previous);
    const apiToken = this.secrets.decrypt(row.api_token_encrypted);
    this.db
      .query(
        "UPDATE cloudflare SET dashboard_subdomain = ?, updated_at = ? WHERE id = 1",
      )
      .run(subdomain, nowIso());
    const updated = this.requireRow();
    if (updated.dashboard_access !== 1) return this.status();

    try {
      // Route the new hostname first, then move the Access app onto it, so
      // the known hostname is gated the whole way through.
      await this.pushIngress(updated, apiToken);
      await this.reconcileDns(updated, apiToken);
      await this.ensureDashboardAccess(updated, apiToken);
      await this.cleanupLegacyDashboardHostname(updated, apiToken);
    } catch (error) {
      this.db
        .query(
          "UPDATE cloudflare SET dashboard_subdomain = ?, updated_at = ? WHERE id = 1",
        )
        .run(previous, nowIso());
      await this.trySync();
      try {
        await this.deleteCnameRecord(
          apiToken,
          updated.zone_id,
          hostname,
          `${updated.tunnel_id}.cfargotunnel.com`,
        );
      } catch {
        // The rollback already restored the previous hostname.
      }
      throw error;
    }
    let cleanupError: string | null = null;
    if (previousHostname !== hostname) {
      try {
        await this.deleteCnameRecord(
          apiToken,
          row.zone_id,
          previousHostname,
          `${row.tunnel_id}.cfargotunnel.com`,
        );
      } catch (error) {
        cleanupError = errorMessage(error);
      }
    }
    const now = nowIso();
    this.db
      .query(
        `UPDATE cloudflare
         SET last_sync_at = ?, last_sync_error = ?, updated_at = ?
         WHERE id = 1`,
      )
      .run(now, cleanupError, now);
    return this.status();
  }

  private assertDashboardHostnameFree(
    row: CloudflareRow,
    hostname: string,
  ): void {
    const collision = this.desiredHostnames(row.zone_name).find(
      (entry) => entry.zoneId === undefined && entry.hostname === hostname,
    );
    if (collision) {
      throw conflict(
        `'${hostname}' is already used by ${collision.appName} (${collision.environment}). Pick another subdomain or change that app's hostname in its Settings.`,
        "SUBDOMAIN_CONFLICT",
      );
    }
    const custom = this.db
      .query("SELECT id FROM custom_domains WHERE hostname = ?")
      .get(hostname) as { id: string } | null;
    if (custom) {
      throw conflict(
        `'${hostname}' is already added as a custom domain. Pick another subdomain.`,
        "SUBDOMAIN_CONFLICT",
      );
    }
  }

  private async enableDashboardAccess(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    if (row.dashboard_access === 1) {
      await this.syncRow(row);
      return;
    }
    const hostname = dashboardHostnameFor(
      row.zone_name,
      row.dashboard_subdomain,
    );
    const collision = this.desiredHostnames(row.zone_name).find(
      (entry) => entry.zoneId === undefined && entry.hostname === hostname,
    );
    if (collision) {
      throw conflict(
        `'${hostname}' is already used by ${collision.appName} (${collision.environment}). Change that app's subdomain or the dashboard hostname, then try again.`,
        "SUBDOMAIN_CONFLICT",
      );
    }
    const custom = this.db
      .query("SELECT id FROM custom_domains WHERE hostname = ?")
      .get(hostname) as { id: string } | null;
    if (custom) {
      throw conflict(
        `'${hostname}' is already added as a custom domain. Remove that custom domain or change the dashboard hostname, then try again.`,
        "SUBDOMAIN_CONFLICT",
      );
    }
    this.db
      .query(
        "UPDATE cloudflare SET dashboard_access = 1, updated_at = ? WHERE id = 1",
      )
      .run(nowIso());
    try {
      await this.syncRow(this.requireRow());
    } catch (error) {
      const created = this.getRow();
      this.clearDashboardAccess();
      if (created !== null && created.dashboard_access_app_id !== null) {
        await this.deleteAccessResources(
          created,
          apiToken,
          created.dashboard_access_app_id,
          created.dashboard_access_policy_id,
        );
      }
      await this.trySync();
      throw error;
    }
  }

  private async disableDashboardAccess(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    if (row.dashboard_access !== 1) return;
    const hostname = dashboardHostnameFor(
      row.zone_name,
      row.dashboard_subdomain,
    );
    const appId = row.dashboard_access_app_id;
    const policyId = row.dashboard_access_policy_id;
    this.clearDashboardAccess();
    try {
      await this.syncRow(this.requireRow());
      await this.deleteCnameRecord(
        apiToken,
        row.zone_id,
        hostname,
        `${row.tunnel_id}.cfargotunnel.com`,
      );
    } catch (error) {
      this.db
        .query(
          `UPDATE cloudflare
           SET dashboard_access = 1, dashboard_access_app_id = ?,
               dashboard_access_policy_id = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(appId, policyId, nowIso());
      await this.trySync();
      throw error;
    }
    await this.deleteAccessResources(row, apiToken, appId, policyId);
  }

  private clearDashboardAccess(): void {
    this.db
      .query(
        `UPDATE cloudflare
         SET dashboard_access = 0, dashboard_access_app_id = NULL,
             dashboard_access_policy_id = NULL, updated_at = ?
         WHERE id = 1`,
      )
      .run(nowIso());
  }

  private requireRow(): CloudflareRow {
    const row = this.getRow();
    if (!row) {
      throw new HttpError(
        409,
        "CLOUDFLARE_NOT_CONNECTED",
        "Connect Cloudflare first.",
      );
    }
    return row;
  }

  private requireApiRow(): CloudflareRow {
    const row = this.requireRow();
    if (row.mode === "token") {
      throw new HttpError(
        409,
        "CLOUDFLARE_API_MODE_REQUIRED",
        "Dashboard access needs the Cloudflare API connection; reconnect Cloudflare with a zone and API token.",
      );
    }
    return row;
  }

  private async ensureDashboardAccess(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    const hostname = dashboardHostnameFor(
      row.zone_name,
      row.dashboard_subdomain,
    );
    const previousPolicyId = row.dashboard_access_policy_id;
    if (row.dashboard_access_app_id !== null) {
      let existing: CfAccessApp | null;
      try {
        existing = await this.cfFetchOrNull<CfAccessApp>(
          apiToken,
          `/accounts/${row.account_id}/access/apps/${row.dashboard_access_app_id}`,
        );
      } catch (error) {
        throw accessSetupError(error);
      }
      if (existing !== null) {
        const existingHostname = accessAppHostname(existing);
        const current =
          previousPolicyId !== null &&
          (existingHostname === "" ||
            existingHostname === hostname.toLowerCase());
        if (current) return;
        // The app sits on another hostname (a rename, or the legacy
        // `dashboard.<zone>` default) or lost its policy. Create the new app
        // on the new hostname first, then drop the old one, using only the
        // create and delete calls.
        const created = await this.createDashboardAccess(
          row,
          apiToken,
          hostname,
        );
        this.storeDashboardAccess(created, row);
        await this.deleteAccessResources(
          row,
          apiToken,
          existing.id,
          previousPolicyId,
        );
        return;
      }
      if (previousPolicyId !== null) {
        try {
          await this.cfFetchOrNull(
            apiToken,
            `/accounts/${row.account_id}/access/policies/${previousPolicyId}`,
            { method: "DELETE" },
          );
        } catch {
          // The old policy is already gone; nothing left to clean up.
        }
      }
    }
    const created = await this.createDashboardAccess(row, apiToken, hostname);
    this.storeDashboardAccess(created, row);
  }

  private storeDashboardAccess(
    created: { appId: string; policyId: string },
    row: CloudflareRow,
  ): void {
    this.db
      .query(
        `UPDATE cloudflare
         SET dashboard_access_app_id = ?, dashboard_access_policy_id = ?,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(created.appId, created.policyId, nowIso());
    row.dashboard_access_app_id = created.appId;
    row.dashboard_access_policy_id = created.policyId;
  }

  /**
   * Removes the CNAME left behind by the old `dashboard.<zone>` default once
   * the dashboard hostname has moved elsewhere, unless an app, custom domain
   * or the hooks hostname uses it.
   */
  private async cleanupLegacyDashboardHostname(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    const legacy = `${LEGACY_DASHBOARD_LABEL}.${row.zone_name}`;
    const current = dashboardHostnameFor(
      row.zone_name,
      row.dashboard_subdomain,
    );
    if (legacy === current || legacy === hooksHostnameFor(row.zone_name)) {
      return;
    }
    if (
      this.desiredHostnames(row.zone_name).some(
        (entry) => entry.hostname === legacy,
      )
    ) {
      return;
    }
    try {
      await this.deleteCnameRecord(
        apiToken,
        row.zone_id,
        legacy,
        `${row.tunnel_id}.cfargotunnel.com`,
      );
    } catch {
      // Hygiene only; the next sync tries again.
    }
  }

  private async createDashboardAccess(
    row: CloudflareRow,
    apiToken: string,
    hostname: string,
  ): Promise<{ appId: string; policyId: string }> {
    let policyId: string | null = null;
    try {
      const policy = await this.cfFetch<CfAccessPolicy>(
        apiToken,
        `/accounts/${row.account_id}/access/policies`,
        {
          method: "POST",
          body: JSON.stringify({
            name: DASHBOARD_ACCESS_NAME,
            decision: "allow",
            include: [
              { cloudflare_account_member: { account_id: row.account_id } },
            ],
            session_duration: DASHBOARD_ACCESS_SESSION,
          }),
        },
      );
      if (typeof policy?.id !== "string" || policy.id === "") {
        throw new Error("Cloudflare did not return a policy id.");
      }
      policyId = policy.id;
      const app = await this.cfFetch<CfAccessApp>(
        apiToken,
        `/accounts/${row.account_id}/access/apps`,
        {
          method: "POST",
          body: JSON.stringify(dashboardAccessAppBody(hostname, policy.id)),
        },
      );
      if (typeof app?.id !== "string" || app.id === "") {
        throw new Error("Cloudflare did not return an application id.");
      }
      return { appId: app.id, policyId: policy.id };
    } catch (error) {
      if (policyId !== null) {
        try {
          await this.cfFetchOrNull(
            apiToken,
            `/accounts/${row.account_id}/access/policies/${policyId}`,
            { method: "DELETE" },
          );
        } catch {
          // Best effort; the policy is reusable and harmless on its own.
        }
      }
      throw accessSetupError(error);
    }
  }

  private async deleteAccessResources(
    row: CloudflareRow,
    apiToken: string,
    appId: string | null,
    policyId: string | null,
  ): Promise<void> {
    const paths: string[] = [];
    if (appId !== null) {
      paths.push(`/accounts/${row.account_id}/access/apps/${appId}`);
    }
    if (policyId !== null) {
      paths.push(`/accounts/${row.account_id}/access/policies/${policyId}`);
    }
    let failure: string | null = null;
    for (const path of paths) {
      try {
        await this.cfFetchOrNull(apiToken, path, { method: "DELETE" });
      } catch (error) {
        failure = errorMessage(error);
      }
    }
    if (failure !== null) this.setSyncError(failure);
  }

  async sync(): Promise<void> {
    const row = this.getRow();
    if (!row) {
      throw new HttpError(
        409,
        "CLOUDFLARE_NOT_CONNECTED",
        "Connect Cloudflare first.",
      );
    }
    await this.syncRow(row);
  }

  async trySync(): Promise<void> {
    const row = this.getRow();
    if (!row) return;
    try {
      await this.syncRow(row);
    } catch {
      // syncRow stores the error
    }
  }

  async beforeAppDeleted(app: App): Promise<void> {
    const row = this.getRow();
    if (!row || row.mode === "token") return;
    try {
      await this.deleteCustomDomainRecords(
        this.secrets.decrypt(row.api_token_encrypted),
        app.id,
        `${row.tunnel_id}.cfargotunnel.com`,
      );
    } catch (error) {
      this.setSyncError(errorMessage(error));
    }
  }

  async afterAppDeleted(app: AppWithEnvironments): Promise<void> {
    const row = this.getRow();
    if (!row) return;
    if (row.mode === "token") {
      await this.trySync();
      return;
    }

    try {
      const apiToken = this.secrets.decrypt(row.api_token_encrypted);
      const tunnelHost = `${row.tunnel_id}.cfargotunnel.com`;
      for (const environment of app.environments) {
        await this.deleteCnameRecord(
          apiToken,
          row.zone_id,
          hostnameFor(
            app.name,
            environment.name,
            row.zone_name,
            environment.subdomain,
          ),
          tunnelHost,
        );
      }
      await this.deleteCustomDomainRecords(apiToken, app.id, tunnelHost);
    } catch (error) {
      this.setSyncError(errorMessage(error));
    }

    await this.trySync();
  }

  private async deleteCustomDomainRecords(
    apiToken: string,
    appId: string,
    tunnelHost: string,
  ): Promise<void> {
    const customRows = this.db
      .query("SELECT hostname, zone_id FROM custom_domains WHERE app_id = ?")
      .all(appId) as Array<{ hostname: string; zone_id: string }>;
    for (const custom of customRows) {
      await this.deleteCnameRecord(
        apiToken,
        custom.zone_id,
        custom.hostname,
        tunnelHost,
      );
    }
    this.db.query("DELETE FROM custom_domains WHERE app_id = ?").run(appId);
  }

  async setSubdomain(
    appId: string,
    environmentName: EnvironmentName,
    input: unknown,
  ): Promise<Environment> {
    const app = this.apps.get(appId);
    const environment = app.environments.find(
      (entry) => entry.name === environmentName,
    );
    if (!environment) {
      throw notFound("Environment not found", "ENVIRONMENT_NOT_FOUND");
    }
    const record = asRecord(input);
    const raw = record.subdomain;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      throw badRequest(
        "subdomain must be a string or null",
        "INVALID_SUBDOMAIN",
      );
    }
    const subdomain = normalizeSubdomain(raw ?? null);
    if (
      subdomain !== null &&
      subdomain !== APEX_SUBDOMAIN &&
      !SUBDOMAIN_RE.test(subdomain)
    ) {
      throw badRequest(
        "subdomain must be one DNS label like app, or @ for the zone root",
        "INVALID_SUBDOMAIN",
      );
    }

    const label = subdomainLabelFor(app.name, environmentName, subdomain);
    if (label === "hooks") {
      throw conflict(
        "'hooks' is reserved for the deploy API hostname.",
        "SUBDOMAIN_CONFLICT",
      );
    }
    if (label === "bunstation") {
      throw conflict(
        "'bunstation' is reserved for the dashboard hostname.",
        "SUBDOMAIN_CONFLICT",
      );
    }
    for (const other of this.apps.list()) {
      for (const otherEnvironment of other.environments) {
        if (other.id === app.id && otherEnvironment.name === environmentName) {
          continue;
        }
        const otherLabel = subdomainLabelFor(
          other.name,
          otherEnvironment.name,
          otherEnvironment.subdomain,
        );
        if (otherLabel === label) {
          throw conflict(
            `The subdomain '${label}' is already used by ${other.name} (${otherEnvironment.name}).`,
            "SUBDOMAIN_CONFLICT",
          );
        }
      }
    }
    const cloudflareRow = this.getRow();
    const zoneName =
      cloudflareRow !== null && cloudflareRow.mode === "api"
        ? cloudflareRow.zone_name
        : null;
    if (zoneName !== null) {
      const hostname = hostnameFor(
        app.name,
        environmentName,
        zoneName,
        subdomain,
      );
      const custom = this.db
        .query("SELECT id FROM custom_domains WHERE hostname = ?")
        .get(hostname) as { id: string } | null;
      if (custom) {
        throw conflict(
          `'${hostname}' is already added as a custom domain.`,
          "SUBDOMAIN_CONFLICT",
        );
      }
      if (
        cloudflareRow !== null &&
        cloudflareRow.dashboard_access === 1 &&
        hostname ===
          dashboardHostnameFor(zoneName, cloudflareRow.dashboard_subdomain)
      ) {
        throw conflict(
          `'${hostname}' is the dashboard hostname. Pick another subdomain.`,
          "SUBDOMAIN_CONFLICT",
        );
      }
    }

    if (environment.subdomain === subdomain) return environment;

    const now = nowIso();
    this.db
      .query(
        "UPDATE environments SET subdomain = ?, updated_at = ? WHERE id = ?",
      )
      .run(subdomain, now, environment.id);
    const updated: Environment = {
      ...environment,
      subdomain,
      updatedAt: now,
    };
    if (cloudflareRow === null || zoneName === null) return updated;

    const oldHostname = hostnameFor(
      app.name,
      environmentName,
      zoneName,
      environment.subdomain,
    );
    const newHostname = hostnameFor(
      app.name,
      environmentName,
      zoneName,
      subdomain,
    );
    try {
      await this.syncRow(cloudflareRow);
    } catch (error) {
      this.db
        .query(
          "UPDATE environments SET subdomain = ?, updated_at = ? WHERE id = ?",
        )
        .run(environment.subdomain, environment.updatedAt, environment.id);
      await this.trySync();
      throw error;
    }
    if (oldHostname !== newHostname) {
      try {
        const apiToken = this.secrets.decrypt(
          cloudflareRow.api_token_encrypted,
        );
        await this.deleteCnameRecord(
          apiToken,
          cloudflareRow.zone_id,
          oldHostname,
          `${cloudflareRow.tunnel_id}.cfargotunnel.com`,
        );
      } catch (error) {
        this.setSyncError(errorMessage(error));
      }
    }
    return updated;
  }

  listCustomDomains(appId: string): CustomDomainInfo[] {
    const app = this.apps.get(appId);
    const rows = this.db
      .query(
        `SELECT ${CUSTOM_DOMAIN_COLUMNS} FROM custom_domains
         WHERE app_id = ? ORDER BY hostname ASC`,
      )
      .all(appId) as CustomDomainRow[];
    return rows.map((row) => this.toCustomDomainInfo(row, app.name));
  }

  async addCustomDomain(
    appId: string,
    input: unknown,
  ): Promise<CustomDomainInfo> {
    const app = this.apps.get(appId);
    const record = asRecord(input);
    const environment = parseEnvironment(
      getString(record, "environment", { required: true })!,
    );
    const hostnameRaw = getString(record, "hostname", { required: true })!;
    const hostname = normalizeDomain(hostnameRaw);
    if (hostname.length > 253 || !CUSTOM_DOMAIN_RE.test(hostname)) {
      throw badRequest(
        "hostname must be a domain like app.example.org",
        "INVALID_CUSTOM_DOMAIN",
      );
    }

    const row = this.getRow();
    if (!row) {
      throw new HttpError(
        409,
        "CLOUDFLARE_NOT_CONNECTED",
        "Connect Cloudflare first.",
      );
    }
    if (row.mode === "token") {
      throw new HttpError(
        409,
        "CLOUDFLARE_API_MODE_REQUIRED",
        "Custom domains need the Cloudflare API connection; reconnect Cloudflare with a zone and API token.",
      );
    }

    if (
      hostname === hooksHostnameFor(row.zone_name) ||
      this.generatedHostnames(row.zone_name).includes(hostname)
    ) {
      throw new HttpError(
        409,
        "CUSTOM_DOMAIN_EXISTS",
        `'${hostname}' is already used by an app environment or the hooks hostname.`,
      );
    }
    if (
      row.dashboard_access === 1 &&
      hostname === dashboardHostnameFor(row.zone_name, row.dashboard_subdomain)
    ) {
      throw conflict(
        `'${hostname}' is reserved for the dashboard hostname.`,
        "CUSTOM_DOMAIN_EXISTS",
      );
    }
    const existing = this.db
      .query("SELECT id FROM custom_domains WHERE hostname = ?")
      .get(hostname) as { id: string } | null;
    if (existing) {
      throw new HttpError(
        409,
        "CUSTOM_DOMAIN_EXISTS",
        `'${hostname}' is already added as a custom domain.`,
      );
    }

    const apiToken = this.secrets.decrypt(row.api_token_encrypted);
    const zone = await this.findZoneForHostname(apiToken, hostname);
    if (!zone) {
      throw new HttpError(
        400,
        "CUSTOM_DOMAIN_ZONE_NOT_FOUND",
        `No Cloudflare zone on this account covers '${hostname}'. Add the domain to the same Cloudflare account and give the token's Zone policy DNS & Zones → Zone: Read and DNS: Edit.`,
      );
    }

    const id = newId();
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO custom_domains
          (id, app_id, environment, hostname, zone_id, zone_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, app.id, environment, hostname, zone.id, zone.name, now, now);
    const created: CustomDomainRow = {
      id,
      app_id: app.id,
      environment,
      hostname,
      zone_id: zone.id,
      zone_name: zone.name,
      created_at: now,
      updated_at: now,
    };
    try {
      await this.syncRow(row);
    } catch (error) {
      this.db.query("DELETE FROM custom_domains WHERE id = ?").run(id);
      await this.trySync();
      throw error;
    }
    return this.toCustomDomainInfo(created, app.name);
  }

  async removeCustomDomain(domainId: string): Promise<void> {
    const row = this.getCustomDomainRow(domainId);
    if (!row) {
      throw new HttpError(
        404,
        "CUSTOM_DOMAIN_NOT_FOUND",
        "Custom domain not found.",
      );
    }
    const cloudflare = this.getRow();
    let deleteError: string | null = null;
    if (cloudflare !== null && cloudflare.mode !== "token") {
      try {
        const apiToken = this.secrets.decrypt(cloudflare.api_token_encrypted);
        await this.deleteCnameRecord(
          apiToken,
          row.zone_id,
          row.hostname,
          `${cloudflare.tunnel_id}.cfargotunnel.com`,
        );
      } catch (error) {
        deleteError = errorMessage(error);
      }
    }
    this.db.query("DELETE FROM custom_domains WHERE id = ?").run(domainId);
    if (cloudflare !== null) {
      await this.trySync();
      if (deleteError !== null) this.setSyncError(deleteError);
    }
  }

  private async syncRow(row: CloudflareRow): Promise<void> {
    try {
      if (row.mode === "token") {
        const tunnelToken = this.secrets.decrypt(row.tunnel_token_encrypted);
        this.cloudflared.start(tunnelToken);
      } else {
        const apiToken = this.secrets.decrypt(row.api_token_encrypted);
        const tunnelToken = this.secrets.decrypt(row.tunnel_token_encrypted);
        this.cloudflared.start(tunnelToken);
        // Create or repair the Access application before the hostname is
        // routed, so the dashboard is never reachable without its gate.
        if (row.dashboard_access === 1) {
          await this.ensureDashboardAccess(row, apiToken);
        }
        await this.pushIngress(row, apiToken);
        await this.reconcileDns(row, apiToken);
        if (row.dashboard_access === 1) {
          await this.cleanupLegacyDashboardHostname(row, apiToken);
        }
      }
      const now = nowIso();
      this.db
        .query(
          `UPDATE cloudflare
           SET last_sync_at = ?, last_sync_error = NULL, updated_at = ?
           WHERE id = 1`,
        )
        .run(now, now);
    } catch (error) {
      this.setSyncError(errorMessage(error));
      throw error;
    }
  }

  private async pushIngress(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    const entries = this.desiredHostnames(row.zone_name);
    const dashboardHostname =
      row.dashboard_access === 1
        ? dashboardHostnameFor(row.zone_name, row.dashboard_subdomain)
        : null;
    if (dashboardHostname !== null) {
      const clash = entries.find(
        (entry) => entry.hostname === dashboardHostname,
      );
      if (clash) {
        throw conflict(
          `'${dashboardHostname}' is used by ${clash.appName} (${clash.environment}) and by dashboard access. Change one of those hostnames.`,
          "SUBDOMAIN_CONFLICT",
        );
      }
    }
    const ingress = [
      ...entries.map((entry) => ({
        hostname: entry.hostname,
        service: `http://${entry.target}`,
        originRequest: {},
      })),
      ...(dashboardHostname !== null
        ? [
            {
              hostname: dashboardHostname,
              service: `http://127.0.0.1:${this.managementPort}`,
              originRequest: {},
            },
          ]
        : []),
      {
        hostname: hooksHostnameFor(row.zone_name),
        service: `http://127.0.0.1:${this.deployPort}`,
        originRequest: {},
      },
      { service: "http_status:404" },
    ];
    await this.cfFetch(
      apiToken,
      `/accounts/${row.account_id}/cfd_tunnel/${row.tunnel_id}/configurations`,
      {
        method: "PUT",
        body: JSON.stringify({ config: { ingress } }),
      },
    );
  }

  private async reconcileDns(
    row: CloudflareRow,
    apiToken: string,
  ): Promise<void> {
    const tunnelHost = `${row.tunnel_id}.cfargotunnel.com`;
    await Promise.all([
      ...this.desiredHostnames(row.zone_name).map((entry) =>
        this.ensureDnsRecord(
          apiToken,
          entry.zoneId ?? row.zone_id,
          entry.hostname,
          tunnelHost,
        ),
      ),
      this.ensureDnsRecord(
        apiToken,
        row.zone_id,
        hooksHostnameFor(row.zone_name),
        tunnelHost,
      ),
      ...(row.dashboard_access === 1
        ? [
            this.ensureDnsRecord(
              apiToken,
              row.zone_id,
              dashboardHostnameFor(row.zone_name, row.dashboard_subdomain),
              tunnelHost,
            ),
          ]
        : []),
    ]);
  }

  private async ensureDnsRecord(
    apiToken: string,
    zoneId: string,
    hostname: string,
    tunnelHost: string,
  ): Promise<void> {
    const records = await this.cfFetch<CfDnsRecord[]>(
      apiToken,
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}&per_page=50`,
    );
    const existing = records.find(
      (record) =>
        (record.name ?? "").toLowerCase() === hostname.toLowerCase() &&
        isAddressRecord(record.type),
    );

    if (!existing) {
      await this.cfFetch(apiToken, `/zones/${zoneId}/dns_records`, {
        method: "POST",
        body: JSON.stringify({
          type: "CNAME",
          name: hostname,
          content: tunnelHost,
          proxied: true,
        }),
      });
      return;
    }

    if (
      (existing.type ?? "").toUpperCase() !== "CNAME" ||
      (existing.content ?? "").toLowerCase() !== tunnelHost.toLowerCase()
    ) {
      throw conflict(
        `DNS record for ${hostname} already exists (${existing.type ?? "unknown"} to ${existing.content ?? "unknown"}). Remove that record in Cloudflare first.`,
        "DNS_RECORD_CONFLICT",
      );
    }

    if (existing.proxied !== true) {
      await this.cfFetch(
        apiToken,
        `/zones/${zoneId}/dns_records/${existing.id}`,
        { method: "PATCH", body: JSON.stringify({ proxied: true }) },
      );
    }
  }

  private async deleteCnameRecord(
    apiToken: string,
    zoneId: string,
    hostname: string,
    tunnelHost: string,
  ): Promise<void> {
    const records = await this.cfFetch<CfDnsRecord[]>(
      apiToken,
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}&per_page=50`,
    );
    for (const record of records) {
      if ((record.name ?? "").toLowerCase() !== hostname.toLowerCase()) {
        continue;
      }
      if (record.type !== "CNAME") continue;
      if ((record.content ?? "").toLowerCase() !== tunnelHost.toLowerCase()) {
        continue;
      }
      await this.cfFetch(
        apiToken,
        `/zones/${zoneId}/dns_records/${record.id}`,
        { method: "DELETE" },
      );
    }
  }

  private async findZoneForHostname(
    apiToken: string,
    hostname: string,
  ): Promise<CfZone | null> {
    const zones = await this.cfFetch<CfZone[]>(apiToken, "/zones?per_page=50");
    const matches = zones
      .filter(
        (zone) => hostname === zone.name || hostname.endsWith(`.${zone.name}`),
      )
      .sort((left, right) => right.name.length - left.name.length);
    return matches[0] ?? null;
  }

  private generatedHostnames(zoneName: string): string[] {
    const hostnames: string[] = [];
    for (const app of this.apps.list()) {
      for (const environment of app.environments) {
        hostnames.push(
          hostnameFor(
            app.name,
            environment.name,
            zoneName,
            environment.subdomain,
          ),
        );
      }
    }
    return hostnames;
  }

  private getCustomDomainRow(domainId: string): CustomDomainRow | null {
    return this.db
      .query(`SELECT ${CUSTOM_DOMAIN_COLUMNS} FROM custom_domains WHERE id = ?`)
      .get(domainId) as CustomDomainRow | null;
  }

  private toCustomDomainInfo(
    row: CustomDomainRow,
    appName: string,
  ): CustomDomainInfo {
    return {
      id: row.id,
      appId: row.app_id,
      appName,
      environment: row.environment,
      hostname: row.hostname,
      url: `https://${row.hostname}`,
      zoneName: row.zone_name,
    };
  }

  private desiredHostnames(zoneName: string): DesiredHostname[] {
    const hostnames: DesiredHostname[] = [];
    for (const app of this.apps.list()) {
      for (const environment of ENVIRONMENT_NAMES) {
        const entry = app.environments.find((env) => env.name === environment);
        if (!entry) continue;
        const hostname = hostnameFor(
          app.name,
          environment,
          zoneName,
          entry.subdomain,
        );
        hostnames.push({
          appId: app.id,
          appName: app.name,
          environment,
          hostname,
          url: `https://${hostname}`,
          target: `127.0.0.1:${entry.port}`,
          port: entry.port,
        });
      }
    }
    const customRows = this.db
      .query(
        `SELECT d.app_id, d.environment, d.hostname, d.zone_id,
                a.name AS app_name, e.port AS port
         FROM custom_domains d
         JOIN apps a ON a.id = d.app_id
         JOIN environments e ON e.app_id = d.app_id AND e.name = d.environment
         ORDER BY d.hostname ASC`,
      )
      .all() as Array<{
      app_id: string;
      environment: EnvironmentName;
      hostname: string;
      zone_id: string;
      app_name: string;
      port: number;
    }>;
    for (const entry of customRows) {
      hostnames.push({
        appId: entry.app_id,
        appName: entry.app_name,
        environment: entry.environment,
        hostname: entry.hostname,
        url: `https://${entry.hostname}`,
        target: `127.0.0.1:${entry.port}`,
        port: entry.port,
        zoneId: entry.zone_id,
      });
    }
    return hostnames;
  }

  private getRow(): CloudflareRow | null {
    return this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM cloudflare WHERE id = 1`)
      .get() as CloudflareRow | null;
  }

  private setSyncError(message: string): void {
    this.log?.(`[cloudflare] ${message}`);
    this.db
      .query(
        "UPDATE cloudflare SET last_sync_error = ?, updated_at = ? WHERE id = 1",
      )
      .run(message, nowIso());
  }

  private async cfFetch<T>(
    apiToken: string,
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const result = await this.cfRequest<T>(apiToken, path, init, false);
    return result as T;
  }

  /** Like cfFetch, but a 404 from Cloudflare comes back as null. */
  private async cfFetchOrNull<T>(
    apiToken: string,
    path: string,
    init: RequestInit = {},
  ): Promise<T | null> {
    return (await this.cfRequest<T | null>(apiToken, path, init, true)) ?? null;
  }

  private async cfRequest<T>(
    apiToken: string,
    path: string,
    init: RequestInit,
    allowNotFound: boolean,
  ): Promise<T | null> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${apiToken}`);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
      });
    } catch (error) {
      throw new HttpError(
        502,
        "CLOUDFLARE_UNREACHABLE",
        `Could not reach the Cloudflare API: ${errorMessage(error)}`,
      );
    }

    if (allowNotFound && response.status === 404) {
      return null;
    }

    let envelope: CfEnvelope<T>;
    try {
      envelope = (await response.json()) as CfEnvelope<T>;
    } catch {
      throw new HttpError(
        502,
        "CLOUDFLARE_BAD_RESPONSE",
        `Cloudflare API returned ${response.status} without JSON.`,
      );
    }

    if (!response.ok || !envelope.success) {
      const message =
        envelope.errors
          ?.map((item) => item.message)
          .filter(
            (item): item is string => typeof item === "string" && item !== "",
          )
          .join("; ") || `Cloudflare API returned ${response.status}.`;
      throw new HttpError(502, "CLOUDFLARE_API_ERROR", message);
    }
    return envelope.result;
  }
}

function disabledDashboardAccess(): CloudflareStatus["dashboardAccess"] {
  return { enabled: false, subdomain: null, hostname: null, url: null };
}

function accessAppHostname(app: CfAccessApp): string {
  const raw = app.domain ?? app.destinations?.[0]?.uri ?? "";
  return (raw.trim().toLowerCase().split("/")[0] ?? "").trim();
}

function dashboardAccessAppBody(hostname: string, policyId: string) {
  return {
    name: DASHBOARD_ACCESS_NAME,
    domain: hostname,
    type: "self_hosted",
    session_duration: DASHBOARD_ACCESS_SESSION,
    policies: [{ id: policyId, precedence: 1 }],
  };
}

function accessSetupError(error: unknown): HttpError {
  const reason = errorMessage(error);
  return new HttpError(
    400,
    "CLOUDFLARE_ACCESS_SETUP",
    `Cloudflare Access is not ready on this account: ${reason} Open Cloudflare Zero Trust (one.dash.cloudflare.com) once to accept the free plan, check the API token has Account → Access: Apps and Policies: Edit, then try again.`,
  );
}

const CUSTOM_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function normalizeSubdomain(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

function isAddressRecord(type: string | undefined): boolean {
  const normalized = (type ?? "").toUpperCase();
  return normalized === "A" || normalized === "AAAA" || normalized === "CNAME";
}

function toPublicHostname(entry: DesiredHostname): CloudflareHostname {
  return {
    appId: entry.appId,
    appName: entry.appName,
    environment: entry.environment,
    hostname: entry.hostname,
    url: entry.url,
    target: entry.target,
  };
}
