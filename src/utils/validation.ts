import { randomBytes } from 'node:crypto';
import type {
  AgentEligibility,
  NamespaceMeta,
  NodeAgentInfo,
} from '../types/k8s.js';

export const TSURE_PREFIX = 'tsure.io/';
export const TSURE_MANAGED_LABEL_KEY = 'tsure.io/managed';

/** Marks every k8s resource owned by k3g */
export const K3G_MANAGED_LABEL_KEY = 'tsure.io/k3g';
export const K3G_CLUSTER_LABEL_KEY = 'tsure.io/k3g-cluster';
export const K3G_CLUSTER_ID_LABEL_KEY = 'tsure.io/k3g-id';
export const K3G_MEMBER_LABEL_KEY = 'tsure.io/k3g-member';

/** Node & namespace label prefix: tsure.io/k3g-<id>=true */
export const K3G_NODE_LABEL_PREFIX = 'tsure.io/k3g-';
export const K3G_NS_LABEL_PREFIX = 'tsure.io/k3g-';

/** Reserved label keys under tsure.io/k3g- that are NOT cluster IDs */
export const K3G_RESERVED_LABEL_KEYS = new Set<string>([
  K3G_CLUSTER_LABEL_KEY,
  K3G_CLUSTER_ID_LABEL_KEY,
  K3G_MEMBER_LABEL_KEY,
]);

/** Annotations used by k3g for metadata & audit */
export const K3G_ID_ANNOTATION = 'tsure.io/k3g-id';
export const K3G_RF_ANNOTATION = 'tsure.io/k3g-rf';
export const K3G_PAUSED_ANNOTATION = 'tsure.io/k3g-paused';
export const K3G_REGION_ANNOTATION = 'tsure.io/k3g-region';
export const K3G_DATA_SIZE_ANNOTATION = 'tsure.io/k3g-data-size';
export const K3G_META_SIZE_ANNOTATION = 'tsure.io/k3g-meta-size';
export const K3G_ZONE_ANNOTATION = 'tsure.io/k3g-zone';
export const K3G_TARGET_AGENT_ANNOTATION = 'tsure.io/k3g-agent';
export const K3G_MEMBER_INDEX_ANNOTATION = 'tsure.io/k3g-member-index';
export const K3G_STORAGE_CLASS_ANNOTATION = 'tsure.io/k3g-storage-class';
export const AGENTS_ANNOTATION = 'tsure.io/agents';
export const DESCRIPTION_ANNOTATION = 'tsure.io/description';

/** Read-only namespace affinity annotations managed by k3access */
export const K8S_NODE_SELECTOR_ANNOTATION =
  'scheduler.alpha.kubernetes.io/node-selector';
export const TSURE_NODE_SELECTOR_ANNOTATION = 'tsure.io/node-selector';

/** Garage defaults */
export const GARAGE_RESOURCE_PREFIX = 'garage-';
export const DEFAULT_GARAGE_IMAGE = 'dxflrs/garage:v2.1.0';
export const DEFAULT_S3_REGION = 'garage';
export const DEFAULT_S3_PORT = 3900;
export const DEFAULT_RPC_PORT = 3901;
export const DEFAULT_ADMIN_PORT = 3903;
export const DEFAULT_DATA_SIZE = '10Gi';
export const DEFAULT_META_SIZE = '1Gi';
export const DEFAULT_STORAGE_CLASS = 'local-path';

export const SYSTEM_NAMESPACES = new Set<string>([
  'kube-system',
  'kube-public',
  'kube-node-lease',
  'cnpg-system',
]);

export const PROTECTED_NAMESPACES = new Set<string>([
  'default',
  ...SYSTEM_NAMESPACES,
]);

const DNS_1123_REGEX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const BUCKET_NAME_REGEX = /^[a-z0-9]([a-z0-9.-]{1,61}[a-z0-9])?$/;
const KEY_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const STORAGE_SIZE_REGEX = /^[1-9][0-9]*(Mi|Gi|Ti)$/;
const CLUSTER_ID_REGEX = /^[a-f0-9]{6,8}$/;
const LABEL_KEY_PREFIX_REGEX =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const LABEL_NAME_REGEX = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
const LABEL_VALUE_REGEX = /^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$/;

/** Max logical cluster name length so "garage-<name>-headless" / "garage-<name>-99-0" stay <= 63 chars */
export const MAX_CLUSTER_NAME_LENGTH = 40;

export function isSystemNamespace(name: string): boolean {
  return SYSTEM_NAMESPACES.has(name);
}

export function isDefaultNamespace(name: string): boolean {
  return name === 'default';
}

export function isProtectedNamespace(name: string): boolean {
  return PROTECTED_NAMESPACES.has(name);
}

/**
 * Returns Active namespaces eligible to host Garage clusters:
 * k3access-managed namespaces first, then other non-system user namespaces,
 * and finally "default". System namespaces are excluded.
 */
