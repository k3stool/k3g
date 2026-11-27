import type {
  GarageClusterHealth,
  GarageClusterInfo,
  GarageExposureType,
  GaragePodMember,
  NodeAgentInfo,
  ProgressCallback,
  ProgressStep,
} from '../types/k8s.js';
import {
  buildConfigMapName,
  buildMemberStsName,
  buildMemberZoneName,
  buildS3ServiceName,
  DEFAULT_DATA_SIZE,
  DEFAULT_GARAGE_IMAGE,
  DEFAULT_META_SIZE,
  DEFAULT_S3_PORT,
  DEFAULT_S3_REGION,
  DEFAULT_STORAGE_CLASS,
  generateClusterId,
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
  K3G_TARGET_AGENT_ANNOTATION,
  K3G_ZONE_ANNOTATION,
  toGarageCapacity,
  validateBucketName,
  validateClusterName,
  validateStorageSize,
} from '../utils/validation.js';
import { parseKeyInfo } from './access.js';
import {
  applyGarageLayout,
  assignGarageLayout,
  connectGarageNode,
  execGarage,
  getGarageNodeId,
  getGarageStatus,
} from './garageCli.js';
import { runKubectl, runKubectlJson } from './kubectl.js';
import {
  buildClusterManifests,
  serializeManifestStream,
} from './manifests.js';
import {
  labelNamespaceForCluster,
  labelNodeForCluster,
  listNodes,
  unlabelNamespaceForCluster,
  unlabelNodeForCluster,
} from './nodes.js';

interface K8sStatefulSetItem {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    replicas?: number;
    template?: {
      spec?: {
        containers?: Array<{ image?: string }>;
      };
    };
  };
  status?: {
    replicas?: number;
    readyReplicas?: number;
  };
}

interface K8sPodItem {
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    nodeName?: string;
  };
  status?: {
    phase?: string;
    podIP?: string;
    containerStatuses?: Array<{ ready?: boolean }>;
  };
}

interface K8sServiceItem {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    type?: string;
    clusterIP?: string;
    ports?: Array<{ name?: string; port?: number; nodePort?: number }>;
  };
}

interface K8sConfigMapItem {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
}

interface K8sList<T> {
  items: T[];
}

export interface CreateGarageClusterInput {
  name: string;
  namespace: string;
  agents: string[];
  replicas: number;
  dataSize?: string;
  metaSize?: string;
  storageClassName?: string;
  image?: string;
  s3Region?: string;
  exposureType?: GarageExposureType;
  /** Default bucket created right after cluster bootstrap (defaults to cluster name if >= 3 chars). Pass null to skip. */
  initialBucket?: string | null;
  /** Whether to also create an initial access key with RWO permissions on initialBucket (defaults to true). */
  createInitialKey?: boolean;
}

export function resolveClusterEndpoints(params: {
  exposureType: GarageExposureType;
  s3ServiceName: string;
  namespace: string;
  clusterIp: string | null;
  nodePort: number | null;
  nodes: NodeAgentInfo[];
  targetAgents: string[];
}): {
  nodeIp: string | null;
  internalEndpointUrl: string | null;
  nodeEndpointUrl: string | null;
  endpointUrl: string;
} {
  const preferredNode =
    params.nodes.find(
      (n) => params.targetAgents.includes(n.name) && n.internalIp !== '-',
    ) ?? params.nodes.find((n) => n.internalIp !== '-');
  const nodeIp =
    preferredNode && preferredNode.internalIp !== '-'
      ? preferredNode.internalIp
      : null;

  if (params.exposureType === 'Closed') {
    return {
      nodeIp,
      internalEndpointUrl: null,
      nodeEndpointUrl: null,
      endpointUrl: '',
    };
  }

  const internalEndpointUrl = `http://${params.s3ServiceName}.${params.namespace}.svc.cluster.local:${DEFAULT_S3_PORT}`;

  if (params.exposureType === 'NodePort') {
    const port = params.nodePort ?? DEFAULT_S3_PORT;
    const nodeEndpointUrl = `http://${nodeIp ?? '<IP-NODO>'}:${port}`;
    return {
      nodeIp,
      internalEndpointUrl,
      nodeEndpointUrl,
      endpointUrl: nodeEndpointUrl,
    };
  }

  // ClusterIP (Privado)
  const nodeEndpointUrl = nodeIp
    ? `http://${nodeIp}:${DEFAULT_S3_PORT}`
    : params.clusterIp
      ? `http://${params.clusterIp}:${DEFAULT_S3_PORT}`
      : null;

  return {
    nodeIp,
    internalEndpointUrl,
    nodeEndpointUrl,
    endpointUrl: internalEndpointUrl,
  };
}

