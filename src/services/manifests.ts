import { randomBytes } from 'node:crypto';
import type { GarageExposureType } from '../types/k8s.js';
import {
  AGENTS_ANNOTATION,
  buildConfigMapName,
  buildHeadlessServiceName,
  buildMemberStsName,
  buildMemberZoneName,
  buildNodeLabelKey,
  buildS3ServiceName,
  buildSecretName,
  DEFAULT_ADMIN_PORT,
  DEFAULT_DATA_SIZE,
  DEFAULT_GARAGE_IMAGE,
  DEFAULT_META_SIZE,
  DEFAULT_RPC_PORT,
  DEFAULT_S3_PORT,
  DEFAULT_S3_REGION,
  DEFAULT_STORAGE_CLASS,
  K3G_CLUSTER_ID_LABEL_KEY,
  K3G_CLUSTER_LABEL_KEY,
  K3G_DATA_SIZE_ANNOTATION,
  K3G_ID_ANNOTATION,
  K3G_MANAGED_LABEL_KEY,
  K3G_MEMBER_INDEX_ANNOTATION,
  K3G_MEMBER_LABEL_KEY,
  K3G_META_SIZE_ANNOTATION,
  K3G_PAUSED_ANNOTATION,
  K3G_REGION_ANNOTATION,
  K3G_RF_ANNOTATION,
  K3G_STORAGE_CLASS_ANNOTATION,
  K3G_TARGET_AGENT_ANNOTATION,
  K3G_ZONE_ANNOTATION,
} from '../utils/validation.js';

export interface GarageClusterManifestConfig {
  clusterName: string;
  namespace: string;
  labelId: string;
  replicationFactor: number;
  agents: string[];
  dataSize?: string;
  metaSize?: string;
  storageClassName?: string;
  image?: string;
  s3Region?: string;
  exposureType?: GarageExposureType;
  rpcSecret?: string;
  adminToken?: string;
}

export interface GarageMemberManifestParams {
  clusterName: string;
  namespace: string;
  labelId: string;
  memberIndex: number;
  targetAgent: string;
  zone?: string;
  dataSize?: string;
  metaSize?: string;
  storageClassName?: string;
  image?: string;
  replicas?: number;
}

export function generateHexSecret(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

export function buildCommonClusterLabels(
  clusterName: string,
  labelId: string,
): Record<string, string> {
  return {
    [K3G_MANAGED_LABEL_KEY]: 'true',
    [K3G_CLUSTER_LABEL_KEY]: clusterName,
    [K3G_CLUSTER_ID_LABEL_KEY]: labelId,
  };
}

export function buildGarageToml(params: {
  replicationFactor: number;
  s3Region?: string;
}): string {
  const region = params.s3Region?.trim() || DEFAULT_S3_REGION;
  return [
    'metadata_dir = "/var/lib/garage/meta"',
    'data_dir = "/var/lib/garage/data"',
    'db_engine = "lmdb"',
    '',
    `replication_factor = ${params.replicationFactor}`,
    '',
    `rpc_bind_addr = "[::]:${DEFAULT_RPC_PORT}"`,
    'rpc_secret_file = "/etc/garage-secret/rpc_secret"',
    '',
    '[s3_api]',
    `s3_region = "${region}"`,
    `api_bind_addr = "[::]:${DEFAULT_S3_PORT}"`,
    'root_domain = ".s3.garage.localhost"',
    '',
    '[admin]',
    `api_bind_addr = "[::]:${DEFAULT_ADMIN_PORT}"`,
    'admin_token_file = "/etc/garage-secret/admin_token"',
    '',
  ].join('\n');
}

export function buildRpcSecretManifest(params: {
  clusterName: string;
  namespace: string;
  labelId: string;
  rpcSecret: string;
  adminToken: string;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: buildSecretName(params.clusterName),
      namespace: params.namespace,
      labels: buildCommonClusterLabels(params.clusterName, params.labelId),
    },
    type: 'Opaque',
    stringData: {
      rpc_secret: params.rpcSecret,
      admin_token: params.adminToken,
    },
  };
}

