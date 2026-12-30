import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import {
  appPodBudget,
  cloudValkeyEnv,
  computeValkeySizing,
  valkeyMemoryLimitMi,
  formatMi,
} from './sizing';
import { TenantStatus, ValkeyInstanceStatus } from '@prisma/client';
import * as k8s from '@kubernetes/client-node';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Route53Client, ChangeResourceRecordSetsCommand, ListResourceRecordSetsCommand } from '@aws-sdk/client-route-53';

const execFileAsync = promisify(execFile);

// A Valkey instance name must be a single DNS label so it can form a Helm
// release name (valkey-<name>). The public SNI host is derived from the
// instance id, not the name (see valkeyHostLabel), so names need not be
// globally unique.
const VALKEY_NAME_PATTERN = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

// Namespace of the shared demo observability stack
// (proprietary/infra/k8s/demo-observability/). Single source for the demo
// tenant's NetworkPolicy peers and the default OTLP mirror endpoint — these
// must agree or the mirror's traffic is silently dropped by the CNI.
const DEMO_OBSERVABILITY_NAMESPACE = 'demo-observability';
const DEMO_OBSERVABILITY_PROMETHEUS_PORT = 9090;

// db-credentials keys the Monitor Deployment references as non-optional
// secretKeyRefs. The Deployment env entries are generated from this list so the
// Secret key set and the pod env cannot drift (a key here with no Secret value
// wedges the pod in CreateContainerConfigError).
const CORE_SECRET_ENV_KEYS = [
  'STORAGE_URL',
  'CLOUD_MODE',
  'AUTH_PUBLIC_KEY',
  'SESSION_SECRET',
  'OTEL_INGEST_TOKEN',
  'PROMETHEUS_METRICS_TOKEN',
  'ENTITLEMENT_API_URL',
  'ENTITLEMENT_API_KEY',
] as const;

// The public SNI host is an opaque, stable label derived from the instance id
// rather than its name: this keeps it globally unique on the shared wildcard
// endpoint (no cross-tenant collisions) without leaking the friendly name.
function valkeyHostLabel(instanceId: string): string {
  const hash = crypto.createHash('sha256').update(instanceId).digest('hex');
  // 'vk' prefix guarantees a leading letter (valid DNS label).
  return `vk${hash.slice(0, 16)}`;
}

// ACL rules for the app user. +@all minus an explicit deny-list of genuinely
// destructive commands (kept in sync with charts/valkey-search secret.yaml).
// Blanket -@dangerous is too broad: it strips the observability commands
// (INFO/CLIENT/SLOWLOG/LATENCY/CONFIG GET/MONITOR) Monitor relies on.
const VALKEY_USER_ACL_RULES =
  '~* &* +@all -flushall -flushdb -swapdb -shutdown -debug -failover ' +
  '-replicaof -slaveof -save -bgsave -bgrewriteaof -migrate -module ' +
  '-config|set -config|rewrite -acl|setuser -acl|deluser -acl|load -acl|save';