export async function listGarageClusters(
  cachedNodes?: NodeAgentInfo[],
): Promise<GarageClusterInfo[]> {
  const selector = `${K3G_MANAGED_LABEL_KEY}=true`;
  const [stsList, podList, svcList, cmList, nodes] = await Promise.all([
    runKubectlJson<K8sList<K8sStatefulSetItem>>(
      ['get', 'statefulsets', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<K8sList<K8sPodItem>>(
      ['get', 'pods', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<K8sList<K8sServiceItem>>(
      ['get', 'services', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<K8sList<K8sConfigMapItem>>(
      ['get', 'configmaps', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ).catch(() => ({ items: [] }) as K8sList<K8sConfigMapItem>),
    cachedNodes ? Promise.resolve(cachedNodes) : listNodes(),
  ]);

  const podsByMember = new Map<string, K8sPodItem>();
  for (const pod of podList.items ?? []) {
    const ns = pod.metadata?.namespace ?? '';
    const member = pod.metadata?.labels?.[K3G_MEMBER_LABEL_KEY] ?? '';
    if (ns && member) {
      podsByMember.set(`${ns}/${member}`, pod);
    }
  }

  interface ClusterBucket {
    name: string;
    namespace: string;
    labelId: string;
    s3Service?: K8sServiceItem;
    headlessService?: K8sServiceItem;
    configMap?: K8sConfigMapItem;
    stsItems: K8sStatefulSetItem[];
  }

  const clustersMap = new Map<string, ClusterBucket>();
  const getBucket = (
    namespace: string,
    clusterName: string,
    labelId: string,
  ): ClusterBucket => {
    const key = `${namespace}/${clusterName}`;
    let bucket = clustersMap.get(key);
    if (!bucket) {
      bucket = {
        name: clusterName,
        namespace,
        labelId,
        stsItems: [],
      };
      clustersMap.set(key, bucket);
    }
    if (!bucket.labelId && labelId) {
      bucket.labelId = labelId;
    }
    return bucket;
  };

  for (const cm of cmList.items ?? []) {
    const ns = cm.metadata?.namespace ?? '';
    const clusterName = cm.metadata?.labels?.[K3G_CLUSTER_LABEL_KEY] ?? '';
    const labelId =
      cm.metadata?.labels?.[K3G_CLUSTER_ID_LABEL_KEY] ??
      cm.metadata?.annotations?.[K3G_ID_ANNOTATION] ??
      '';
    if (!ns || !clusterName) continue;
    const bucket = getBucket(ns, clusterName, labelId);
    bucket.configMap = cm;
  }

  for (const svc of svcList.items ?? []) {
    const ns = svc.metadata?.namespace ?? '';
    const clusterName = svc.metadata?.labels?.[K3G_CLUSTER_LABEL_KEY] ?? '';
    const labelId =
      svc.metadata?.labels?.[K3G_CLUSTER_ID_LABEL_KEY] ??
      svc.metadata?.annotations?.[K3G_ID_ANNOTATION] ??
      '';
    if (!ns || !clusterName) continue;
    const bucket = getBucket(ns, clusterName, labelId);
    if (svc.spec?.clusterIP === 'None') {
      bucket.headlessService = svc;
    } else {
      bucket.s3Service = svc;
    }
  }

  for (const sts of stsList.items ?? []) {
    const ns = sts.metadata?.namespace ?? '';
    const clusterName = sts.metadata?.labels?.[K3G_CLUSTER_LABEL_KEY] ?? '';
    const labelId =
      sts.metadata?.labels?.[K3G_CLUSTER_ID_LABEL_KEY] ??
      sts.metadata?.annotations?.[K3G_ID_ANNOTATION] ??
      '';
    if (!ns || !clusterName) continue;
    const bucket = getBucket(ns, clusterName, labelId);
    bucket.stsItems.push(sts);
  }

  const result: GarageClusterInfo[] = [];

  for (const bucket of clustersMap.values()) {
    const metaAnn = {
      ...(bucket.configMap?.metadata?.annotations ?? {}),
      ...(bucket.s3Service?.metadata?.annotations ?? {}),
    };
    const members: GaragePodMember[] = bucket.stsItems
      .map((sts): GaragePodMember => {
        const stsName = sts.metadata?.name ?? '';
        const ann = sts.metadata?.annotations ?? {};
        const pod = podsByMember.get(`${bucket.namespace}/${stsName}`);
        const idxRaw = ann[K3G_MEMBER_INDEX_ANNOTATION];
        const parsedIdx =
          idxRaw !== undefined ? Number.parseInt(idxRaw, 10) : Number.NaN;
        const fallbackIdx = Number.parseInt(stsName.split('-').pop() ?? '0', 10);
        const memberIndex = Number.isFinite(parsedIdx)
          ? parsedIdx
          : Number.isFinite(fallbackIdx)
            ? fallbackIdx
            : 0;

        const desired = sts.spec?.replicas ?? 1;
        const readyReplicas = sts.status?.readyReplicas ?? 0;
        const podReady =
          pod?.status?.containerStatuses?.every((c) => Boolean(c.ready)) ??
          false;
        const phase =
          desired === 0
            ? 'Paused'
            : (pod?.status?.phase ?? (readyReplicas > 0 ? 'Running' : 'Pending'));

        return {
          statefulSetName: stsName,
          podName: pod?.metadata?.name ?? `${stsName}-0`,
          memberIndex,
          zone: ann[K3G_ZONE_ANNOTATION] ?? buildMemberZoneName(memberIndex),
          targetAgent:
            ann[K3G_TARGET_AGENT_ANNOTATION] ?? pod?.spec?.nodeName ?? '-',
          scheduledNode: pod?.spec?.nodeName ?? null,
          phase,
          ready: desired > 0 && (podReady || readyReplicas >= desired),
          replicas: desired,
          readyReplicas,
          podIp: pod?.status?.podIP ?? null,
        };
      })
      .sort((a, b) => a.memberIndex - b.memberIndex);

    const desiredReplicas = members.length;
    const readyReplicas = members.filter((m) => m.ready).length;
    const paused =
      metaAnn[K3G_PAUSED_ANNOTATION] === 'true' ||
      (members.length > 0 && members.every((m) => m.replicas === 0));

    let health: GarageClusterHealth;
    if (paused) {
      health = 'Paused';
    } else if (desiredReplicas > 0 && readyReplicas === desiredReplicas) {
      health = 'Healthy';
    } else if (members.some((m) => m.phase === 'Pending')) {
      health = 'Pending';
    } else if (readyReplicas > 0) {
      health = 'Degraded';
    } else {
      health = 'Starting';
    }

    const rfParsed = Number.parseInt(metaAnn[K3G_RF_ANNOTATION] ?? '', 10);
    const replicationFactor =
      Number.isFinite(rfParsed) && rfParsed > 0
        ? rfParsed
        : Math.max(1, desiredReplicas);

    const s3ServiceName =
      bucket.s3Service?.metadata?.name ?? buildS3ServiceName(bucket.name);
    const headlessServiceName =
      bucket.headlessService?.metadata?.name ?? `${s3ServiceName}-headless`;

    const exposureType: GarageExposureType = !bucket.s3Service
      ? 'Closed'
      : bucket.s3Service.spec?.type === 'NodePort'
        ? 'NodePort'
        : 'ClusterIP';
    const s3PortObj = bucket.s3Service?.spec?.ports?.find(
      (p) => p.name === 's3-api' || p.port === DEFAULT_S3_PORT,
    );
    const nodePort = s3PortObj?.nodePort ?? null;

    const labeledAgents = nodes
      .filter((n) => n.k3gClusterIds.includes(bucket.labelId))
      .map((n) => n.name)
      .sort();

    const targetAgents = Array.from(
      new Set(
        members
          .map((m) => m.scheduledNode ?? m.targetAgent)
          .filter((a) => a && a !== '-'),
      ),
    );

    const clusterIp = bucket.s3Service?.spec?.clusterIP ?? null;
    const endpoints = resolveClusterEndpoints({
      exposureType,
      s3ServiceName,
      namespace: bucket.namespace,
      clusterIp,
      nodePort,
      nodes,
      targetAgents: targetAgents.length > 0 ? targetAgents : labeledAgents,
    });

    const image =
      bucket.stsItems[0]?.spec?.template?.spec?.containers?.[0]?.image ??
      DEFAULT_GARAGE_IMAGE;

    result.push({
      name: bucket.name,
      namespace: bucket.namespace,
      labelId: bucket.labelId || '-',
      replicationFactor,
      desiredReplicas,
      readyReplicas,
      paused,
      health,
      image,
      s3Region: metaAnn[K3G_REGION_ANNOTATION] ?? DEFAULT_S3_REGION,
      dataSize:
        metaAnn[K3G_DATA_SIZE_ANNOTATION] ??
        bucket.stsItems[0]?.metadata?.annotations?.[K3G_DATA_SIZE_ANNOTATION] ??
        DEFAULT_DATA_SIZE,
      metaSize:
        metaAnn[K3G_META_SIZE_ANNOTATION] ??
        bucket.stsItems[0]?.metadata?.annotations?.[K3G_META_SIZE_ANNOTATION] ??
        DEFAULT_META_SIZE,
      exposureType,
      s3ServiceName,
      headlessServiceName,
      clusterIp,
      nodePort,
      nodeIp: endpoints.nodeIp,
      internalEndpointUrl: endpoints.internalEndpointUrl,
      nodeEndpointUrl: endpoints.nodeEndpointUrl,
      endpointUrl: endpoints.endpointUrl,
      labeledAgents,
      members,
      createdAt:
        bucket.s3Service?.metadata?.creationTimestamp ??
        bucket.configMap?.metadata?.creationTimestamp ??
        bucket.stsItems[0]?.metadata?.creationTimestamp ??
        '',
    });
  }

  result.sort((a, b) => {
    const nsDiff = a.namespace.localeCompare(b.namespace);
    return nsDiff !== 0 ? nsDiff : a.name.localeCompare(b.name);
  });

  return result;
}

function makeProgressTracker(
  labels: string[],
  onProgress?: ProgressCallback,
) {
  const steps: ProgressStep[] = labels.map((label) => ({
    label,
    status: 'pending',
  }));

  const emit = (message: string) => {
    const completed = steps.filter(
      (s) => s.status === 'ok' || s.status === 'warn',
    ).length;
    const running = steps.some((s) => s.status === 'running') ? 0.4 : 0;
    const percent = Math.min(
      100,
      Math.round(((completed + running) / Math.max(1, steps.length)) * 100),
    );
    onProgress?.({
      steps: steps.map((s) => ({ ...s })),
      percent,
      message,
    });
  };

  const set = (
    idx: number,
    status: ProgressStep['status'],
    detail?: string,
  ) => {
    const step = steps[idx];
    if (step) {
      step.status = status;
      if (detail !== undefined) step.detail = detail;
    }
    emit(detail ?? step?.label ?? '');
  };

  return { steps, set, emit };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForMemberPodReady(params: {
  namespace: string;
  stsName: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<{ podName: string; podIp: string; nodeName: string }> {
  const timeoutMs = params.timeoutMs ?? 120_000;
  const pollIntervalMs = params.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const podList = await runKubectlJson<K8sList<K8sPodItem>>(
      [
        '-n',
        params.namespace,
        'get',
        'pods',
        '-l',
        `${K3G_MEMBER_LABEL_KEY}=${params.stsName}`,
        '-o',
        'json',
      ],
      { timeoutMs: 12_000 },
    );

    const pod = podList.items?.[0];
    const ready =
      pod?.status?.phase === 'Running' &&
      Boolean(pod?.status?.podIP) &&
      (pod?.status?.containerStatuses?.length ?? 0) > 0 &&
      (pod?.status?.containerStatuses?.every((c) => Boolean(c.ready)) ?? false);

    if (ready && pod?.metadata?.name && pod.status?.podIP) {
      return {
        podName: pod.metadata.name,
        podIp: pod.status.podIP,
        nodeName: pod.spec?.nodeName ?? '-',
      };
    }

    await sleep(pollIntervalMs);
  }

  throw new Error(
    `Tiempo agotado esperando que el pod de "${params.stsName}" quede Ready en "${params.namespace}".`,
  );
}

export async function createGarageCluster(
  input: CreateGarageClusterInput,
  onProgress?: ProgressCallback,
): Promise<{
  clusterName: string;
  namespace: string;
  labelId: string;
  initialBucket: string | null;
  initialKeyName: string | null;
}> {
  const nameCheck = validateClusterName(input.name);
  if (!nameCheck.valid) {
    throw new Error(nameCheck.error ?? 'Nombre de clúster inválido.');
  }

  const dataSize = input.dataSize?.trim() || DEFAULT_DATA_SIZE;
  const metaSize = input.metaSize?.trim() || DEFAULT_META_SIZE;
  const dataCheck = validateStorageSize(dataSize);
  if (!dataCheck.valid) {
    throw new Error(`Tamaño de datos inválido: ${dataCheck.error}`);
  }
  const metaCheck = validateStorageSize(metaSize);
  if (!metaCheck.valid) {
    throw new Error(`Tamaño de metadata inválido: ${metaCheck.error}`);
  }

  const defaultBucketCandidate =
    input.name.trim().length >= 3
      ? input.name.trim()
      : `${input.name.trim()}-data`;
  const initialBucket =
    input.initialBucket === null
      ? null
      : (input.initialBucket?.trim() || defaultBucketCandidate);
  if (initialBucket !== null) {
    const bucketCheck = validateBucketName(initialBucket);
    if (!bucketCheck.valid) {
      throw new Error(`Bucket inicial inválido: ${bucketCheck.error}`);
    }
  }
  const shouldCreateKey =
    initialBucket !== null && input.createInitialKey !== false;

  const uniqueAgents = Array.from(new Set(input.agents.filter(Boolean)));
  if (input.replicas < 1) {
    throw new Error('El número de réplicas debe ser al menos 1.');
  }
  if (uniqueAgents.length < input.replicas) {
    throw new Error(
      `Se necesitan al menos ${input.replicas} agente(s) distintos para ${input.replicas} réplica(s).`,
    );
  }

  const selectedAgents = uniqueAgents.slice(0, input.replicas);
  const tracker = makeProgressTracker(
    [
      'Validar clúster y generar idLabel único',
      'Etiquetar agentes y namespace (tsure.io/k3g-<id>)',
      'Aplicar Secret, ConfigMap, Services y StatefulSets',
      'Esperar pods de Garage en estado Ready',
      'Conectar nodos y aplicar layout inicial de Garage',
      'Verificar estado del clúster Garage',
      initialBucket
        ? `Crear bucket inicial "${initialBucket}"${shouldCreateKey ? ' y clave de acceso' : ''}`
        : 'Finalizar configuración inicial',
    ],
    onProgress,
  );

  let labelId = '';
  const labeledNodes: string[] = [];
  let namespaceLabeled = false;
  let manifestsApplied = false;

  try {
    // 1. Validate uniqueness & generate labelId
    tracker.set(0, 'running', 'Comprobando colisiones y generando idLabel...');
    const [nodes, existingClusters] = await Promise.all([
      listNodes(),
      listGarageClusters(),
    ]);
    if (
      existingClusters.some(
        (c) => c.namespace === input.namespace && c.name === input.name,
      )
    ) {
      throw new Error(
        `Ya existe un clúster Garage llamado "${input.name}" en el namespace "${input.namespace}".`,
      );
    }

    const existingIds = new Set<string>();
    for (const n of nodes) {
      for (const id of n.k3gClusterIds) existingIds.add(id);
    }
    for (const c of existingClusters) {
      if (c.labelId && c.labelId !== '-') existingIds.add(c.labelId);
    }
    labelId = generateClusterId(existingIds);
    tracker.set(0, 'ok', `idLabel generado: tsure.io/k3g-${labelId}`);

    // 2. Label agents & namespace
    tracker.set(1, 'running', `Etiquetando ${selectedAgents.join(', ')}...`);
    for (const agent of selectedAgents) {
      await labelNodeForCluster(agent, labelId);
      labeledNodes.push(agent);
    }
    try {
      await labelNamespaceForCluster(input.namespace, labelId);
      namespaceLabeled = true;
    } catch {
      // Non-fatal if namespace patch RBAC is missing; pod resources still protect k3access
    }
    tracker.set(
      1,
      'ok',
      `Agentes etiquetados (${selectedAgents.join(', ')})`,
    );

    // 3. Build & apply manifests via stdin
    tracker.set(2, 'running', 'Aplicando manifiestos de Garage en k3s...');
    const { rpcSecret, adminToken, manifests } = buildClusterManifests({
      clusterName: input.name,
      namespace: input.namespace,
      labelId,
      replicationFactor: input.replicas,
      agents: selectedAgents,
      dataSize,
      metaSize,
      storageClassName:
        input.storageClassName !== undefined
          ? input.storageClassName
          : DEFAULT_STORAGE_CLASS,
      image: input.image || DEFAULT_GARAGE_IMAGE,
      s3Region: input.s3Region || DEFAULT_S3_REGION,
      exposureType: input.exposureType ?? 'ClusterIP',
    });

    const stream = serializeManifestStream(manifests);
    await runKubectl(['apply', '-f', '-'], {
      stdin: stream,
      redact: [rpcSecret, adminToken],
      timeoutMs: 30_000,
    });
    manifestsApplied = true;
    tracker.set(
      2,
      'ok',
      `${selectedAgents.length} StatefulSet(s) + ConfigMap + Secret + Services aplicados`,
    );

    // 4. Wait for pods Ready
    tracker.set(3, 'running', 'Esperando arranque de los pods de Garage...');
    const readyPods: Array<{
      index: number;
      stsName: string;
      podName: string;
      podIp: string;
      nodeName: string;
      zone: string;
    }> = [];

    for (let i = 0; i < selectedAgents.length; i += 1) {
      const stsName = buildMemberStsName(input.name, i);
      const podInfo = await waitForMemberPodReady({
        namespace: input.namespace,
        stsName,
      });
      readyPods.push({
        index: i,
        stsName,
        ...podInfo,
        zone: buildMemberZoneName(i),
      });
    }
    tracker.set(
      3,
      'ok',
      `Pods listos: ${readyPods.map((p) => `${p.podName}@${p.nodeName}`).join(', ')}`,
    );

    // 5. Connect nodes & apply layout v1
    tracker.set(4, 'running', 'Conectando nodos y configurando layout...');
    const primaryPod = readyPods[0]!;
    const nodeEntries: Array<{
      nodeId: string;
      zone: string;
      podIp: string;
    }> = [];

    for (const p of readyPods) {
      const nodeId = await getGarageNodeId(input.namespace, p.podName);
      nodeEntries.push({ nodeId, zone: p.zone, podIp: p.podIp });
    }

    for (let i = 1; i < nodeEntries.length; i += 1) {
      const peer = nodeEntries[i]!;
      await connectGarageNode(
        input.namespace,
        primaryPod.podName,
        peer.nodeId,
        peer.podIp,
      );
    }

    const capacity = toGarageCapacity(dataSize);
    for (const entry of nodeEntries) {
      await assignGarageLayout(input.namespace, primaryPod.podName, {
        nodeId: entry.nodeId,
        zone: entry.zone,
        capacity,
      });
    }
    await applyGarageLayout(input.namespace, primaryPod.podName, 1);
    tracker.set(
      4,
      'ok',
      `Layout v1 aplicado (${nodeEntries.length} nodo(s), ${capacity} c/u)`,
    );

    // 6. Verify status
    tracker.set(5, 'running', 'Verificando estado del clúster Garage...');
    const status = await getGarageStatus(input.namespace, primaryPod.podName);
    const aliveCount = status.nodes.filter((n) => n.alive).length;
    tracker.set(
      5,
      'ok',
      `Clúster "${input.name}" operativo (${aliveCount || nodeEntries.length}/${nodeEntries.length} nodos activos)`,
    );

    // 7. Create initial bucket (and optional initial key with RWO)
    let createdKeyName: string | null = null;
    if (initialBucket) {
      tracker.set(6, 'running', `Creando bucket inicial "${initialBucket}"...`);
      await execGarage(input.namespace, primaryPod.podName, [
        'bucket',
        'create',
        initialBucket,
      ]);

      if (shouldCreateKey) {
        const keyName = `${input.name.trim()}-key`;
        const keyOut = await execGarage(input.namespace, primaryPod.podName, [
          'key',
          'create',
          keyName,
        ]);
        const keyInfo = parseKeyInfo(keyOut);
        if (keyInfo.id) {
          await execGarage(input.namespace, primaryPod.podName, [
            'bucket',
            'allow',
            '--read',
            '--write',
            '--owner',
            initialBucket,
            '--key',
            keyInfo.id,
          ]);
          createdKeyName = keyName;
        }
      }

      tracker.set(
        6,
        'ok',
        createdKeyName
          ? `Bucket "${initialBucket}" + clave "${createdKeyName}" (RWO) listos`
          : `Bucket inicial "${initialBucket}" creado`,
      );
    } else {
      tracker.set(6, 'ok', 'Sin bucket inicial (puedes crearlo desde (k) Buckets)');
    }

    return {
      clusterName: input.name,
      namespace: input.namespace,
      labelId,
      initialBucket,
      initialKeyName: createdKeyName,
    };
  } catch (err) {
    // Rollback created resources cleanly
    if (manifestsApplied) {
      const selector = `${K3G_MANAGED_LABEL_KEY}=true,${K3G_CLUSTER_LABEL_KEY}=${input.name}`;
      await runKubectl(
        [
          '-n',
          input.namespace,
          'delete',
          'statefulsets,services,configmaps,secrets,pvc',
          '-l',
          selector,
          '--ignore-not-found=true',
        ],
        { timeoutMs: 30_000 },
      ).catch(() => {});
    }
    if (namespaceLabeled && labelId) {
      await unlabelNamespaceForCluster(input.namespace, labelId).catch(() => {});
    }
    for (const node of labeledNodes) {
      if (labelId) {
        await unlabelNodeForCluster(node, labelId).catch(() => {});
      }
    }
    throw err;
  }
}

export async function setGarageClusterPaused(
  cluster: GarageClusterInfo,
  paused: boolean,
  onProgress?: ProgressCallback,
): Promise<void> {
  const actionLabel = paused ? 'Pausar' : 'Reanudar';
  const targetReplicas = paused ? 0 : 1;
  const tracker = makeProgressTracker(
    [
      `${actionLabel} StatefulSets del clúster "${cluster.name}"`,
      'Actualizar estado en metadatos del Service',
      paused ? 'Confirmar detención de pods' : 'Esperar pods en estado Ready',
    ],
    onProgress,
  );

  tracker.set(0, 'running', `Escalando ${cluster.members.length} miembro(s) a ${targetReplicas}...`);
  for (const member of cluster.members) {
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'scale',
        'statefulset',
        member.statefulSetName,
        `--replicas=${targetReplicas}`,
      ],
      { timeoutMs: 20_000 },
    );
  }
  tracker.set(0, 'ok', `${cluster.members.length} StatefulSet(s) escalados a ${targetReplicas}`);

  tracker.set(1, 'running', 'Guardando estado de pausa...');
  await runKubectl(
    [
      '-n',
      cluster.namespace,
      'annotate',
      'configmap',
      buildConfigMapName(cluster.name),
      `${K3G_PAUSED_ANNOTATION}=${paused ? 'true' : 'false'}`,
      '--overwrite',
    ],
    { timeoutMs: 12_000 },
  ).catch(() => {});
  if (cluster.exposureType !== 'Closed') {
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'annotate',
        'service',
        cluster.s3ServiceName,
        `${K3G_PAUSED_ANNOTATION}=${paused ? 'true' : 'false'}`,
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    ).catch(() => {});
  }
  tracker.set(1, 'ok', `Estado actualizado (${paused ? 'Paused' : 'Active'})`);

  tracker.set(2, 'running', paused ? 'Esperando detención...' : 'Esperando arranque...');
  if (!paused) {
    for (const member of cluster.members) {
      await waitForMemberPodReady({
        namespace: cluster.namespace,
        stsName: member.statefulSetName,
      });
    }
    tracker.set(2, 'ok', 'Todos los pods volvieron a estado Ready');
  } else {
    tracker.set(2, 'ok', 'Clúster pausado conservando PVCs, configuración y labels');
  }
}

export async function deleteGarageCluster(
  cluster: GarageClusterInfo,
  onProgress?: ProgressCallback,
): Promise<void> {
  const selector = `${K3G_MANAGED_LABEL_KEY}=true,${K3G_CLUSTER_LABEL_KEY}=${cluster.name}`;
  const tracker = makeProgressTracker(
    [
      'Eliminar StatefulSets, Services, ConfigMap y Secret',
      'Eliminar PVCs asociados del clúster',
      'Limpiar idLabel en los nodos/agentes',
      'Limpiar label de uso en el namespace',
    ],
    onProgress,
  );

  tracker.set(0, 'running', `Eliminando workloads de "${cluster.name}"...`);
  await runKubectl(
    [
      '-n',
      cluster.namespace,
      'delete',
      'statefulsets,services,configmaps,secrets',
      '-l',
      selector,
      '--ignore-not-found=true',
    ],
    { timeoutMs: 45_000 },
  );
  tracker.set(0, 'ok', 'StatefulSets, Services, ConfigMap y Secret eliminados');

  tracker.set(1, 'running', 'Eliminando PVCs de metadata y datos...');
  await runKubectl(
    [
      '-n',
      cluster.namespace,
      'delete',
      'pvc',
      '-l',
      selector,
      '--ignore-not-found=true',
    ],
    { timeoutMs: 45_000 },
  );
  tracker.set(1, 'ok', 'PVCs eliminados');

  tracker.set(2, 'running', `Retirando tsure.io/k3g-${cluster.labelId} de nodos...`);
  const nodes = await listNodes();
  const nodesWithLabel = nodes.filter((n) =>
    n.k3gClusterIds.includes(cluster.labelId),
  );
  for (const node of nodesWithLabel) {
    await unlabelNodeForCluster(node.name, cluster.labelId).catch(() => {});
  }
  tracker.set(
    2,
    'ok',
    nodesWithLabel.length > 0
      ? `Label retirado de: ${nodesWithLabel.map((n) => n.name).join(', ')}`
      : 'Sin labels residuales en nodos',
  );

  tracker.set(3, 'running', `Limpiando label de uso en namespace "${cluster.namespace}"...`);
  if (cluster.labelId && cluster.labelId !== '-') {
    await unlabelNamespaceForCluster(cluster.namespace, cluster.labelId).catch(
      () => {},
    );
  }
  tracker.set(3, 'ok', 'Limpieza completa finalizada');
}