export function buildConfigMapManifest(params: {
  clusterName: string;
  namespace: string;
  labelId: string;
  replicationFactor: number;
  agents?: string[];
  dataSize?: string;
  metaSize?: string;
  storageClassName?: string;
  s3Region?: string;
  paused?: boolean;
}): Record<string, unknown> {
  const dataSize = params.dataSize?.trim() || DEFAULT_DATA_SIZE;
  const metaSize = params.metaSize?.trim() || DEFAULT_META_SIZE;
  const storageClassName =
    params.storageClassName !== undefined
      ? params.storageClassName
      : DEFAULT_STORAGE_CLASS;
  const s3Region = params.s3Region?.trim() || DEFAULT_S3_REGION;

  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: buildConfigMapName(params.clusterName),
      namespace: params.namespace,
      labels: buildCommonClusterLabels(params.clusterName, params.labelId),
      annotations: {
        [K3G_ID_ANNOTATION]: params.labelId,
        [K3G_RF_ANNOTATION]: String(params.replicationFactor),
        [K3G_PAUSED_ANNOTATION]: params.paused ? 'true' : 'false',
        [K3G_REGION_ANNOTATION]: s3Region,
        [K3G_DATA_SIZE_ANNOTATION]: dataSize,
        [K3G_META_SIZE_ANNOTATION]: metaSize,
        [K3G_STORAGE_CLASS_ANNOTATION]: storageClassName,
        ...(params.agents
          ? { [AGENTS_ANNOTATION]: params.agents.join(',') }
          : {}),
      },
    },
    data: {
      'garage.toml': buildGarageToml({
        replicationFactor: params.replicationFactor,
        s3Region,
      }),
    },
  };
}

export function buildHeadlessServiceManifest(params: {
  clusterName: string;
  namespace: string;
  labelId: string;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: buildHeadlessServiceName(params.clusterName),
      namespace: params.namespace,
      labels: buildCommonClusterLabels(params.clusterName, params.labelId),
    },
    spec: {
      clusterIP: 'None',
      publishNotReadyAddresses: true,
      selector: {
        [K3G_MANAGED_LABEL_KEY]: 'true',
        [K3G_CLUSTER_LABEL_KEY]: params.clusterName,
      },
      ports: [
        {
          name: 'rpc',
          port: DEFAULT_RPC_PORT,
          targetPort: DEFAULT_RPC_PORT,
          protocol: 'TCP',
        },
      ],
    },
  };
}

export function buildS3ServiceManifest(params: {
  clusterName: string;
  namespace: string;
  labelId: string;
  replicationFactor: number;
  agents: string[];
  dataSize?: string;
  metaSize?: string;
  storageClassName?: string;
  s3Region?: string;
  exposureType?: GarageExposureType;
  paused?: boolean;
}): Record<string, unknown> {
  const dataSize = params.dataSize?.trim() || DEFAULT_DATA_SIZE;
  const metaSize = params.metaSize?.trim() || DEFAULT_META_SIZE;
  const storageClassName =
    params.storageClassName !== undefined
      ? params.storageClassName
      : DEFAULT_STORAGE_CLASS;
  const s3Region = params.s3Region?.trim() || DEFAULT_S3_REGION;
  const exposureType: 'ClusterIP' | 'NodePort' =
    params.exposureType === 'NodePort' ? 'NodePort' : 'ClusterIP';

  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: buildS3ServiceName(params.clusterName),
      namespace: params.namespace,
      labels: buildCommonClusterLabels(params.clusterName, params.labelId),
      annotations: {
        [K3G_ID_ANNOTATION]: params.labelId,
        [K3G_RF_ANNOTATION]: String(params.replicationFactor),
        [K3G_PAUSED_ANNOTATION]: params.paused ? 'true' : 'false',
        [K3G_REGION_ANNOTATION]: s3Region,
        [K3G_DATA_SIZE_ANNOTATION]: dataSize,
        [K3G_META_SIZE_ANNOTATION]: metaSize,
        [K3G_STORAGE_CLASS_ANNOTATION]: storageClassName,
        [AGENTS_ANNOTATION]: params.agents.join(','),
      },
    },
    spec: {
      type: exposureType,
      selector: {
        [K3G_MANAGED_LABEL_KEY]: 'true',
        [K3G_CLUSTER_LABEL_KEY]: params.clusterName,
      },
      ports: [
        {
          name: 's3-api',
          port: DEFAULT_S3_PORT,
          targetPort: DEFAULT_S3_PORT,
          protocol: 'TCP',
        },
        {
          name: 'admin',
          port: DEFAULT_ADMIN_PORT,
          targetPort: DEFAULT_ADMIN_PORT,
          protocol: 'TCP',
        },
      ],
    },
  };
}