export function getSelectableNamespaces(
  namespaces: NamespaceMeta[],
): NamespaceMeta[] {
  return namespaces
    .filter((ns) => !ns.isSystem && ns.phase === 'Active')
    .sort((a, b) => {
      const rank = (ns: NamespaceMeta) =>
        ns.isManaged ? 0 : ns.isDefault ? 2 : 1;
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
}

export function generateClusterId(existingIds: Iterable<string> = []): string {
  const taken = new Set(existingIds);
  for (let i = 0; i < 64; i += 1) {
    const candidate = randomBytes(3).toString('hex');
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return randomBytes(4).toString('hex');
}

export function validateClusterId(id: string): boolean {
  return CLUSTER_ID_REGEX.test(id);
}

export function buildNodeLabelKey(clusterId: string): string {
  return `${K3G_NODE_LABEL_PREFIX}${clusterId}`;
}

export function buildNamespaceLabelKey(clusterId: string): string {
  return `${K3G_NS_LABEL_PREFIX}${clusterId}`;
}

export function extractK3gClusterIdFromLabelKey(key: string): string | null {
  if (!key.startsWith(K3G_NODE_LABEL_PREFIX)) return null;
  if (K3G_RESERVED_LABEL_KEYS.has(key)) return null;
  const suffix = key.slice(K3G_NODE_LABEL_PREFIX.length);
  return validateClusterId(suffix) ? suffix : null;
}

export function buildS3ServiceName(clusterName: string): string {
  return `${GARAGE_RESOURCE_PREFIX}${clusterName.trim()}`;
}

export function buildHeadlessServiceName(clusterName: string): string {
  return `${GARAGE_RESOURCE_PREFIX}${clusterName.trim()}-headless`;
}

export function buildConfigMapName(clusterName: string): string {
  return `${GARAGE_RESOURCE_PREFIX}${clusterName.trim()}-config`;
}

export function buildSecretName(clusterName: string): string {
  return `${GARAGE_RESOURCE_PREFIX}${clusterName.trim()}-rpc`;
}

export function buildMemberStsName(
  clusterName: string,
  memberIndex: number,
): string {
  return `${GARAGE_RESOURCE_PREFIX}${clusterName.trim()}-${memberIndex}`;
}

export function buildMemberZoneName(memberIndex: number): string {
  return `zona-${memberIndex}`;
}

export function validateDns1123Name(
  name: string,
  fieldLabel = 'nombre',
  maxLength = 63,
): { valid: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: `El ${fieldLabel} es obligatorio.` };
  }
  if (trimmed.length > maxLength) {
    return {
      valid: false,
      error: `Máximo ${maxLength} caracteres según la norma DNS-1123.`,
    };
  }
  if (!DNS_1123_REGEX.test(trimmed)) {
    return {
      valid: false,
      error:
        'Solo minúsculas (a-z), números (0-9) y guiones medios; debe iniciar y terminar en alfanumérico.',
    };
  }
  return { valid: true };
}

export function validateClusterName(name: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = name.trim();
  if (trimmed.startsWith(GARAGE_RESOURCE_PREFIX)) {
    return {
      valid: false,
      error: 'No incluyas el prefijo "garage-"; se añade automáticamente.',
    };
  }
  return validateDns1123Name(
    trimmed,
    'nombre del clúster',
    MAX_CLUSTER_NAME_LENGTH,
  );
}

export function validateBucketName(name: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'El nombre del bucket es obligatorio.' };
  }
  if (trimmed.length < 3 || trimmed.length > 63) {
    return {
      valid: false,
      error: 'El nombre del bucket debe tener entre 3 y 63 caracteres.',
    };
  }
  if (!BUCKET_NAME_REGEX.test(trimmed) || trimmed.includes('..')) {
    return {
      valid: false,
      error:
        'Solo minúsculas (a-z), números (0-9), guiones y puntos (sin puntos seguidos).',
    };
  }
  return { valid: true };
}

export function validateKeyName(name: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'El nombre de la clave es obligatorio.' };
  }
  if (!KEY_NAME_REGEX.test(trimmed)) {
    return {
      valid: false,
      error:
        'Usa letras, números, puntos, guiones o guiones bajos (máx. 63 caracteres).',
    };
  }
  return { valid: true };
}

export function validateStorageSize(size: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = size.trim();
  if (!STORAGE_SIZE_REGEX.test(trimmed)) {
    return {
      valid: false,
      error: 'Usa formato Kubernetes válido, por ejemplo: 512Mi, 1Gi, 10Gi.',
    };
  }
  return { valid: true };
}

export interface NodeSelectorPair {
  key: string;
  value: string;
}

function isValidLabelKey(key: string): boolean {
  const parts = key.split('/');
  if (parts.length > 2) return false;
  if (parts.length === 1) {
    const name = parts[0] ?? '';
    return name.length > 0 && name.length <= 63 && LABEL_NAME_REGEX.test(name);
  }
  const [prefix, name] = parts;
  if (!prefix || !name) return false;
  if (prefix.length > 253 || name.length > 63) return false;
  return LABEL_KEY_PREFIX_REGEX.test(prefix) && LABEL_NAME_REGEX.test(name);
}