@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);
  private readonly kc: k8s.KubeConfig;
  private readonly coreApi: k8s.CoreV1Api;
  private readonly appsApi: k8s.AppsV1Api;
  private readonly batchApi: k8s.BatchV1Api;
  private readonly networkingApi: k8s.NetworkingV1Api;
  // Generic object client used to apply the rendered valkey-search chart,
  // including the Traefik IngressRouteTCP CRD that the typed clients can't.
  private readonly objectApi: k8s.KubernetesObjectApi;

  // Valkey instance provisioning config
  private readonly valkeyChartPath: string;
  private readonly valkeyDomain: string;
  private readonly valkeyImageTag: string;
  private readonly valkeyStorageClass: string;
  private readonly helmBin: string;

  // Infrastructure constants
  private readonly ecrImage: string;
  private readonly acmCertArn: string;
  private readonly albGroupName: string;
  private readonly appDomain: string;
  private readonly route53ZoneId: string;
  private readonly route53Client: Route53Client;

  // RDS connection info (used to build connection URL for K8s Jobs)
  private readonly rdsHost: string;
  private readonly rdsPort: number;
  private readonly rdsUser: string;
  private readonly rdsPassword: string;
  private readonly rdsDatabase: string;

  // Auth public key (passed to tenant pods for JWT verification)
  private readonly authPublicKey: string;

  // OTLP endpoint for the demo tenant's metrics mirror
  private readonly demoOtlpEndpoint: string;

  // Entitlement API config (passed to tenant pods for workspace management)
  private readonly entitlementApiUrl: string;
  private readonly entitlementApiKey: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {
    // Initialize K8s client
    this.kc = this.getK8sClient();
    this.coreApi = this.kc.makeApiClient(k8s.CoreV1Api);
    this.appsApi = this.kc.makeApiClient(k8s.AppsV1Api);
    this.batchApi = this.kc.makeApiClient(k8s.BatchV1Api);
    this.networkingApi = this.kc.makeApiClient(k8s.NetworkingV1Api);
    this.objectApi = k8s.KubernetesObjectApi.makeApiClient(this.kc);

    // Valkey instance provisioning config (chart bundled into the image)
    this.valkeyChartPath = this.config.get<string>('VALKEY_CHART_PATH', '/app/charts/valkey-search');
    this.valkeyDomain = this.config.get<string>('VALKEY_DOMAIN', 'valkey.app.betterdb.com');
    this.valkeyImageTag = this.config.get<string>('VALKEY_IMAGE_TAG', '9.1-alpine');
    // The cluster has no default StorageClass, so the PVC must name one
    // explicitly or it stays unbound. gp2 is the EBS class present on EKS.
    this.valkeyStorageClass = this.config.get<string>('VALKEY_STORAGE_CLASS', 'gp2');
    this.helmBin = this.config.get<string>('HELM_BIN', 'helm');

    // Load infrastructure config
    this.ecrImage = this.config.get<string>('ECR_IMAGE', '811740411689.dkr.ecr.us-east-1.amazonaws.com/betterdb');
    this.acmCertArn = this.config.get<string>('ACM_CERT_ARN', 'arn:aws:acm:us-east-1:811740411689:certificate/5124962a-e39c-4629-93d0-04275ba4167e');
    this.albGroupName = this.config.get<string>('ALB_GROUP_NAME', 'betterdb-tenants');
    this.appDomain = this.config.get<string>('APP_DOMAIN', 'app.betterdb.com');
    this.route53ZoneId = this.config.get<string>('ROUTE53_ZONE_ID', '');
    this.route53Client = new Route53Client({ region: 'us-east-1' });
    if (!this.route53ZoneId) {
      this.logger.warn('ROUTE53_ZONE_ID not set - tenant DNS records will not be created automatically');
    }

    // Load RDS config (used to build connection URL for schema Jobs)
    const isCloudMode = this.config.get<string>('CLOUD_MODE') === 'true';
    if (isCloudMode) {
      this.rdsHost = this.config.getOrThrow<string>('RDS_HOST');
      this.rdsUser = this.config.getOrThrow<string>('RDS_USER');
      this.rdsPassword = this.config.getOrThrow<string>('RDS_PASSWORD');
    } else {
      this.rdsHost = this.config.get<string>('RDS_HOST', 'localhost');
      this.rdsUser = this.config.get<string>('RDS_USER', 'betterdb');
      this.rdsPassword = this.config.get<string>('RDS_PASSWORD', '');
    }
    this.rdsPort = this.config.get<number>('RDS_PORT', 5432);
    this.rdsDatabase = this.config.get<string>('RDS_DATABASE', 'betterdb');

    // Load auth public key (passed to tenant pods for JWT verification)
    this.authPublicKey = this.config.get<string>('AUTH_PUBLIC_KEY', '');
    if (!this.authPublicKey) {
      this.logger.warn('AUTH_PUBLIC_KEY not set - tenant pods will not be able to verify auth tokens');
    }

    // OTLP endpoint the demo tenant mirrors its metrics to (the demo
    // observability stack's Prometheus native OTLP receiver; the app's
    // exporter appends /v1/metrics). See proprietary/infra/k8s/demo-observability/.
    // NOTE: if you override this, also update the demo tenant's egress
    // NetworkPolicy (tenantIsolationSpec, DEMO_OBSERVABILITY_NAMESPACE /
    // DEMO_OBSERVABILITY_PROMETHEUS_PORT) — the policy only permits egress to
    // the default namespace:port, so a mismatched override is silently dropped
    // by the CNI.
    this.demoOtlpEndpoint = this.config.get<string>(
      'DEMO_OTLP_ENDPOINT',
      `http://prometheus.${DEMO_OBSERVABILITY_NAMESPACE}.svc.cluster.local:${DEMO_OBSERVABILITY_PROMETHEUS_PORT}/api/v1/otlp`,
    );

    // Load entitlement API config (passed to tenant pods for workspace management)
    this.entitlementApiUrl = this.config.get<string>('ENTITLEMENT_API_URL', 'http://entitlement.system.svc.cluster.local:3002');
    this.entitlementApiKey = this.config.get<string>('ENTITLEMENT_API_KEY', '');
    if (!this.entitlementApiKey) {
      this.logger.warn('ENTITLEMENT_API_KEY not set - tenant pods will not be able to call entitlement API');
    }
  }

  private getK8sClient(): k8s.KubeConfig {
    const kc = new k8s.KubeConfig();
    const inClusterTokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token';

    if (fs.existsSync(inClusterTokenPath)) {
      kc.loadFromCluster();
      this.logger.log('Using in-cluster K8s configuration');
    } else {
      kc.loadFromDefault();
      this.logger.log('Using default kubeconfig');
    }
    return kc;
  }

  async provisionTenant(tenantId: string): Promise<void> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${tenantId} not found`);
    }

    if (tenant.status !== 'pending' && tenant.status !== 'error') {
      throw new BadRequestException(`Cannot provision tenant with status '${tenant.status}'. Must be 'pending' or 'error'.`);
    }

    const namespace = `tenant-${tenant.subdomain}`;
    const schemaName = tenant.dbSchema;
    const hostname = `${tenant.subdomain}.${this.appDomain}`;

    // Validate imageTag - fail fast with clear error if missing
    const imageTag = tenant.imageTag || this.config.get<string>('DEFAULT_IMAGE_TAG');
    if (!imageTag) {
      throw new Error('No imageTag set on tenant and no DEFAULT_IMAGE_TAG configured');
    }

    this.logger.log(`Starting provisioning for tenant ${tenant.subdomain} (${tenantId}) with image tag: ${imageTag}`);

    try {
      // Step 1: Update status to provisioning
      await this.updateTenantStatus(tenantId, 'provisioning');

      // Step 2: Create K8s Namespace
      this.logger.log(`[${tenant.subdomain}] Creating K8s namespace: ${namespace}`);
      await this.createNamespace(namespace, tenant.subdomain);

      // Step 3: Create K8s Secret with DB credentials
      this.logger.log(`[${tenant.subdomain}] Creating K8s secret: db-credentials`);
      const storageUrl = this.buildStorageUrl();
      await this.createDbSecret(namespace, storageUrl, tenant.isDemo);

      // Step 4: Create PostgreSQL schema via K8s Job (needs namespace to exist)
      this.logger.log(`[${tenant.subdomain}] Creating PostgreSQL schema via K8s Job: ${schemaName}`);
      await this.createSchemaViaJob(namespace, schemaName);

      // Step 5: Create/converge K8s NetworkPolicy (tenant isolation).
      // ensureTenantNetworkPolicy both creates it when absent and brings an
      // existing one up to the current spec, so re-provisions pick up
      // later-added rules (e.g. the demo tenant's demo-observability rules).
      this.logger.log(`[${tenant.subdomain}] Creating K8s network policy`);
      await this.ensureTenantNetworkPolicy(namespace, tenant.isDemo);

      // Step 6: Create K8s ResourceQuota. Keep the Valkey headroom if this
      // tenant already has a managed instance, so re-provisioning the tenant
      // doesn't shrink the quota below what the running Valkey pod needs.
      this.logger.log(`[${tenant.subdomain}] Creating K8s resource quota`);
      // v1 caps tenants at one instance, so findFirst is sufficient; size the
      // quota to that instance's maxmemory so re-provisioning never shrinks the
      // quota below what its running Valkey pod already requests.
      const existingValkey = await this.prisma.valkeyInstance.findFirst({
        where: { tenantId, status: { not: 'deleting' } },
      });
      await this.createResourceQuota(
        namespace,
        existingValkey ? { maxmemory: existingValkey.maxmemory } : false,
        tenant.isDemo,
      );

      // Step 7: Create K8s Deployment
      this.logger.log(`[${tenant.subdomain}] Creating K8s deployment`);
      await this.createDeployment(
        namespace,
        tenant.subdomain,
        imageTag,
        schemaName,
        tenant.isDemo,
        existingValkey
          ? cloudValkeyEnv(
              `${valkeyHostLabel(existingValkey.id)}.${this.valkeyDomain}`,
              existingValkey.maxmemory,
            )
          : [],
      );

      // Step 8: Create K8s Service
      this.logger.log(`[${tenant.subdomain}] Creating K8s service`);
      await this.createService(namespace, tenant.subdomain);

      // Step 9: Create K8s Ingress
      this.logger.log(`[${tenant.subdomain}] Creating K8s ingress for ${hostname}`);
      await this.createIngress(namespace, tenant.subdomain, hostname, tenant.isDemo ? [this.demoHostname()] : []);

      // Step 10: Wait for ALB to assign a hostname and create Route53 CNAME
      this.logger.log(`[${tenant.subdomain}] Waiting for ALB hostname...`);
      const albHostname = await this.waitForIngressHostname(namespace, 3 * 60 * 1000);
      this.logger.log(`[${tenant.subdomain}] Creating Route53 CNAME → ${albHostname}`);
      await this.createRoute53Record(tenant.subdomain, albHostname);

      if (tenant.isDemo) {
        this.logger.log(`[${tenant.subdomain}] Creating demo Route53 CNAME → ${albHostname}`);
        await this.createRoute53Record('demo', albHostname);
      }

      // Step 11: Wait for deployment readiness
      this.logger.log(`[${tenant.subdomain}] Waiting for deployment readiness...`);
      await this.waitForDeploymentReady(namespace, 6 * 60 * 1000);

      // Step 12: Update status to ready
      await this.updateTenantStatus(tenantId, 'ready');
      this.logger.log(`[${tenant.subdomain}] Provisioning complete! Tenant is ready at https://${hostname}`);

      // Step 13: Send welcome email (non-blocking — don't fail provisioning if email fails)
      if (!tenant.isDemo) {
        this.email.sendWelcomeEmail(tenant.email, `https://${hostname}`).catch((err) => {
          this.logger.error(`[${tenant.subdomain}] Failed to send welcome email: ${err?.message}`);
        });
      }

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`[${tenant.subdomain}] Provisioning failed: ${errorMessage}`);
      await this.updateTenantStatus(tenantId, 'error', errorMessage);
      throw error;
    }
  }

  async deprovisionTenant(tenantId: string): Promise<void> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${tenantId} not found`);
    }

    const namespace = `tenant-${tenant.subdomain}`;
    const schemaName = tenant.dbSchema;

    this.logger.log(`Starting deprovisioning for tenant ${tenant.subdomain} (${tenantId})`);

    try {
      // Step 1: Update status to deleting
      await this.updateTenantStatus(tenantId, 'deleting');

      // Step 2: Scale the tenant app down to zero so its pods release the
      // namespace ResourceQuota. The app deployment requests the full quota, so
      // without this the schema-drop Job pod is rejected ("exceeded quota") and
      // can never be scheduled.
      this.logger.log(`[${tenant.subdomain}] Scaling tenant app down to free namespace quota`);
      await this.scaleDownTenantApp(namespace);

      // Step 3: Drop PostgreSQL schema via K8s Job (must run before namespace deletion)
      try {
        this.logger.log(`[${tenant.subdomain}] Dropping PostgreSQL schema via K8s Job: ${schemaName}`);
        await this.dropSchemaViaJob(namespace, schemaName);
      } catch (error: any) {
        // If namespace doesn't exist, skip schema drop (already cleaned up)
        if (this.isNotFoundError(error)) {
          this.logger.warn(`[${tenant.subdomain}] Namespace not found, skipping schema drop`);
        } else {
          throw error;
        }
      }

      // Step 4: Delete Route53 CNAME record
      this.logger.log(`[${tenant.subdomain}] Deleting Route53 CNAME record`);
      await this.deleteRoute53Record(tenant.subdomain);

      if (tenant.isDemo) {
        this.logger.log(`[${tenant.subdomain}] Deleting demo Route53 CNAME record`);
        await this.deleteRoute53Record('demo');
      }

      // Step 5: Delete K8s Namespace (cascades to all resources)
      this.logger.log(`[${tenant.subdomain}] Deleting K8s namespace: ${namespace}`);
      await this.deleteNamespace(namespace);

      // Step 6: Hard delete tenant record. Dependent rows reference the tenant
      // with RESTRICT (no cascade), so they must be removed first or the delete
      // throws a foreign-key violation. The tenant's k8s resources (including any
      // Valkey instances) are already gone with the namespace in Step 5.
      //
      // Use deleteMany (not delete) for the tenant row so this step is idempotent:
      // if a previous run was interrupted after tearing down the schema/namespace
      // but before committing this transaction, re-running deprovisionTenant drives
      // it to completion instead of throwing P2025 ("record not found") and leaving
      // the tenant stuck in 'deleting'. Every earlier step is already NotFound-safe.
      this.logger.log(`[${tenant.subdomain}] Deleting tenant record`);
      await this.prisma.$transaction([
        this.prisma.user.deleteMany({ where: { tenantId } }),
        this.prisma.invitation.deleteMany({ where: { tenantId } }),
        this.prisma.valkeyInstance.deleteMany({ where: { tenantId } }),
        this.prisma.tenant.deleteMany({ where: { id: tenantId } }),
      ]);

      this.logger.log(`[${tenant.subdomain}] Deprovisioning complete`);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`[${tenant.subdomain}] Deprovisioning failed: ${errorMessage}`);
      await this.updateTenantStatus(tenantId, 'error', `Deprovision failed: ${errorMessage}`);
      throw error;
    }
  }

  // ============================================
  // Valkey Instance Provisioning
  // ============================================
  //
  // Renders charts/valkey-search with `helm template` (a stateless local
  // render — no cluster state, no Helm release Secrets) and applies the result
  // with the generic KubernetesObjectApi. This reuses the chart as the single
  // source of truth while keeping a clean, SDK-based apply/failure path.
  //
  // The Secret (password + users.acl) is created here in TS and the chart is
  // rendered with auth.existingSecret so its own secret.yaml (which relies on
  // Helm `lookup`/`randAlphaNum`, unavailable under `helm template`) is skipped.
  // Each instance reuses its tenant namespace; public DNS is the shared
  // *.valkey.betterdb.com wildcard, so no per-instance Route53 record is made.

  async provisionValkeyInstance(instanceId: string): Promise<void> {
    const instance = await this.prisma.valkeyInstance.findUnique({ where: { id: instanceId } });
    if (!instance) {
      throw new NotFoundException(`Valkey instance ${instanceId} not found`);
    }
    if (instance.status !== 'pending' && instance.status !== 'error') {
      throw new BadRequestException(
        `Cannot provision instance with status '${instance.status}'. Must be 'pending' or 'error'.`,
      );
    }
    if (!VALKEY_NAME_PATTERN.test(instance.name)) {
      throw new BadRequestException(`Invalid valkey instance name: ${instance.name}`);
    }

    const tenant = await this.prisma.tenant.findUnique({ where: { id: instance.tenantId } });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${instance.tenantId} not found`);
    }

    const namespace = `tenant-${tenant.subdomain}`;
    const release = `valkey-${instance.name}`;
    const host = `${valkeyHostLabel(instance.id)}.${this.valkeyDomain}`;

    this.logger.log(`Provisioning valkey instance ${instance.name} (${instanceId}) in ${namespace}`);

    try {
      // Claim the row for provisioning only if it's still pending/error. A
      // concurrent delete may have moved it to 'deleting' between the read above
      // and here; an unconditional update would clobber that back to
      // 'provisioning' and we'd end up flipping a deleted instance to 'ready'.
      const { count: claimed } = await this.prisma.valkeyInstance.updateMany({
        where: { id: instanceId, status: { in: ['pending', 'error'] } },
        data: { status: 'provisioning', statusMessage: null },
      });
      if (claimed === 0) {
        this.logger.warn(
          `[${instance.name}] status changed before provisioning could start; skipping`,
        );
        return;
      }

      // The tenant namespace already exists for cloud tenants, but a user may
      // create an instance before the Monitor app is provisioned — ensure it.
      await this.createNamespace(namespace, tenant.subdomain);

      // Existing tenants were provisioned before Valkey support: widen the
      // quota to fit the Valkey pod and open the isolation policy so the
      // shared Traefik proxy can route to it. Both are idempotent.
      await this.createResourceQuota(namespace, { maxmemory: instance.maxmemory }, tenant.isDemo);
      await this.ensureTenantNetworkPolicy(namespace, tenant.isDemo);

      // Generate the credential and create the Secret the chart will reference.
      const password = crypto.randomBytes(24).toString('base64url');
      await this.createValkeySecret(namespace, instance.secretName, instance.username, password);

      // Render + apply the chart.
      const manifests = await this.renderValkeyChart({
        release,
        namespace,
        username: instance.username,
        secretName: instance.secretName,
        host,
        maxmemory: instance.maxmemory,
      });
      await this.applyManifests(manifests, namespace);

      // Before the wait, so the app is back from its restart about when the
      // instance is ready and gets linked. Not for an instance deleted since: the
      // app can have the env of the one created after it.
      if (await this.prisma.valkeyInstance.count({ where: { id: instanceId, status: 'provisioning' } })) {
        await this.setAppValkeyEnv(namespace, cloudValkeyEnv(host, instance.maxmemory));
      }

      // Wait for the StatefulSet to become ready.
      await this.waitForStatefulSetReady(namespace, release, 6 * 60 * 1000);

      // Only flip to ready if the row is still provisioning — a concurrent
      // delete may have moved it to 'deleting' while we were waiting.
      const { count } = await this.prisma.valkeyInstance.updateMany({
        where: { id: instanceId, status: 'provisioning' },
        data: { status: 'ready', statusMessage: null, host, port: 6379 },
      });
      if (count === 0) {
        // A concurrent delete moved the row out of 'provisioning' (or removed
        // it) while we were applying manifests / waiting on the StatefulSet.
        // The deprovision path may have already torn down (or never saw) the
        // objects we just created, so clean them up here to avoid orphans.
        this.logger.warn(
          `[${instance.name}] status changed during provisioning; tearing down freshly created resources`,
        );
        try {
          await this.teardownValkeyResources({
            release,
            namespace,
            username: instance.username,
            secretName: instance.secretName,
            host,
            maxmemory: instance.maxmemory,
          });
        } catch (cleanupError) {
          const msg =
            cleanupError instanceof Error ? cleanupError.message : 'Unknown error';
          this.logger.warn(`[${instance.name}] Orphan cleanup failed: ${msg}`);
        }
        return;
      }
      this.logger.log(`[${instance.name}] Valkey instance ready at ${host}:6379`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`[${instance.name}] Valkey provisioning failed: ${errorMessage}`);
      // Same guard: don't clobber a concurrent 'deleting'.
      const { count } = await this.prisma.valkeyInstance.updateMany({
        where: { id: instanceId, status: 'provisioning' },
        data: { status: 'error', statusMessage: errorMessage },
      });
      if (count === 0) {
        // A concurrent delete already moved the row out of 'provisioning' (or
        // removed it). Its deprovision may have torn down before we applied the
        // objects we created, so clean them up here too. Mirrors the
        // success-path race handler.
        this.logger.warn(
          `[${instance.name}] status changed during failed provisioning; tearing down freshly created resources`,
        );
        try {
          await this.teardownValkeyResources({
            release,
            namespace,
            username: instance.username,
            secretName: instance.secretName,
            host,
            maxmemory: instance.maxmemory,
          });
        } catch (cleanupError) {
          const msg =
            cleanupError instanceof Error ? cleanupError.message : 'Unknown error';
          this.logger.warn(`[${instance.name}] Orphan cleanup failed: ${msg}`);
        }
      }
      throw error;
    }
  }

  async deprovisionValkeyInstance(instanceId: string): Promise<void> {
    const instance = await this.prisma.valkeyInstance.findUnique({ where: { id: instanceId } });
    if (!instance) {
      throw new NotFoundException(`Valkey instance ${instanceId} not found`);
    }

    const tenant = await this.prisma.tenant.findUnique({ where: { id: instance.tenantId } });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${instance.tenantId} not found`);
    }

    const namespace = `tenant-${tenant.subdomain}`;
    const release = `valkey-${instance.name}`;
    const host = `${valkeyHostLabel(instance.id)}.${this.valkeyDomain}`;

    this.logger.log(`Deprovisioning valkey instance ${instance.name} (${instanceId})`);

    try {
      await this.updateValkeyInstanceStatus(instanceId, 'deleting');

      await this.teardownValkeyResources({
        release,
        namespace,
        username: instance.username,
        secretName: instance.secretName,
        host,
        maxmemory: instance.maxmemory,
      });

      await this.prisma.valkeyInstance.delete({ where: { id: instanceId } });
      this.logger.log(`[${instance.name}] Valkey instance deprovisioned`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`[${instance.name}] Valkey deprovisioning failed: ${errorMessage}`);
      await this.updateValkeyInstanceStatus(instanceId, 'error', `Deprovision failed: ${errorMessage}`);
      throw error;
    }
  }

  // Removes the k8s objects for a Valkey instance without touching the DB row.
  // Shared by deprovision and by the provision lost-race cleanup. Re-renders
  // the chart so deletion targets exactly what an apply would have created;
  // deleteManifests tolerates not-found, so calling this twice is idempotent.
  private async teardownValkeyResources(params: {
    release: string;
    namespace: string;
    username: string;
    secretName: string;
    host: string;
    maxmemory: string | null;
  }): Promise<void> {
    const manifests = await this.renderValkeyChart({
      release: params.release,
      namespace: params.namespace,
      username: params.username,
      secretName: params.secretName,
      host: params.host,
      maxmemory: params.maxmemory,
    });
    await this.deleteManifests(manifests, params.namespace);

    // volumeClaimTemplates leave PVCs behind after the StatefulSet is gone.
    await this.deleteValkeyPvcs(params.namespace, params.release);

    // Delete the credential Secret.
    try {
      await this.coreApi.deleteNamespacedSecret({
        name: params.secretName,
        namespace: params.namespace,
      });
    } catch (error: any) {
      if (error.response?.statusCode !== 404 && !this.isNotFoundError(error)) {
        this.logger.warn(`Error deleting secret ${params.secretName}: ${error.message}`);
      }
    }
  }

  // Returns the connection details for a ready instance, reading the password
  // from the k8s Secret (it is never stored in Postgres).
  async getValkeyInstanceCredentials(instanceId: string): Promise<{
    host: string;
    port: number;
    username: string;
    password: string;
  }> {
    const instance = await this.prisma.valkeyInstance.findUnique({ where: { id: instanceId } });
    if (!instance) {
      throw new NotFoundException(`Valkey instance ${instanceId} not found`);
    }
    if (instance.status !== 'ready' || !instance.host) {
      throw new BadRequestException(`Valkey instance ${instanceId} is not ready`);
    }

    const tenant = await this.prisma.tenant.findUnique({ where: { id: instance.tenantId } });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${instance.tenantId} not found`);
    }
    const namespace = `tenant-${tenant.subdomain}`;

    const secret = await this.coreApi.readNamespacedSecret({
      name: instance.secretName,
      namespace,
    });
    const encoded = secret.data?.password;
    if (!encoded) {
      throw new NotFoundException(`Credential secret for instance ${instanceId} not found`);
    }
    const password = Buffer.from(encoded, 'base64').toString('utf8');

    return {
      host: instance.host,
      port: instance.port,
      username: instance.username,
      password,
    };
  }

  private async updateValkeyInstanceStatus(
    id: string,
    status: ValkeyInstanceStatus,
    statusMessage?: string,
  ): Promise<void> {
    await this.prisma.valkeyInstance.update({
      where: { id },
      data: { status, statusMessage: statusMessage || null },
    });
  }

  private async createValkeySecret(
    namespace: string,
    secretName: string,
    username: string,
    password: string,
  ): Promise<void> {
    // default off — only the named user can connect. We grant +@all then deny
    // an explicit list of genuinely destructive commands. A blanket -@dangerous
    // is too broad: it also strips INFO/CLIENT/SLOWLOG/LATENCY/CONFIG GET/MONITOR,
    // which Monitor needs to observe the instance (capability detection runs INFO,
    // so the connection would be rejected outright). The deny-list blocks data
    // loss, server takeover, persistence DoS, exfiltration/code loading,
    // reconfiguration and privilege escalation while leaving observability and
    // FT.* (search) working.
    const acl = `user default off\nuser ${username} on >${password} ${VALKEY_USER_ACL_RULES}\n`;
    try {
      await this.coreApi.createNamespacedSecret({
        namespace,
        body: {
          metadata: {
            name: secretName,
            labels: { 'app.kubernetes.io/managed-by': 'betterdb-entitlement' },
          },
          type: 'Opaque',
          stringData: { password, 'users.acl': acl },
        },
      });
    } catch (error: any) {
      if (this.isAlreadyExistsError(error)) {
        this.logger.warn(`Secret ${secretName} already exists in ${namespace}, continuing...`);
      } else {
        throw error;
      }
    }
  }

  private async renderValkeyChart(opts: {
    release: string;
    namespace: string;
    username: string;
    secretName: string;
    host: string;
    maxmemory: string | null;
  }): Promise<k8s.KubernetesObject[]> {
    const args = [
      'template',
      opts.release,
      this.valkeyChartPath,
      '--namespace',
      opts.namespace,
      '--set',
      `image.tag=${this.valkeyImageTag}`,
      '--set',
      `auth.existingSecret=${opts.secretName}`,
      '--set',
      `auth.username=${opts.username}`,
      '--set',
      'persistence.enabled=true',
      '--set',
      `persistence.storageClass=${this.valkeyStorageClass}`,
      '--set',
      'exposure.public=true',
      '--set',
      `exposure.host=${opts.host}`,
      '--set',
      'exposure.sniRoute.enabled=true',
    ];
    if (opts.maxmemory) {
      args.push('--set', `valkey.maxmemory=${opts.maxmemory}`);
      const sizing = computeValkeySizing(opts.maxmemory);
      if (sizing) {
        args.push(
          '--set',
          `resources.limits.memory=${sizing.memoryLimit}`,
          '--set',
          `persistence.size=${sizing.persistenceSize}`,
        );
      }
    }

    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(this.helmBin, args, { maxBuffer: 16 * 1024 * 1024 }));
    } catch (error: any) {
      throw new Error(`helm template failed: ${error.stderr || error.message}`);
    }

    return k8s.loadAllYaml(stdout).filter((obj): obj is k8s.KubernetesObject => !!obj && !!obj.kind);
  }

  private async applyManifests(manifests: k8s.KubernetesObject[], namespace: string): Promise<void> {
    for (const manifest of manifests) {
      manifest.metadata = { ...manifest.metadata, namespace };
      try {
        await this.objectApi.create(manifest);
        this.logger.log(`[${namespace}] Created ${manifest.kind} ${manifest.metadata?.name}`);
      } catch (error: any) {
        if (this.isAlreadyExistsError(error)) {
          this.logger.warn(`[${namespace}] ${manifest.kind} ${manifest.metadata?.name} already exists, continuing...`);
        } else {
          throw error;
        }
      }
    }
  }

  private async deleteManifests(manifests: k8s.KubernetesObject[], namespace: string): Promise<void> {
    for (const manifest of manifests) {
      manifest.metadata = { ...manifest.metadata, namespace };
      try {
        await this.objectApi.delete(manifest);
        this.logger.log(`[${namespace}] Deleted ${manifest.kind} ${manifest.metadata?.name}`);
      } catch (error: any) {
        if (this.isNotFoundError(error)) {
          this.logger.warn(`[${namespace}] ${manifest.kind} ${manifest.metadata?.name} not found, skipping...`);
        } else {
          throw error;
        }
      }
    }
  }

  private async deleteValkeyPvcs(namespace: string, release: string): Promise<void> {
    try {
      const pvcs = await this.coreApi.listNamespacedPersistentVolumeClaim({
        namespace,
        labelSelector: `app.kubernetes.io/instance=${release}`,
      });
      for (const pvc of pvcs.items) {
        await this.coreApi.deleteNamespacedPersistentVolumeClaim({ name: pvc.metadata!.name!, namespace });
        this.logger.log(`[${namespace}] Deleted PVC ${pvc.metadata!.name}`);
      }
    } catch (error: any) {
      this.logger.warn(`[${namespace}] Error deleting PVCs: ${error.message}`);
    }
  }

  private async waitForStatefulSetReady(namespace: string, release: string, timeoutMs: number): Promise<void> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        const list = await this.appsApi.listNamespacedStatefulSet({
          namespace,
          labelSelector: `app.kubernetes.io/instance=${release}`,
        });
        const sts = list.items[0];
        if (sts?.status?.readyReplicas && sts.status.readyReplicas >= 1) {
          this.logger.log(`[${namespace}] StatefulSet ready`);
          return;
        }
        this.logger.debug(`[${namespace}] Waiting for StatefulSet... (ready: ${sts?.status?.readyReplicas || 0})`);
      } catch (error: any) {
        this.logger.warn(`[${namespace}] Error checking StatefulSet status: ${error.message}`);
      }
      await this.sleep(5000);
    }
    throw new Error(`StatefulSet readiness timeout after ${timeoutMs / 1000}s`);
  }

  private async scaleDownTenantApp(namespace: string): Promise<void> {
    try {
      await this.appsApi.patchNamespacedDeploymentScale(
        { name: 'betterdb', namespace, body: { spec: { replicas: 0 } } },
        k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
      );
    } catch (error: any) {
      if (this.isNotFoundError(error)) {
        this.logger.warn(`[${namespace}] betterdb deployment not found, skipping scale-down`);
        return;
      }
      throw error;
    }

    // Wait for the app pods to terminate so the namespace ResourceQuota frees
    // up before the schema-drop Job pod is created.
    const startTime = Date.now();
    while (Date.now() - startTime < 60000) {
      try {
        const pods = await this.coreApi.listNamespacedPod({
          namespace,
          labelSelector: 'app=betterdb',
        });
        if (!pods.items || pods.items.length === 0) {
          return;
        }
      } catch (error: any) {
        if (this.isNotFoundError(error)) {
          return;
        }
        throw error;
      }
      await this.sleep(2000);
    }
    this.logger.warn(`[${namespace}] betterdb pods still present after scale-down wait, continuing`);
  }

  private isNotFoundError(error: any): boolean {
    const code = error.statusCode ?? error.response?.statusCode ?? error.status ?? error.body?.code;
    if (code === 404) return true;
    if (error.body?.reason === 'NotFound') return true;
    if (typeof error.message === 'string' && error.message.startsWith('HTTP-Code: 404')) return true;
    return false;
  }

  private async updateTenantStatus(id: string, status: TenantStatus, statusMessage?: string): Promise<void> {
    // updateMany (not update) so a status write to an already-deleted tenant is a
    // no-op rather than throwing P2025. This keeps the deprovision error handler
    // safe when a concurrent/retried run has already removed the row, so it never
    // masks the original failure with a secondary "record not found".
    await this.prisma.tenant.updateMany({
      where: { id },
      data: {
        status,
        statusMessage: statusMessage || null,
      },
    });
  }

  private buildStorageUrl(): string {
    return `postgresql://${this.rdsUser}:${encodeURIComponent(this.rdsPassword)}@${this.rdsHost}:${this.rdsPort}/${this.rdsDatabase}?sslmode=require`;
  }

  // ============================================
  // PostgreSQL Schema Operations via K8s Jobs
  // ============================================

  private async createSchemaViaJob(namespace: string, schemaName: string): Promise<void> {
    // Validate schema name to prevent SQL injection
    if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
      throw new Error(`Invalid schema name: ${schemaName}`);
    }

    const jobName = 'schema-init';
    const connectionUrl = this.buildStorageUrl();
    const sqlCommand = `CREATE SCHEMA IF NOT EXISTS ${schemaName};`;

    this.logger.log(`[${namespace}] Creating schema via K8s Job`);

    await this.runPostgresJob(namespace, jobName, connectionUrl, sqlCommand, 300000);

    this.logger.log(`[${namespace}] Schema creation job completed successfully`);
  }

  private async dropSchemaViaJob(namespace: string, schemaName: string): Promise<void> {
    // Validate schema name to prevent SQL injection
    if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
      throw new Error(`Invalid schema name: ${schemaName}`);
    }

    const jobName = 'schema-drop';
    const connectionUrl = this.buildStorageUrl();
    const sqlCommand = `DROP SCHEMA IF EXISTS ${schemaName} CASCADE;`;

    this.logger.log(`[${namespace}] Dropping schema via K8s Job`);

    await this.runPostgresJob(namespace, jobName, connectionUrl, sqlCommand, 300000);

    this.logger.log(`[${namespace}] Schema drop job completed successfully`);
  }

  private async runPostgresJob(
    namespace: string,
    jobName: string,
    connectionUrl: string,
    sqlCommand: string,
    timeoutMs: number,
  ): Promise<void> {
    // Delete existing job if it exists (from a previous failed attempt)
    try {
      await this.batchApi.deleteNamespacedJob({
        name: jobName,
        namespace,
        body: { propagationPolicy: 'Background' },
      });
      await this.sleep(2000); // Wait for cleanup
    } catch (error: any) {
      if (!this.isNotFoundError(error)) {
        this.logger.warn(`Error cleaning up existing job: ${error.message}`);
      }
    }

    // Create the job
    try {
      await this.batchApi.createNamespacedJob({
        namespace,
        body: {
          metadata: {
            name: jobName,
          },
          spec: {
            backoffLimit: 3,
            ttlSecondsAfterFinished: 60,
            template: {
              spec: {
                restartPolicy: 'Never',
                containers: [
                  {
                    name: 'postgres',
                    image: 'postgres:16-alpine',
                    command: ['psql', connectionUrl, '-c', sqlCommand],
                    resources: {
                      requests: {
                        cpu: '50m',
                        memory: '64Mi',
                      },
                      limits: {
                        cpu: '100m',
                        memory: '128Mi',
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    } catch (error: any) {
      // Preserve the original error when the namespace is gone so callers can
      // detect it via isNotFoundError and skip (e.g. a deprovision retry after
      // the namespace was already deleted). Wrapping would mask the 404 shape.
      if (this.isNotFoundError(error)) {
        throw error;
      }
      throw new Error(`Failed to create ${jobName} job: ${error.message}`);
    }

    // Poll for job completion
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        const response = await this.batchApi.readNamespacedJob({
          name: jobName,
          namespace,
        });
        const status = response.status;

        if (status?.succeeded && status.succeeded >= 1) {
          return; // Job completed successfully
        }

        if (status?.failed && status.failed >= 3) {
          // Job failed - try to get logs
          const logs = await this.getJobPodLogs(namespace, jobName);
          throw new Error(`${jobName} job failed after ${status.failed} attempts. Logs: ${logs}`);
        }

        this.logger.debug(`[${namespace}] Waiting for ${jobName} job... (succeeded: ${status?.succeeded || 0}, failed: ${status?.failed || 0})`);
      } catch (error: any) {
        if (error.message?.includes('job failed')) {
          throw error; // Re-throw our own error
        }
        this.logger.warn(`[${namespace}] Error checking job status: ${error.message}`);
      }

      await this.sleep(5000);
    }

    // Timeout - try to get logs and throw
    const logs = await this.getJobPodLogs(namespace, jobName);
    throw new Error(`${jobName} job timed out after ${timeoutMs / 1000}s. Logs: ${logs}`);
  }

  private async getJobPodLogs(namespace: string, jobName: string): Promise<string> {
    try {
      const pods = await this.coreApi.listNamespacedPod({
        namespace,
        labelSelector: `job-name=${jobName}`,
      });

      if (pods.items && pods.items.length > 0) {
        const podName = pods.items[0].metadata!.name!;
        try {
          const logs = await this.coreApi.readNamespacedPodLog({
            name: podName,
            namespace,
          });
          return typeof logs === 'string' ? logs : JSON.stringify(logs);
        } catch (logError: any) {
          return `Could not read logs: ${logError.message}`;
        }
      }
    } catch (error: any) {
      this.logger.warn(`[${namespace}] Error fetching job pod logs: ${error.message}`);
    }
    return 'No logs available';
  }

  // ============================================
  // Kubernetes Operations
  // ============================================

  private async createNamespace(namespace: string, subdomain: string): Promise<void> {
    try {
      await this.coreApi.createNamespace({
        body: {
          metadata: {
            name: namespace,
            labels: {
              'app.kubernetes.io/managed-by': 'betterdb-entitlement',
              'betterdb.com/tenant': subdomain,
            },
          },
        },
      });
    } catch (error: any) {
      if (this.isAlreadyExistsError(error)) {
        this.logger.warn(`Namespace ${namespace} already exists, continuing...`);
      } else {
        throw error;
      }
    }
  }

  private async deleteNamespace(namespace: string): Promise<void> {
    try {
      await this.coreApi.deleteNamespace({ name: namespace });
      // Wait for namespace to be fully deleted
      await this.waitForNamespaceDeletion(namespace, 60000);
    } catch (error: any) {
      if (this.isNotFoundError(error)) {
        this.logger.warn(`Namespace ${namespace} not found, skipping deletion`);
      } else {
        throw error;
      }
    }
  }

  private async waitForNamespaceDeletion(namespace: string, timeoutMs: number): Promise<void> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        await this.coreApi.readNamespace({ name: namespace });
        await this.sleep(2000);
      } catch (error: any) {
        if (this.isNotFoundError(error)) {
          return; // Namespace deleted
        }
        throw error;
      }
    }
    this.logger.warn(`Namespace ${namespace} deletion timed out, continuing anyway`);
  }

  private async createDbSecret(namespace: string, storageUrl: string, isDemo: boolean): Promise<void> {
    // Generate a unique per-tenant session secret for cookie signing
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    // Per-tenant bearer token guarding OTLP trace ingestion (POST /v1/traces).
    // The monitor image fails closed on boot when CLOUD_MODE is set without it.
    const otelIngestToken = crypto.randomBytes(32).toString('hex');
    // Per-tenant bearer token guarding the Prometheus metrics endpoint
    // (GET /api/prometheus/metrics). The monitor image fails closed on boot when
    // CLOUD_MODE is set without it.
    const prometheusMetricsToken = crypto.randomBytes(32).toString('hex');
    // Demo tenant only: a second accepted metrics token meant for publication
    // in the live-demo docs. Kept separate from the primary so rotating the
    // published credential never breaks the demo-observability scrape config.
    const prometheusMetricsPublicToken = isDemo ? crypto.randomBytes(32).toString('hex') : undefined;

    // The full key set the Deployment references (all as non-optional
    // secretKeyRefs). Shared by the create and the re-provision backfill paths.
    const stringData: Record<string, string> = {
      STORAGE_URL: storageUrl,
      // Cloud auth secrets
      CLOUD_MODE: 'true',
      AUTH_PUBLIC_KEY: this.authPublicKey,
      SESSION_SECRET: sessionSecret,
      OTEL_INGEST_TOKEN: otelIngestToken,
      PROMETHEUS_METRICS_TOKEN: prometheusMetricsToken,
      ...(prometheusMetricsPublicToken
        ? { PROMETHEUS_METRICS_PUBLIC_TOKEN: prometheusMetricsPublicToken }
        : {}),
      // Entitlement API config (for workspace management)
      ENTITLEMENT_API_URL: this.entitlementApiUrl,
      ENTITLEMENT_API_KEY: this.entitlementApiKey,
    };

    try {
      await this.coreApi.createNamespacedSecret({
        namespace,
        body: { metadata: { name: 'db-credentials' }, type: 'Opaque', stringData },
      });
    } catch (error: any) {
      if (!this.isAlreadyExistsError(error)) {
        throw error;
      }
      // Re-provision: the Secret already exists. Backfill any key it is missing
      // or has blank. An older tenant's Secret can predate current keys (e.g.
      // lack CLOUD_MODE / AUTH_PUBLIC_KEY / ENTITLEMENT_API_*), and the
      // Deployment references every key as a non-optional secretKeyRef — a
      // missing one wedges the new pod in CreateContainerConfigError. Only ADD
      // absent/empty keys; never overwrite a populated value, so a running
      // tenant's secrets and tokens are not rotated out from under it (changing
      // a live value also needs a pod restart, which this path does not do). (A
      // non-demo tenant's stale PROMETHEUS_METRICS_PUBLIC_TOKEN is pruned later
      // in createDeployment, once the spec no longer references it.)
      this.logger.warn(`Secret db-credentials already exists in ${namespace}, backfilling missing keys...`);
      await this.backfillSecretKeys(namespace, stringData);
    }
  }

  // Writes any db-credentials key that is missing OR empty, and returns the
  // keys written. Existing non-empty values are left untouched: re-provision
  // brings an older tenant's key SET up to date (un-wedging a pod that lacks a
  // required secretKeyRef — the kubelet recovers from CreateContainerConfigError
  // on its own once the key exists) without rotating live secrets/tokens. It
  // deliberately does NOT update a populated value: K8s injects Secret env only
  // at container start, so changing one here wouldn't reach a running pod
  // without a coordinated restart — that is handled by the dedicated rotation
  // flow, not re-provision.
  private async backfillSecretKeys(
    namespace: string,
    desired: Record<string, string>,
  ): Promise<string[]> {
    const secret = await this.coreApi.readNamespacedSecret({ name: 'db-credentials', namespace });
    const data = secret.data ?? {};
    const hasValue = (key: string): boolean =>
      data[key] !== undefined && Buffer.from(data[key], 'base64').toString('utf8') !== '';
    const patch: Record<string, string> = {};
    for (const [key, value] of Object.entries(desired)) {
      if (!hasValue(key)) {
        patch[key] = value; // missing or empty -> write
      }
    }
    const written = Object.keys(patch);
    if (written.length === 0) {
      return [];
    }
    await this.coreApi.patchNamespacedSecret(
      { name: 'db-credentials', namespace, body: { stringData: patch } },
      k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
    );
    this.logger.log(`Backfilled missing db-credentials keys in ${namespace}: ${written.join(', ')}`);
    return written;
  }

  private async createResourceQuota(
    namespace: string,
    valkey: { maxmemory: string | null } | false = false,
    isDemo = false,
  ): Promise<void> {
    // Base budget covers the Monitor app pod (appPodBudget in sizing.ts, the
    // same source createDeployment renders into the pod spec) plus a
    // transient schema job (50m/64Mi req, 100m/128Mi lim).
    //
    // When a managed Valkey pod shares the namespace, add headroom for it. Its
    // memory *limit* is not fixed: the chart is rendered with
    // resources.limits.memory = 2x maxmemory (see sizing.ts), which for the
    // selectable 1gb/2gb tiers is 2Gi/4Gi — far above the old hardcoded 2Gi
    // total. Size the quota's limits.memory to the pod the chart will actually
    // request (app limit + schema-job 128Mi + valkey 2x-maxmemory) so the
    // StatefulSet isn't rejected with "exceeded quota". CPU and memory requests
    // don't scale with maxmemory (chart defaults 100m/256Mi), so those stay put.
    const app = appPodBudget(isDemo);
    const quotaSpec = {
      hard: valkey
        ? {
            'requests.cpu': `${app.requestCpuM + 200}m`,
            'requests.memory': formatMi(app.requestMemMi + 384),
            'limits.cpu': `${app.limitCpuM + 700}m`,
            // app limit + 128Mi (schema job) + valkey pod limit.
            'limits.memory': formatMi(app.limitMemMi + 128 + valkeyMemoryLimitMi(valkey.maxmemory)),
            'pods': '3', // app + schema job + valkey
          }
        : {
            'requests.cpu': `${app.requestCpuM + 50}m`,
            'requests.memory': formatMi(app.requestMemMi + 64),
            'limits.cpu': `${app.limitCpuM + 100}m`,
            'limits.memory': formatMi(app.limitMemMi + 128),
            'pods': '2', // Allow 2 pods: 1 for app + 1 for schema jobs
          },
    };
    try {
      await this.coreApi.createNamespacedResourceQuota({
        namespace,
        body: { metadata: { name: 'tenant-quota' }, spec: quotaSpec },
      });
    } catch (error: any) {
      if (this.isAlreadyExistsError(error)) {
        // Default patch content type is JSON Patch (an array of ops); send a
        // merge patch so the { spec } object is accepted.
        await this.coreApi.patchNamespacedResourceQuota(
          {
            name: 'tenant-quota',
            namespace,
            body: { spec: quotaSpec },
          },
          k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
        );
      } else {
        throw error;
      }
    }
  }

  private async createDeployment(
    namespace: string,
    subdomain: string,
    imageTag: string,
    dbSchema: string,
    isDemo: boolean,
    valkeyEnv: k8s.V1EnvVar[],
  ): Promise<void> {
    const image = `${this.ecrImage}:${imageTag}`;
    const budget = appPodBudget(isDemo);

    const body: k8s.V1Deployment = {
          metadata: {
            name: 'betterdb',
            labels: {
              app: 'betterdb',
              tenant: subdomain,
            },
          },
          spec: {
            replicas: 1,
            strategy: {
              type: 'Recreate',
            },
            selector: {
              matchLabels: {
                app: 'betterdb',
                tenant: subdomain,
              },
            },
            template: {
              metadata: {
                labels: {
                  app: 'betterdb',
                  tenant: subdomain,
                },
              },
              spec: {
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 1001,
                  runAsGroup: 1001,
                  fsGroup: 1001,
                },
                containers: [
                  {
                    name: 'betterdb',
                    image,
                    imagePullPolicy: 'Always',
                    ports: [{ containerPort: 3001 }],
                    securityContext: {
                      allowPrivilegeEscalation: false,
                      readOnlyRootFilesystem: false,
                      capabilities: {
                        drop: ['ALL'],
                      },
                    },
                    env: [
                      { name: 'STORAGE_TYPE', value: 'postgres' },
                      { name: 'DB_SCHEMA', value: dbSchema },
                      { name: 'NODE_TLS_REJECT_UNAUTHORIZED', value: '0' },
                      // The app may not read pods here: its limit comes from valkeyEnv.
                      { name: 'POD_MEMORY_LIMIT_LOOKUP', value: 'false' },
                      ...(isDemo
                        ? [
                            { name: 'DEMO_HOSTNAME', value: this.demoHostname() },
                            // Published scrape credential for the public live
                            // demo (second accepted metrics token).
                            {
                              name: 'PROMETHEUS_METRICS_PUBLIC_TOKEN',
                              valueFrom: {
                                secretKeyRef: {
                                  name: 'db-credentials',
                                  key: 'PROMETHEUS_METRICS_PUBLIC_TOKEN',
                                },
                              },
                            },
                            // Mirror metrics over OTLP into the demo
                            // observability stack's Prometheus (mirror is the
                            // app's default export mode). Its native OTLP
                            // receiver is metrics-only, so disable the
                            // event/log dispatcher that shares this endpoint
                            // (every /v1/logs POST would 404).
                            { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: this.demoOtlpEndpoint },
                            { name: 'OTEL_EVENTS_ENABLED', value: 'false' },
                          ]
                        : []),
                      ...(!isDemo && process.env.COOKIE_DOMAIN ? [{ name: 'COOKIE_DOMAIN', value: process.env.COOKIE_DOMAIN }] : []),
                      ...valkeyEnv,
                      // STORAGE_URL, cloud-auth secrets and Entitlement API
                      // config, all as non-optional secretKeyRefs generated from
                      // CORE_SECRET_ENV_KEYS so this list and the db-credentials
                      // key set cannot drift.
                      ...CORE_SECRET_ENV_KEYS.map((key) => ({
                        name: key,
                        valueFrom: { secretKeyRef: { name: 'db-credentials', key } },
                      })),
                    ],
                    // Rendered from the same appPodBudget the ResourceQuota
                    // is sized from, so pod spec and quota cannot drift.
                    resources: {
                      requests: {
                        cpu: `${budget.requestCpuM}m`,
                        memory: formatMi(budget.requestMemMi),
                      },
                      limits: {
                        cpu: `${budget.limitCpuM}m`,
                        memory: formatMi(budget.limitMemMi),
                      },
                    },
                    readinessProbe: {
                      httpGet: {
                        path: '/health',
                        port: 3001 as any,
                      },
                      initialDelaySeconds: 10,
                      periodSeconds: 10,
                      timeoutSeconds: 5,
                      failureThreshold: 3,
                    },
                    livenessProbe: {
                      httpGet: {
                        path: '/health',
                        port: 3001 as any,
                      },
                      initialDelaySeconds: 30,
                      periodSeconds: 30,
                      timeoutSeconds: 5,
                      failureThreshold: 3,
                    },
                  },
                ],
              },
            },
          },
        };

    try {
      await this.appsApi.createNamespacedDeployment({ namespace, body });
    } catch (error: any) {
      if (!this.isAlreadyExistsError(error)) {
        throw error;
      }
      // Converge an existing Deployment to the current spec instead of
      // skipping: a warn-and-continue here left pre-existing tenants without
      // later-introduced env/resources (e.g. the demo tenant's published
      // metrics token and OTLP mirror), silently diverging from what
      // provisioning reported.
      //
      // Read-modify-replace, NOT a strategic-merge patch: a merge patch of the
      // env list merges entries by name, so any env var whose source flips
      // between `value` and `valueFrom` ends up carrying both, which the API
      // rejects with a 422. Replacing the container's env wholesale on the live
      // object avoids that, and naturally drops demo-only vars a now-non-demo
      // tenant shouldn't keep (the desired env simply omits them) — except a
      // small allowlist of control-plane-derived vars (COOKIE_DOMAIN) carried
      // forward from the live pod when the desired env omits them, so env drift
      // in this replica can't strip them. We converge only env, resources and
      // replicas; the live image is intentionally preserved — fleet image
      // rollouts go through the version/rollout path, not re-provision, and
      // flipping it here would race waitForDeploymentReady (an old-image pod can
      // report ready before the new template rolls). Pod-template annotations
      // (e.g. the metrics-token restart marker) and probes are preserved too.
      // Retry only a 409 Conflict (stale resourceVersion from a concurrent
      // status write), re-reading each attempt with a short backoff.
      this.logger.log(`Deployment already exists in ${namespace}, converging app container`);
      const desired = body.spec!.template!.spec!.containers![0];
      const PRESERVE_ENV = new Set(['COOKIE_DOMAIN']);
      const MAX_ATTEMPTS = 3;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const existing = await this.appsApi.readNamespacedDeployment({ name: 'betterdb', namespace });
          const c = existing.spec?.template?.spec?.containers?.find((x) => x.name === 'betterdb');
          if (!c) {
            throw new Error(`betterdb container not found in ${namespace}`);
          }
          const desiredEnv = desired.env ?? [];
          const desiredNames = new Set(desiredEnv.map((e) => e.name));
          const carried = (c.env ?? []).filter(
            (e) => PRESERVE_ENV.has(e.name) && !desiredNames.has(e.name),
          );
          c.env = [...desiredEnv, ...carried];
          c.resources = desired.resources;
          existing.spec!.replicas = body.spec!.replicas;
          await this.appsApi.replaceNamespacedDeployment({ name: 'betterdb', namespace, body: existing });
          break;
        } catch (e: any) {
          if (this.isConflictError(e) && attempt < MAX_ATTEMPTS) {
            await this.sleep(100 * attempt);
            continue;
          }
          throw e;
        }
      }
    }

    // Prune the published token from the Secret for a non-demo tenant — only
    // now, once the Deployment spec (created fresh or converged above) no
    // longer references the key, so we never leave a non-optional secretKeyRef
    // pointing at a deleted key. Security is already enforced by the guard
    // (public token honored only when DEMO_HOSTNAME is set) and the env delete;
    // this just keeps the Secret clean.
    if (!isDemo) {
      await this.pruneSecretKey(namespace, 'PROMETHEUS_METRICS_PUBLIC_TOKEN');
    }
  }

  // Sets the env of a tenant's running app for its new Valkey instance, which
  // restarts the app. Nothing depends on it but the memory limit the app judges
  // the instance by, so a failure does not fail the instance. An app that is not
  // deployed yet gets the env from createDeployment.
  private async setAppValkeyEnv(namespace: string, valkeyEnv: k8s.V1EnvVar[]): Promise<void> {
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const deployment = await this.appsApi.readNamespacedDeployment({ name: 'betterdb', namespace });
        const container = deployment.spec?.template?.spec?.containers?.find(
          (c) => c.name === 'betterdb',
        );
        if (!container) {
          throw new Error('betterdb container not found');
        }
        const env = container.env ?? [];
        if (valkeyEnv.every((v) => env.some((e) => e.name === v.name && e.value === v.value))) {
          return;
        }
        const names = new Set(valkeyEnv.map((v) => v.name));
        container.env = [...env.filter((e) => !names.has(e.name)), ...valkeyEnv];
        await this.appsApi.replaceNamespacedDeployment({ name: 'betterdb', namespace, body: deployment });
        return;
      } catch (error: any) {
        if (this.isNotFoundError(error)) return;
        if (this.isConflictError(error) && attempt < MAX_ATTEMPTS) {
          await this.sleep(100 * attempt);
          continue;
        }
        this.logger.warn(
          `[${namespace}] Could not set the Valkey memory limit on the app: ${error.message}`,
        );
        return;
      }
    }
  }

  private async createService(namespace: string, subdomain: string): Promise<void> {
    try {
      await this.coreApi.createNamespacedService({
        namespace,
        body: {
          metadata: {
            name: 'betterdb',
          },
          spec: {
            selector: {
              app: 'betterdb',
              tenant: subdomain,
            },
            ports: [
              {
                port: 80,
                targetPort: 3001 as any,
              },
            ],
          },
        },
      });
    } catch (error: any) {
      if (this.isAlreadyExistsError(error)) {
        this.logger.warn(`Service already exists in ${namespace}, continuing...`);
      } else {
        throw error;
      }
    }
  }

  private async createIngress(namespace: string, _subdomain: string, hostname: string, extraHosts: string[] = []): Promise<void> {
    const allHosts = [hostname, ...extraHosts];
    try {
      await this.networkingApi.createNamespacedIngress({
        namespace,
        body: {
          metadata: {
            name: 'betterdb',
            annotations: {
              'alb.ingress.kubernetes.io/scheme': 'internet-facing',
              'alb.ingress.kubernetes.io/target-type': 'ip',
              'alb.ingress.kubernetes.io/certificate-arn': this.acmCertArn,
              'alb.ingress.kubernetes.io/listen-ports': '[{"HTTPS":443}]',
              'alb.ingress.kubernetes.io/ssl-redirect': '443',
              'alb.ingress.kubernetes.io/group.name': this.albGroupName,
            },
          },
          spec: {
            ingressClassName: 'alb',
            rules: allHosts.map(host => ({
              host,
              http: {
                paths: [
                  {
                    path: '/',
                    pathType: 'Prefix',
                    backend: {
                      service: {
                        name: 'betterdb',
                        port: { number: 80 },
                      },
                    },
                  },
                ],
              },
            })),
          },
        },
      });
    } catch (error: any) {
      if (this.isAlreadyExistsError(error)) {
        // Patch the group.name annotation so retries move the ingress to the current ALB group
        await this.networkingApi.patchNamespacedIngress(
          {
            name: 'betterdb',
            namespace,
            body: {
              metadata: {
                annotations: {
                  'alb.ingress.kubernetes.io/group.name': this.albGroupName,
                },
              },
            },
          },
          k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
        );
      } else {
        throw error;
      }
    }
  }

  private async waitForDeploymentReady(namespace: string, timeoutMs: number): Promise<void> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        const response = await this.appsApi.readNamespacedDeployment({
          name: 'betterdb',
          namespace,
        });
        const status = response.status;
        if (status?.readyReplicas && status.readyReplicas >= 1) {
          this.logger.log(`Deployment ready with ${status.readyReplicas} replica(s)`);
          return;
        }
        this.logger.debug(`Waiting for deployment... (ready: ${status?.readyReplicas || 0}/${status?.replicas || 1})`);
      } catch (error: any) {
        this.logger.warn(`Error checking deployment status: ${error.message}`);
      }
      await this.sleep(5000);
    }
    throw new Error(`Deployment readiness timeout after ${timeoutMs / 1000}s`);
  }

  // ============================================
  // Network Policy (Tenant Isolation)
  // ============================================

  private tenantIsolationSpec(isDemo = false): Record<string, any> {
    return {
      podSelector: {}, // Applies to ALL pods in the namespace
      policyTypes: ['Ingress', 'Egress'],
      ingress: [
        {
          _from: [
            {
              // Allow traffic from ALB ingress controller in kube-system
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': 'kube-system',
                },
              },
            },
          ],
        },
        {
          // Allow the shared Traefik proxy (traefik namespace) to reach the
          // managed Valkey pod for public SNI/TLS routing on 6379.
          _from: [
            {
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': 'traefik',
                },
              },
            },
          ],
          ports: [{ protocol: 'TCP', port: 6379 }],
        },
        ...(isDemo
          ? [
              {
                // Demo tenant only: the demo-observability Prometheus scrapes
                // /api/prometheus/metrics on the app port.
                _from: [
                  {
                    namespaceSelector: {
                      matchLabels: {
                        'kubernetes.io/metadata.name': DEMO_OBSERVABILITY_NAMESPACE,
                      },
                    },
                  },
                ],
                ports: [{ protocol: 'TCP', port: 3001 }],
              },
            ]
          : []),
      ],
      egress: [
        ...(isDemo
          ? [
              {
                // Demo tenant only: OTLP metrics mirror pushed to the
                // demo-observability Prometheus native OTLP receiver.
                to: [
                  {
                    namespaceSelector: {
                      matchLabels: {
                        'kubernetes.io/metadata.name': DEMO_OBSERVABILITY_NAMESPACE,
                      },
                    },
                  },
                ],
                ports: [{ protocol: 'TCP', port: DEMO_OBSERVABILITY_PROMETHEUS_PORT }],
              },
            ]
          : []),
        {
          // DNS resolution
          to: [
            {
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': 'kube-system',
                },
              },
            },
          ],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
        {
          // RDS access within VPC (10.0.0.0/16)
          to: [
            {
              ipBlock: {
                cidr: '10.0.0.0/16',
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 5432 },
          ],
        },
        {
          // HTTPS outbound (agent WSS connections, ECR image pulls)
          to: [
            {
              ipBlock: {
                cidr: '0.0.0.0/0',
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 443 },
          ],
        },
        {
          // External Redis/Valkey connections (managed providers use
          // various ports in the 2xxx and 6xxx ranges).
          // Sensitive infrastructure ports are excluded:
          //   2049 (NFS), 2181 (ZooKeeper), 2375-2376 (Docker),
          //   2379-2380 (etcd), 6443 (K8s API)
          to: [
            {
              ipBlock: {
                cidr: '0.0.0.0/0',
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 2000, endPort: 2048 },
            { protocol: 'TCP', port: 2050, endPort: 2180 },
            { protocol: 'TCP', port: 2182, endPort: 2374 },
            { protocol: 'TCP', port: 2381, endPort: 2999 },
            { protocol: 'TCP', port: 6000, endPort: 6442 },
            { protocol: 'TCP', port: 6444, endPort: 6999 },
          ],
        },
        {
          // Entitlement service in system namespace
          to: [
            {
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': 'system',
                },
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 3002 },
          ],
        },
      ],
    };
  }

  // Idempotently brings a namespace's isolation policy up to the current spec
  // (creating it if absent). Used by the provision path and the Valkey path so
  // tenants that predate a rule get it without a full reconcile run.
  private async ensureTenantNetworkPolicy(namespace: string, isDemo = false): Promise<void> {
    const spec = this.tenantIsolationSpec(isDemo);
    try {
      // Read first so the PUT carries the current resourceVersion (a replace
      // with a missing/stale resourceVersion is rejected with 409).
      const existing = await this.networkingApi.readNamespacedNetworkPolicy({
        name: 'tenant-isolation',
        namespace,
      });
      await this.networkingApi.replaceNamespacedNetworkPolicy({
        name: 'tenant-isolation',
        namespace,
        body: {
          metadata: {
            name: 'tenant-isolation',
            resourceVersion: existing.metadata?.resourceVersion,
          },
          spec,
        },
      });
    } catch (error: any) {
      if (this.isNotFoundError(error)) {
        await this.networkingApi.createNamespacedNetworkPolicy({
          namespace,
          body: { metadata: { name: 'tenant-isolation' }, spec },
        });
      } else {
        throw error;
      }
    }
  }

  async reconcileNetworkPolicies(): Promise<{ updated: string[]; failed: string[] }> {
    const updated: string[] = [];
    const failed: string[] = [];

    const namespaces = await this.coreApi.listNamespace({
      labelSelector: 'app.kubernetes.io/managed-by=betterdb-entitlement',
    });

    // The demo tenant's policy carries extra demo-observability rules; resolve
    // its namespace once so the reconcile preserves them.
    const demoTenant = await this.prisma.tenant.findFirst({ where: { isDemo: true } });
    const demoNamespace = demoTenant ? `tenant-${demoTenant.subdomain}` : undefined;

    for (const ns of namespaces.items) {
      const name = ns.metadata!.name!;
      try {
        // Reuse the create-if-absent + read-then-replace converge path so a
        // namespace missing the policy is repaired (not failed), and the PUT
        // carries a current resourceVersion.
        await this.ensureTenantNetworkPolicy(name, name === demoNamespace);
        this.logger.log(`[${name}] NetworkPolicy updated`);
        updated.push(name);
      } catch (error: any) {
        this.logger.error(`[${name}] Failed to update NetworkPolicy: ${error.message}`);
        failed.push(name);
      }
    }

    this.logger.log(`NetworkPolicy reconciliation complete: ${updated.length} updated, ${failed.length} failed`);
    return { updated, failed };
  }

  // Idempotently ensures a tenant's db-credentials secret carries a
  // PROMETHEUS_METRICS_TOKEN and that the betterdb Deployment reads it. Tenants
  // provisioned before the metrics endpoint was gated lack both, and the monitor
  // image fails closed on boot in CLOUD_MODE without the token. Returns true when
  // the Deployment env changed (which triggers a rollout that also picks up the
  // secret value).
  // Adds a generated PROMETHEUS_METRICS_TOKEN to the tenant's db-credentials
  // Secret only if absent (so we never rotate a token a running pod is using).
  // Returns true when it wrote a new token. Not concurrency-safe: the reconcile
  // endpoint is a one-shot admin migration meant to be run serially.
  private async ensureMetricsTokenInSecret(
    namespace: string,
    key: 'PROMETHEUS_METRICS_TOKEN' | 'PROMETHEUS_METRICS_PUBLIC_TOKEN' = 'PROMETHEUS_METRICS_TOKEN',
  ): Promise<boolean> {
    // backfillSecretKeys is add-only: a missing or empty token is generated, an
    // existing one is left in place so it is never rotated. Returns whether a
    // fresh token was written.
    const token = crypto.randomBytes(32).toString('hex');
    const written = await this.backfillSecretKeys(namespace, { [key]: token });
    return written.includes(key);
  }

  // Removes a key from the db-credentials Secret if present (JSON merge patch:
  // a null value deletes the entry). Used to drop the published metrics token
  // from a tenant that is no longer a demo.
  private async pruneSecretKey(namespace: string, key: string): Promise<void> {
    try {
      await this.coreApi.patchNamespacedSecret(
        {
          name: 'db-credentials',
          namespace,
          body: { data: { [key]: null } } as unknown as k8s.V1Secret,
        },
        k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
      );
    } catch (error: any) {
      if (!this.isNotFoundError(error)) {
        throw error;
      }
    }
  }

  private async ensurePrometheusMetricsToken(namespace: string): Promise<boolean> {
    // 1. Make sure the secret holds a token.
    const wroteSecret = await this.ensureMetricsTokenInSecret(namespace);

    // 2. Make sure the Deployment injects it. Read first so the replace carries
    // the current resourceVersion (a stale replace is rejected with 409).
    const deployment = await this.appsApi.readNamespacedDeployment({
      name: 'betterdb',
      namespace,
    });
    const container = deployment.spec?.template?.spec?.containers?.find(
      (c) => c.name === 'betterdb',
    );
    if (!container) {
      throw new Error(`betterdb container not found in ${namespace}`);
    }
    const env = container.env ?? [];
    if (!env.some((e) => e.name === 'PROMETHEUS_METRICS_TOKEN')) {
      env.push({
        name: 'PROMETHEUS_METRICS_TOKEN',
        valueFrom: {
          secretKeyRef: { name: 'db-credentials', key: 'PROMETHEUS_METRICS_TOKEN' },
        },
      });
      container.env = env;
      await this.appsApi.replaceNamespacedDeployment({
        name: 'betterdb',
        namespace,
        body: deployment,
      });
      return true;
    }

    // The Deployment already references the token but we just wrote a fresh one
    // to the Secret. Running pods captured the old value at start, so restart the
    // Deployment to pick up the new token.
    if (wroteSecret) {
      await this.appsApi.patchNamespacedDeployment(
        {
          name: 'betterdb',
          namespace,
          body: {
            spec: {
              template: {
                metadata: {
                  annotations: {
                    'betterdb.io/metrics-token-restarted-at': new Date().toISOString(),
                  },
                },
              },
            },
          },
        },
        k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
      );
      return true;
    }

    return false;
  }

  async reconcilePrometheusMetricsToken(): Promise<{
    updated: string[];
    skipped: string[];
    failed: string[];
  }> {
    const updated: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];

    const namespaces = await this.coreApi.listNamespace({
      labelSelector: 'app.kubernetes.io/managed-by=betterdb-entitlement',
    });

    for (const ns of namespaces.items) {
      const name = ns.metadata!.name!;
      try {
        const changed = await this.ensurePrometheusMetricsToken(name);
        if (changed) {
          this.logger.log(`[${name}] PROMETHEUS_METRICS_TOKEN provisioned`);
          updated.push(name);
        } else {
          skipped.push(name);
        }
      } catch (error: any) {
        if (this.isNotFoundError(error)) {
          // No db-credentials secret or betterdb deployment yet (mid-provision or
          // torn down); nothing to backfill.
          this.logger.warn(`[${name}] Skipping metrics-token backfill: ${error.message}`);
          skipped.push(name);
          continue;
        }
        this.logger.error(
          `[${name}] Failed to provision PROMETHEUS_METRICS_TOKEN: ${error.message}`,
        );
        failed.push(name);
      }
    }

    this.logger.log(
      `Prometheus metrics token reconciliation complete: ${updated.length} updated, ${skipped.length} skipped, ${failed.length} failed`,
    );
    return { updated, skipped, failed };
  }

  private async waitForIngressHostname(namespace: string, timeoutMs: number): Promise<string> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      const ingress = await this.networkingApi.readNamespacedIngress({ name: 'betterdb', namespace });
      const hostname = ingress.status?.loadBalancer?.ingress?.[0]?.hostname;
      if (hostname) return hostname;
      await this.sleep(5000);
    }
    throw new Error(`ALB hostname not assigned after ${timeoutMs / 1000}s`);
  }

  private async createRoute53Record(subdomain: string, albHostname: string): Promise<void> {
    if (!this.route53ZoneId) return;

    await this.route53Client.send(new ChangeResourceRecordSetsCommand({
      HostedZoneId: this.route53ZoneId,
      ChangeBatch: {
        Changes: [{
          Action: 'UPSERT',
          ResourceRecordSet: {
            Name: `${subdomain}.${this.appDomain}`,
            Type: 'CNAME',
            TTL: 300,
            ResourceRecords: [{ Value: albHostname }],
          },
        }],
      },
    }));
    this.logger.log(`[${subdomain}] Route53 CNAME created: ${subdomain}.${this.appDomain} → ${albHostname}`);
  }

  private async deleteRoute53Record(subdomain: string): Promise<void> {
    if (!this.route53ZoneId) return;

    // Look up the current record value before deleting (required by Route53 API)
    const listResp = await this.route53Client.send(new ListResourceRecordSetsCommand({
      HostedZoneId: this.route53ZoneId,
      StartRecordName: `${subdomain}.${this.appDomain}`,
      StartRecordType: 'CNAME',
      MaxItems: 1,
    }));

    const record = listResp.ResourceRecordSets?.[0];
    if (!record || record.Name !== `${subdomain}.${this.appDomain}.`) {
      this.logger.warn(`[${subdomain}] No Route53 CNAME found to delete`);
      return;
    }

    await this.route53Client.send(new ChangeResourceRecordSetsCommand({
      HostedZoneId: this.route53ZoneId,
      ChangeBatch: {
        Changes: [{
          Action: 'DELETE',
          ResourceRecordSet: record,
        }],
      },
    }));
    this.logger.log(`[${subdomain}] Route53 CNAME deleted`);
  }

  private demoHostname(): string {
    return `demo.${this.appDomain}`;
  }

  // A 409 is either AlreadyExists (expected when a create races a prior one) or
  // Conflict (a stale-resourceVersion write, or a genuine fault). When the API
  // server gives us the reason, trust it so a Conflict on a create path is NOT
  // swallowed as a benign AlreadyExists; only fall back to a bare 409 match when
  // no reason is available (older client-node embeds the code only in .message).
  private isAlreadyExistsError(error: any): boolean {
    const reason = error.body?.reason;
    if (reason) return reason === 'AlreadyExists';
    return this.is409(error);
  }

  private isConflictError(error: any): boolean {
    const reason = error.body?.reason;
    if (reason) return reason === 'Conflict';
    return this.is409(error);
  }

  private is409(error: any): boolean {
    const code = error.statusCode ?? error.response?.statusCode ?? error.status ?? error.body?.code;
    if (code === 409) return true;
    return typeof error.message === 'string' && error.message.startsWith('HTTP-Code: 409');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
