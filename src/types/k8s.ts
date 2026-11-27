export type PreFlightStepStatus = 'pending' | 'running' | 'ok' | 'warn' | 'error';

export interface PreFlightStep {
  id: string;
  label: string;
  status: PreFlightStepStatus;
  detail?: string;
  hint?: string;
}

export interface PreFlightResult {
  ok: boolean;
  steps: PreFlightStep[];
  kubectlVersion: string;
  context: string;
  clusterVersion: string;
  nodes: NodeAgentInfo[];
  agents: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  canManageWorkloads: boolean;
  canPatchNodes: boolean;
  canPatchNamespaces: boolean;
}

export interface NodeAgentInfo {
  name: string;
  roles: string[];
  isControlPlane: boolean;
  ready: boolean;
  unschedulable: boolean;
  status: string;
  version: string;
  internalIp: string;
  osImage: string;
  labels: Record<string, string>;
  /** k3g cluster IDs currently assigned to this node via tsure.io/k3g-<id>=true */
  k3gClusterIds: string[];
}

export interface NamespaceMeta {
  name: string;
  phase: string;
  isSystem: boolean;
  isDefault: boolean;
  isProtected: boolean;
  isManaged: boolean;
  description: string;
  nodeSelector: string | null;
  nodeSelectorSource: 'k8s' | 'tsure' | 'k8s+tsure' | null;
  labels: Record<string, string>;
  toolLabels: string[];
  k3gIds: string[];
}

export interface AgentEligibility {
  agent: NodeAgentInfo;
  eligible: boolean;
  matchesNamespace: boolean;
  disabledReason: string | null;
}

export type GarageExposureType = 'Closed' | 'ClusterIP' | 'NodePort';

export interface GaragePodMember {
  /** StatefulSet name, e.g. garage-media-0 */
  statefulSetName: string;
  /** Pod name, e.g. garage-media-0-0 */
  podName: string;
  /** Numeric member index (0, 1, 2, ...) */
  memberIndex: number;
  /** Garage layout zone assigned to this member, e.g. zona-0 */
  zone: string;
  /** Configured target agent hostname (from nodeAffinity / annotation) */
  targetAgent: string;
  /** Actual scheduled node name reported by the Pod (if running) */
  scheduledNode: string | null;
  /** Pod phase: Running, Pending, Paused, etc. */
  phase: string;
  ready: boolean;
  replicas: number;
  readyReplicas: number;
  podIp: string | null;
  /** Garage internal node ID (hex) if resolved */
  garageNodeId?: string;
}

export type GarageClusterHealth =
  | 'Healthy'
  | 'Degraded'
  | 'Starting'
  | 'Paused'
  | 'Pending';

export interface GarageClusterInfo {
  /** Logical cluster name without "garage-" prefix */
  name: string;
  namespace: string;
  /** Unique short 6-char hex ID used for tsure.io/k3g-<id> */
  labelId: string;
  replicationFactor: number;
  desiredReplicas: number;
  readyReplicas: number;
  paused: boolean;
  health: GarageClusterHealth;
  image: string;
  s3Region: string;
  dataSize: string;
  metaSize: string;
  exposureType: GarageExposureType;
  s3ServiceName: string;
  headlessServiceName: string;
  clusterIp: string | null;
  nodePort: number | null;
  /** Primary node InternalIP hosting this cluster */
  nodeIp: string | null;
  /** Internal DNS URL (ClusterIP/NodePort) or null when Closed */
  internalEndpointUrl: string | null;
  /** Equivalent URL using the node IP (with NodePort or 3900), or null when Closed */
  nodeEndpointUrl: string | null;
  /** Resolved primary endpoint URL based on current exposure mode */
  endpointUrl: string;
  /** Agents carrying tsure.io/k3g-<id>=true */
  labeledAgents: string[];
  /** Individual StatefulSet members (1 StatefulSet per Garage node) */
  members: GaragePodMember[];
  createdAt: string;
}

export interface GarageBucketKeyPermission {
  keyId: string;
  keyName: string;
  read: boolean;
  write: boolean;
  owner: boolean;
}

export interface GarageBucketInfo {
  id: string;
  globalAliases: string[];
  localAliases: string[];
  objects: number;
  bytes: number;
  unfinishedUploads: number;
  quotas?: {
    maxSize?: string | null;
    maxObjects?: number | null;
  };
  keys: GarageBucketKeyPermission[];
}

export interface GarageKeyBucketPermission {
  bucketId: string;
  bucketAliases: string[];
  read: boolean;
  write: boolean;
  owner: boolean;
}

export interface GarageKeyInfo {
  id: string;
  name: string;
  secretKey?: string;
  created?: string;
  expiration?: string | null;
  expired?: boolean;
  canCreateBuckets?: boolean;
  buckets: GarageKeyBucketPermission[];
}

export type ProgressStepStatus = 'pending' | 'running' | 'ok' | 'warn' | 'fail';

export interface ProgressStep {
  label: string;
  status: ProgressStepStatus;
  detail?: string;
}

export interface ProgressUpdate {
  steps: ProgressStep[];
  percent: number;
  message: string;
}

export type ProgressCallback = (update: ProgressUpdate) => void;