export function parseNodeSelector(raw: string | null | undefined): {
  valid: boolean;
  normalized: string | null;
  pairs: NodeSelectorPair[];
  error?: string;
} {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { valid: true, normalized: null, pairs: [] };
  }

  const segments = trimmed.split(',').map((s) => s.trim());
  const pairs: NodeSelectorPair[] = [];
  const seenKeys = new Set<string>();

  for (const segment of segments) {
    if (!segment) {
      return {
        valid: false,
        normalized: null,
        pairs: [],
        error: 'Selector vacío entre comas.',
      };
    }

    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      return {
        valid: false,
        normalized: null,
        pairs: [],
        error: `Formato inválido "${segment}". Debe ser clave=valor.`,
      };
    }

    const key = segment.slice(0, eqIndex).trim();
    const value = segment.slice(eqIndex + 1).trim();

    if (!isValidLabelKey(key)) {
      return {
        valid: false,
        normalized: null,
        pairs: [],
        error: `Clave de selector inválida: "${key}".`,
      };
    }

    if (value.length > 63 || !LABEL_VALUE_REGEX.test(value)) {
      return {
        valid: false,
        normalized: null,
        pairs: [],
        error: `Valor de selector inválido: "${value}".`,
      };
    }

    if (seenKeys.has(key)) {
      return {
        valid: false,
        normalized: null,
        pairs: [],
        error: `Clave duplicada en selector: "${key}".`,
      };
    }

    seenKeys.add(key);
    pairs.push({ key, value });
  }

  const normalized = pairs.map((p) => `${p.key}=${p.value}`).join(',');
  return { valid: true, normalized, pairs };
}

export function matchNodesForSelector(
  selector: string | null | undefined,
  nodes: NodeAgentInfo[],
): NodeAgentInfo[] {
  if (!selector) {
    return nodes;
  }
  const parsed = parseNodeSelector(selector);
  if (!parsed.valid || parsed.pairs.length === 0) {
    return [];
  }
  return nodes.filter((node) =>
    parsed.pairs.every(({ key, value }) => node.labels[key] === value),
  );
}

export function formatNodeSelectorDisplay(
  selector: string | null | undefined,
): string {
  if (!selector) {
    return 'Cualquiera';
  }
  const parsed = parseNodeSelector(selector);
  if (!parsed.valid || parsed.pairs.length === 0) {
    return selector;
  }
  if (parsed.pairs.length === 1) {
    const pair = parsed.pairs[0]!;
    if (pair.key === 'kubernetes.io/hostname') {
      return pair.value;
    }
    if (pair.key.startsWith('node-role.kubernetes.io/')) {
      const role = pair.key.slice('node-role.kubernetes.io/'.length);
      return `rol:${role}`;
    }
  }
  return selector;
}

/**
 * Evaluates which worker agents (excluding control-plane by default, unless includeControlPlane is true)
 * are eligible for a Garage cluster given the namespace's read-only node-selector affinity.
 */
export function computeAgentEligibility(
  nodes: NodeAgentInfo[],
  namespaceSelector: string | null | undefined,
  options: { includeControlPlane?: boolean } = {},
): AgentEligibility[] {
  const candidates = options.includeControlPlane
    ? nodes
    : nodes.filter((n) => !n.isControlPlane);
  const matchedSet = new Set(
    matchNodesForSelector(namespaceSelector, candidates).map((a) => a.name),
  );
  const selectorDisplay = formatNodeSelectorDisplay(namespaceSelector);

  return candidates.map((agent) => {
    const matchesNamespace = matchedSet.has(agent.name);
    if (!agent.ready) {
      return {
        agent,
        eligible: false,
        matchesNamespace,
        disabledReason: 'Agente NotReady',
      };
    }
    if (agent.unschedulable) {
      return {
        agent,
        eligible: false,
        matchesNamespace,
        disabledReason: 'SchedulingDisabled (cordon)',
      };
    }
    if (!matchesNamespace) {
      return {
        agent,
        eligible: false,
        matchesNamespace: false,
        disabledReason: `Incompatible con afinidad del namespace (${selectorDisplay})`,
      };
    }
    return {
      agent,
      eligible: true,
      matchesNamespace: true,
      disabledReason: null,
    };
  });
}

/** Convert Kubernetes storage size (e.g. "10Gi") to Garage layout capacity string (e.g. "10G") */
export function toGarageCapacity(k8sSize: string): string {
  const trimmed = k8sSize.trim();
  const match = trimmed.match(/^([1-9][0-9]*)(Mi|Gi|Ti)$/);
  if (!match) return '10G';
  const amount = match[1]!;
  const unit = match[2]!;
  if (unit === 'Mi') return `${amount}M`;
  if (unit === 'Ti') return `${amount}T`;
  return `${amount}G`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}