export function buildMemberStatefulSetManifest(
  params: GarageMemberManifestParams,
): Record<string, unknown> {
  const stsName = buildMemberStsName(params.clusterName, params.memberIndex);
  const zone = params.zone?.trim() || buildMemberZoneName(params.memberIndex);
  const dataSize = params.dataSize?.trim() || DEFAULT_DATA_SIZE;
  const metaSize = params.metaSize?.trim() || DEFAULT_META_SIZE;
  const storageClassName =
    params.storageClassName !== undefined
      ? params.storageClassName
      : DEFAULT_STORAGE_CLASS;
  const image = params.image?.trim() || DEFAULT_GARAGE_IMAGE;
  const nodeLabelKey = buildNodeLabelKey(params.labelId);

  const memberLabels: Record<string, string> = {
    ...buildCommonClusterLabels(params.clusterName, params.labelId),
    [K3G_MEMBER_LABEL_KEY]: stsName,
  };

  const makePvcTemplate = (pvcName: string, size: string) => ({
    metadata: {
      name: pvcName,
      labels: memberLabels,
    },
    spec: {
      accessModes: ['ReadWriteOnce'],
      ...(storageClassName ? { storageClassName } : {}),
      resources: {
        requests: {
          storage: size,
        },
      },
    },
  });

  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: {
      name: stsName,
      namespace: params.namespace,
      labels: memberLabels,
      annotations: {
        [K3G_ID_ANNOTATION]: params.labelId,
        [K3G_ZONE_ANNOTATION]: zone,
        [K3G_TARGET_AGENT_ANNOTATION]: params.targetAgent,
        [K3G_MEMBER_INDEX_ANNOTATION]: String(params.memberIndex),
        [K3G_DATA_SIZE_ANNOTATION]: dataSize,
        [K3G_META_SIZE_ANNOTATION]: metaSize,
      },
    },
    spec: {
      serviceName: buildHeadlessServiceName(params.clusterName),
      replicas: params.replicas ?? 1,
      selector: {
        matchLabels: {
          [K3G_MANAGED_LABEL_KEY]: 'true',
          [K3G_CLUSTER_LABEL_KEY]: params.clusterName,
          [K3G_MEMBER_LABEL_KEY]: stsName,
        },
      },
      template: {
        metadata: {
          labels: memberLabels,
          annotations: {
            [K3G_ZONE_ANNOTATION]: zone,
            [K3G_TARGET_AGENT_ANNOTATION]: params.targetAgent,
          },
        },
        spec: {
          affinity: {
            nodeAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: {
                nodeSelectorTerms: [
                  {
                    matchExpressions: [
                      {
                        key: nodeLabelKey,
                        operator: 'Exists',
                      },
                      {
                        key: 'kubernetes.io/hostname',
                        operator: 'In',
                        values: [params.targetAgent],
                      },
                    ],
                  },
                ],
              },
            },
          },
          containers: [
            {
              name: 'garage',
              image,
              args: ['/garage', '-c', '/etc/garage.toml', 'server'],
              env: [
                {
                  name: 'POD_IP',
                  valueFrom: {
                    fieldRef: {
                      fieldPath: 'status.podIP',
                    },
                  },
                },
                {
                  name: 'GARAGE_RPC_PUBLIC_ADDR',
                  value: `$(POD_IP):${DEFAULT_RPC_PORT}`,
                },
              ],
              ports: [
                { name: 's3-api', containerPort: DEFAULT_S3_PORT },
                { name: 'rpc', containerPort: DEFAULT_RPC_PORT },
                { name: 'admin', containerPort: DEFAULT_ADMIN_PORT },
              ],
              readinessProbe: {
                tcpSocket: { port: DEFAULT_RPC_PORT },
                initialDelaySeconds: 2,
                periodSeconds: 3,
              },
              livenessProbe: {
                tcpSocket: { port: DEFAULT_RPC_PORT },
                initialDelaySeconds: 10,
                periodSeconds: 15,
              },
              resources: {
                requests: { cpu: '50m', memory: '128Mi' },
                limits: { cpu: '1000m', memory: '512Mi' },
              },
              volumeMounts: [
                {
                  name: 'config',
                  mountPath: '/etc/garage.toml',
                  subPath: 'garage.toml',
                  readOnly: true,
                },
                {
                  name: 'rpc-secret',
                  mountPath: '/etc/garage-secret',
                  readOnly: true,
                },
                {
                  name: 'meta',
                  mountPath: '/var/lib/garage/meta',
                },
                {
                  name: 'data',
                  mountPath: '/var/lib/garage/data',
                },
              ],
            },
          ],
          volumes: [
            {
              name: 'config',
              configMap: {
                name: buildConfigMapName(params.clusterName),
              },
            },
            {
              name: 'rpc-secret',
              secret: {
                secretName: buildSecretName(params.clusterName),
                defaultMode: 0o400,
              },
            },
          ],
        },
      },
      volumeClaimTemplates: [
        makePvcTemplate('meta', metaSize),
        makePvcTemplate('data', dataSize),
      ],
    },
  };
}

