import assert from 'node:assert/strict';
import test from 'node:test';
import type { NamespaceMeta, NodeAgentInfo } from '../src/types/k8s.js';
import {
  buildMemberStsName,
  buildMemberZoneName,
  buildNamespaceLabelKey,
  buildNodeLabelKey,
  buildS3ServiceName,
  computeAgentEligibility,
  extractK3gClusterIdFromLabelKey,
  generateClusterId,
  getSelectableNamespaces,
  toGarageCapacity,
  validateBucketName,
  validateClusterId,
  validateClusterName,
  validateKeyName,
  validateStorageSize,
} from '../src/utils/validation.js';

function makeNs(
  name: string,
  opts: Partial<NamespaceMeta> = {},
): NamespaceMeta {
  const isSystem = [
    'kube-system',
    'kube-public',
    'kube-node-lease',
    'cnpg-system',
  ].includes(name);
  const isDefault = name === 'default';
  return {
    name,
    phase: 'Active',
    isSystem,
    isDefault,
    isProtected: isSystem || isDefault,
    isManaged: false,
    description: '',
    nodeSelector: null,
    nodeSelectorSource: null,
    labels: {},
    toolLabels: [],
    k3gIds: [],
    ...opts,
  };
}

function makeNode(
  name: string,
  opts: Partial<NodeAgentInfo> = {},
): NodeAgentInfo {
  return {
    name,
    roles: ['agent'],
    isControlPlane: false,
    ready: true,
    unschedulable: false,
    status: 'Ready',
    version: 'v1.31.0+k3s1',
    internalIp: '10.0.0.2',
    osImage: 'Ubuntu',
    labels: { 'kubernetes.io/hostname': name },
    k3gClusterIds: [],
    ...opts,
  };
}

test('getSelectableNamespaces excluye namespaces de sistema y permite default al final', () => {
  const list = [
    makeNs('kube-system'),
    makeNs('kube-public'),
    makeNs('cnpg-system'),
    makeNs('default'),
    makeNs('custom-ns'),
    makeNs('app-prod', { isManaged: true }),
    makeNs('terminating-ns', { phase: 'Terminating', isManaged: true }),
  ];

  const selectable = getSelectableNamespaces(list);
  assert.deepEqual(
    selectable.map((n) => n.name),
    ['app-prod', 'custom-ns', 'default'],
  );
});

test('validateClusterName rechaza prefijo garage- y nombres inválidos', () => {
  assert.equal(validateClusterName('media').valid, true);
  assert.equal(validateClusterName('garage-media').valid, false);
  assert.equal(validateClusterName('Media_1').valid, false);
  assert.equal(validateClusterName('').valid, false);
});

test('validateBucketName, validateKeyName y validateStorageSize', () => {
  assert.equal(validateBucketName('fotos-app').valid, true);
  assert.equal(validateBucketName('ab').valid, false);
  assert.equal(validateBucketName('bad..bucket').valid, false);

  assert.equal(validateKeyName('app-writer_1').valid, true);
  assert.equal(validateKeyName('bad key').valid, false);

  assert.equal(validateStorageSize('10Gi').valid, true);
  assert.equal(validateStorageSize('512Mi').valid, true);
  assert.equal(validateStorageSize('10GB').valid, false);
  assert.equal(toGarageCapacity('10Gi'), '10G');
  assert.equal(toGarageCapacity('512Mi'), '512M');
});

test('clusterId y builders de labels/recursos siguen el contrato tsure.io/*', () => {
  const id = generateClusterId(['aaaaaa']);
  assert.equal(validateClusterId(id), true);
  assert.equal(buildNodeLabelKey(id), `tsure.io/k3g-${id}`);
  assert.equal(buildNamespaceLabelKey(id), `tsure.io/k3g-${id}`);
  assert.equal(extractK3gClusterIdFromLabelKey(`tsure.io/k3g-${id}`), id);
  assert.equal(extractK3gClusterIdFromLabelKey('tsure.io/k3g-cluster'), null);
  assert.equal(extractK3gClusterIdFromLabelKey('tsure.io/k3g-member'), null);

  assert.equal(buildS3ServiceName('media'), 'garage-media');
  assert.equal(buildMemberStsName('media', 0), 'garage-media-0');
  assert.equal(buildMemberZoneName(1), 'zona-1');
});

test('computeAgentEligibility respeta afinidad de k3access y estado Ready', () => {
  const nodes = [
    makeNode('k3s-server', { isControlPlane: true }),
    makeNode('k3s-agent1'),
    makeNode('k3s-agent2'),
    makeNode('k3s-agent3', { ready: false, status: 'NotReady' }),
  ];

  const result = computeAgentEligibility(
    nodes,
    'kubernetes.io/hostname=k3s-agent1',
  );

  assert.equal(result.length, 3);
  assert.equal(result.find((r) => r.agent.name === 'k3s-agent1')?.eligible, true);
  assert.equal(result.find((r) => r.agent.name === 'k3s-agent2')?.eligible, false);
  assert.equal(result.find((r) => r.agent.name === 'k3s-agent3')?.eligible, false);
});