export function buildClusterManifests(config: GarageClusterManifestConfig): {
  rpcSecret: string;
  adminToken: string;
  manifests: Record<string, unknown>[];
} {
  const rpcSecret = config.rpcSecret ?? generateHexSecret(32);
  const adminToken = config.adminToken ?? generateHexSecret(32);

  const manifests: Record<string, unknown>[] = [
    buildRpcSecretManifest({
      clusterName: config.clusterName,
      namespace: config.namespace,
      labelId: config.labelId,
      rpcSecret,
      adminToken,
    }),
    buildConfigMapManifest({
      clusterName: config.clusterName,
      namespace: config.namespace,
      labelId: config.labelId,
      replicationFactor: config.replicationFactor,
      agents: config.agents,
      dataSize: config.dataSize,
      metaSize: config.metaSize,
      storageClassName: config.storageClassName,
      s3Region: config.s3Region,
    }),
    buildHeadlessServiceManifest({
      clusterName: config.clusterName,
      namespace: config.namespace,
      labelId: config.labelId,
    }),
    ...(config.exposureType === 'Closed'
      ? []
      : [
          buildS3ServiceManifest({
            clusterName: config.clusterName,
            namespace: config.namespace,
            labelId: config.labelId,
            replicationFactor: config.replicationFactor,
            agents: config.agents,
            dataSize: config.dataSize,
            metaSize: config.metaSize,
            storageClassName: config.storageClassName,
            s3Region: config.s3Region,
            exposureType: config.exposureType,
          }),
        ]),
  ];

  config.agents.forEach((agent, index) => {
    manifests.push(
      buildMemberStatefulSetManifest({
        clusterName: config.clusterName,
        namespace: config.namespace,
        labelId: config.labelId,
        memberIndex: index,
        targetAgent: agent,
        zone: buildMemberZoneName(index),
        dataSize: config.dataSize,
        metaSize: config.metaSize,
        storageClassName: config.storageClassName,
        image: config.image,
      }),
    );
  });

  return { rpcSecret, adminToken, manifests };
}

/**
 * Serializes Kubernetes manifest objects as a multi-document JSON-compatible YAML
 * stream suitable for `kubectl apply -f -`.
 */
export function serializeManifestStream(
  manifests: Record<string, unknown>[],
): string {
  return manifests.map((m) => JSON.stringify(m)).join('\n---\n') + '\n';
}
