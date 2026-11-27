import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  createKey,
  deleteKey,
  exportClusterEnvFile,
  listBuckets,
  listKeys,
  setClusterExposureType,
  updateBucketKeyPermissions,
} from '../services/access.js';
import { copyToClipboard } from '../services/clipboard.js';
import type {
  GarageBucketInfo,
  GarageClusterInfo,
  GarageExposureType,
  GarageKeyInfo,
} from '../types/k8s.js';
import { validateKeyName } from '../utils/validation.js';

export interface AccessModalProps {
  cluster: GarageClusterInfo;
  onRefreshCluster: () => Promise<void>;
  onClose: () => void;
}

type Section = 'menu' | 'keys' | 'exposure';

function maskSecret(val: string): string {
  if (!val) return '(vacío)';
  return '•'.repeat(Math.min(val.length, 28));
}

const EXPOSURE_ORDER: readonly GarageExposureType[] = [
  'Closed',
  'ClusterIP',
  'NodePort',
] as const;

function formatExposureBadge(mode: GarageExposureType): string {
  if (mode === 'Closed') return '[Closed - Sin acceso fijo]';
  if (mode === 'NodePort') return '[NodePort - Local]';
  return '[Privado - ClusterIP]';
}

export const AccessModal: React.FC<AccessModalProps> = ({
  cluster,
  onRefreshCluster,
  onClose,
}) => {
  const [section, setSection] = useState<Section>('menu');
  const [menuCursor, setMenuCursor] = useState(0);

  const [keys, setKeys] = useState<GarageKeyInfo[]>([]);
  const [buckets, setBuckets] = useState<GarageBucketInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  // Unified Keys + Permissions sub-view
  const [keyCursor, setKeyCursor] = useState(0);
  const [creatingKey, setCreatingKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<GarageKeyInfo | null>(
    null,
  );
  const [editingKeyPermsId, setEditingKeyPermsId] = useState<string | null>(
    null,
  );
  const [permBucketCursor, setPermBucketCursor] = useState(0);
  const [draftBucketPerms, setDraftBucketPerms] = useState<
    Record<string, { read: boolean; write: boolean; owner: boolean }>
  >({});

  // Exposure sub-view
  const [exposureCursor, setExposureCursor] = useState(0);
  const [envBucketIdx, setEnvBucketIdx] = useState(0);
  const [connectingBucketId, setConnectingBucketId] = useState<string | null>(
    null,
  );
  const [connectKeyIdx, setConnectKeyIdx] = useState(0);
  const [connectFieldCursor, setConnectFieldCursor] = useState(0);
  const [localExposureType, setLocalExposureType] =
    useState<GarageExposureType>(cluster.exposureType);
  const [draftExposureType, setDraftExposureType] =
    useState<GarageExposureType>(cluster.exposureType);
  const [localNodePort, setLocalNodePort] = useState<number | null>(
    cluster.nodePort,
  );

  useEffect(() => {
    setLocalExposureType(cluster.exposureType);
    setDraftExposureType(cluster.exposureType);
    setLocalNodePort(cluster.nodePort);
  }, [cluster.exposureType, cluster.nodePort]);

  const dnsUrl =
    localExposureType === 'Closed'
      ? null
      : cluster.internalEndpointUrl ??
        `http://${cluster.s3ServiceName}.${cluster.namespace}.svc.cluster.local:3900`;

  const nodeIpUrl =
    localExposureType === 'Closed'
      ? null
      : localExposureType === 'NodePort'
        ? `http://${cluster.nodeIp ?? '<IP-NODO>'}:${localNodePort ?? cluster.nodePort ?? '?'}`
        : cluster.nodeIp
          ? `http://${cluster.nodeIp}:3900`
          : cluster.clusterIp
            ? `http://${cluster.clusterIp}:3900`
            : null;

  const primaryUrl =
    localExposureType === 'Closed'
      ? ''
      : localExposureType === 'NodePort'
        ? (nodeIpUrl ?? '')
        : (dnsUrl ?? '');

  const loadAccessData = useCallback(async () => {
    if (cluster.paused) {
      setFeedback({
        type: 'info',
        text: 'Clúster pausado: puedes ver/cambiar exposición, pero reanúdalo para gestionar keys/buckets.',
      });
      return;
    }
    setLoading(true);
    try {
      const [fetchedKeys, fetchedBuckets] = await Promise.all([
        listKeys(cluster, { includeSecrets: true }),
        listBuckets(cluster),
      ]);
      setKeys(fetchedKeys);
      setBuckets(fetchedBuckets);
      setKeyCursor((c) =>
        fetchedKeys.length === 0 ? 0 : Math.min(c, fetchedKeys.length - 1),
      );
      setPermBucketCursor((c) =>
        fetchedBuckets.length === 0 ? 0 : Math.min(c, fetchedBuckets.length - 1),
      );
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, [cluster]);

  useEffect(() => {
    void loadAccessData();
  }, [loadAccessData]);

  const getAuthorizedKeysForBucket = useCallback(
    (bucket: GarageBucketInfo) => {
      const result: Array<{
        key: GarageKeyInfo;
        read: boolean;
        write: boolean;
        owner: boolean;
      }> = [];
      const seen = new Set<string>();

      for (const bk of bucket.keys) {
        if (!bk.read && !bk.write && !bk.owner) continue;
        const matched = keys.find(
          (item) =>
            item.id === bk.keyId ||
            item.id.startsWith(bk.keyId) ||
            bk.keyId.startsWith(item.id),
        );
        const keyObj: GarageKeyInfo = matched ?? {
          id: bk.keyId,
          name: bk.keyName,
          buckets: [],
        };
        if (seen.has(keyObj.id)) continue;
        seen.add(keyObj.id);
        result.push({
          key: keyObj,
          read: bk.read,
          write: bk.write,
          owner: bk.owner,
        });
      }

      for (const k of keys) {
        if (seen.has(k.id)) continue;
        const kb = k.buckets.find(
          (entry) =>
            (entry.read || entry.write || entry.owner) &&
            (entry.bucketId === bucket.id ||
              bucket.id.startsWith(entry.bucketId) ||
              entry.bucketId.startsWith(bucket.id)),
        );
        if (kb) {
          seen.add(k.id);
          result.push({
            key: k,
            read: kb.read,
            write: kb.write,
            owner: kb.owner,
          });
        }
      }

      return result;
    },
    [keys],
  );

  // Unified navigable rows for the Exposure view:
  // Row 0: Tipo (Closed / Privado-ClusterIP / NodePort-Local) + namespace
  // Row 1: URL Service (DNS)
  // Row 2: URL equivalente con IP del nodo
  // Row 3: Exportar .env en directorio actual
  // Next rows (Credenciales section): Buckets list (Enter opens connection details modal)
  const exposureRows = useMemo(() => {
    const rows: Array<
      | { kind: 'type' }
      | { kind: 'dns-url' }
      | { kind: 'node-url' }
      | { kind: 'env' }
      | {
          kind: 'bucket-cred';
          bucketId: string;
          bucketName: string;
          authorizedCount: number;
          keysSummary: string;
        }
    > = [
      { kind: 'type' },
      { kind: 'dns-url' },
      { kind: 'node-url' },
      { kind: 'env' },
    ];

    for (const b of buckets) {
      const alias = b.globalAliases[0] ?? b.id.slice(0, 14);
      const authKeys = getAuthorizedKeysForBucket(b);
      const keysSummary =
        authKeys.length > 0
          ? authKeys
              .map((ak) => {
                const flags = `${ak.read ? 'R' : ''}${ak.write ? 'W' : ''}${ak.owner ? 'O' : ''}`;
                return `${ak.key.name} (${flags || '-'})`;
              })
              .join(', ')
          : 'Sin claves autorizadas';
      rows.push({
        kind: 'bucket-cred',
        bucketId: b.id,
        bucketName: alias,
        authorizedCount: authKeys.length,
        keysSummary,
      });
    }

    return rows;
  }, [buckets, getAuthorizedKeysForBucket]);

  const connectingBucket = useMemo(
    () =>
      connectingBucketId
        ? (buckets.find((b) => b.id === connectingBucketId) ?? null)
        : null,
    [buckets, connectingBucketId],
  );

  const connectingAuthKeys = useMemo(
    () =>
      connectingBucket ? getAuthorizedKeysForBucket(connectingBucket) : [],
    [connectingBucket, getAuthorizedKeysForBucket],
  );

  const safeConnectKeyIdx =
    connectingAuthKeys.length === 0
      ? 0
      : Math.min(connectKeyIdx, connectingAuthKeys.length - 1);
  const selectedConnectAuthKey = connectingAuthKeys[safeConnectKeyIdx] ?? null;

  const connectRows = useMemo(() => {
    if (!connectingBucket) return [];
    const bucketAlias =
      connectingBucket.globalAliases[0] ?? connectingBucket.id.slice(0, 14);

    const rows: Array<
      | { kind: 'key-picker' }
      | {
          kind: 'field';
          label: string;
          value: string | null;
          hint?: string;
          color?: 'green' | 'yellow' | 'cyan' | 'white';
          extra?: string;
        }
      | {
          kind: 'secret';
          label: string;
          value: string;
          extra?: string;
        }
      | { kind: 'export-env'; bucketName: string }
    > = [];

    if (connectingAuthKeys.length > 1) {
      rows.push({ kind: 'key-picker' });
    }

    if (localExposureType === 'Closed') {
      rows.push({
        kind: 'field',
        label: 'Endpoint (URL base)',
        value: null,
        hint: 'Sin acceso fijo (modo Closed — cambia el tipo a Privado o NodePort)',
      });
    } else if (localExposureType === 'NodePort') {
      rows.push({
        kind: 'field',
        label: 'Endpoint (IP / Local)',
        value: nodeIpUrl,
        color: 'yellow',
      });
      if (dnsUrl) {
        rows.push({
          kind: 'field',
          label: 'Endpoint (DNS interno)',
          value: dnsUrl,
          color: 'green',
        });
      }
    } else {
      rows.push({
        kind: 'field',
        label: 'Endpoint (DNS interno)',
        value: dnsUrl,
        color: 'green',
      });
      if (nodeIpUrl) {
        rows.push({
          kind: 'field',
          label: 'Endpoint (IP del nodo)',
          value: nodeIpUrl,
          color: 'cyan',
        });
      }
    }

    rows.push({
      kind: 'field',
      label: 'Bucket',
      value: bucketAlias,
      color: 'green',
    });
    rows.push({
      kind: 'field',
      label: 'Región (S3_REGION)',
      value: cluster.s3Region,
      color: 'white',
    });
    rows.push({
      kind: 'field',
      label: 'Force Path Style',
      value: 'true',
      color: 'white',
    });

    if (selectedConnectAuthKey) {
      const permsFlags = `${selectedConnectAuthKey.read ? 'R' : ''}${selectedConnectAuthKey.write ? 'W' : ''}${selectedConnectAuthKey.owner ? 'O' : ''}`;
      rows.push({
        kind: 'field',
        label: 'Access Key ID',
        value: selectedConnectAuthKey.key.id,
        color: 'cyan',
        extra: `${selectedConnectAuthKey.key.name} · ${permsFlags || '-'}`,
      });
      rows.push({
        kind: 'secret',
        label: 'Secret Access Key',
        value: selectedConnectAuthKey.key.secretKey ?? '',
        extra: selectedConnectAuthKey.key.name,
      });
    }

    rows.push({ kind: 'export-env', bucketName: bucketAlias });

    return rows;
  }, [
    connectingBucket,
    connectingAuthKeys.length,
    localExposureType,
    nodeIpUrl,
    dnsUrl,
    cluster.s3Region,
    selectedConnectAuthKey,
  ]);

  const shiftDraftExposure = (direction: 1 | -1) => {
    setDraftExposureType((prev) => {
      const idx = EXPOSURE_ORDER.indexOf(prev);
      const nextIdx =
        (idx + direction + EXPOSURE_ORDER.length) % EXPOSURE_ORDER.length;
      return EXPOSURE_ORDER[nextIdx]!;
    });
    setFeedback(null);
  };

  const handleApplyExposure = async (targetType: GarageExposureType) => {
    if (targetType === localExposureType) {
      setFeedback({
        type: 'info',
        text: `El clúster ya tiene aplicada la exposición ${formatExposureBadge(targetType)}.`,
      });
      return;
    }

    setBusy(true);
    setFeedback({
      type: 'info',
      text: `Aplicando exposición ${formatExposureBadge(targetType)}...`,
    });
    try {
      const updated = await setClusterExposureType(cluster, targetType);
      setLocalExposureType(updated.exposureType);
      setDraftExposureType(updated.exposureType);
      setLocalNodePort(updated.nodePort);
      await onRefreshCluster();
      setFeedback({
        type: 'success',
        text:
          updated.exposureType === 'Closed'
            ? 'Exposición cerrada (Closed): Service S3 fijo eliminado.'
            : updated.exposureType === 'NodePort'
              ? `Exposición aplicada: NodePort (Local, puerto ${updated.nodePort ?? '?'})`
              : `Exposición aplicada: ClusterIP (Privado en namespace ${cluster.namespace})`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleExportEnv = async (override?: {
    bucketName?: string | null;
    key?: GarageKeyInfo | null;
  }) => {
    setBusy(true);
    try {
      const chosenBucketObj = buckets[envBucketIdx] ?? buckets[0] ?? null;
      const chosenBucket =
        override?.bucketName !== undefined
          ? override.bucketName
          : (chosenBucketObj?.globalAliases[0] ?? null);
      const defaultBucketAuthKey = chosenBucketObj
        ? (getAuthorizedKeysForBucket(chosenBucketObj)[0]?.key ?? null)
        : null;
      const chosenKey =
        override?.key !== undefined
          ? override.key
          : (defaultBucketAuthKey ?? keys[0] ?? null);
      const res = await exportClusterEnvFile({
        cluster: {
          ...cluster,
          exposureType: localExposureType,
          nodePort: localNodePort,
          internalEndpointUrl: dnsUrl,
          nodeEndpointUrl: nodeIpUrl,
          endpointUrl: primaryUrl,
        },
        key: chosenKey,
        bucketName: chosenBucket,
      });
      setFeedback({
        type: 'success',
        text: `Archivo .env guardado en: ${res.filePath}${chosenBucket ? ` (bucket: ${chosenBucket}${chosenKey ? ` · clave: ${chosenKey.name}` : ''})` : ''}`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyText = async (label: string, value: string) => {
    const res = await copyToClipboard(value);
    if (res.ok) {
      setFeedback({
        type: 'success',
        text: `${label} copiado al portapapeles (${res.method}).`,
      });
    } else {
      setFeedback({
        type: 'error',
        text: res.error ?? 'No se pudo copiar al portapapeles.',
      });
    }
  };

  const getSavedKeyBucketPerm = (
    keyInfo: GarageKeyInfo,
    bucket: GarageBucketInfo,
  ): { read: boolean; write: boolean; owner: boolean } => {
    const existing = keyInfo.buckets.find(
      (b) =>
        b.bucketId === bucket.id ||
        bucket.id.startsWith(b.bucketId) ||
        b.bucketId.startsWith(bucket.id),
    );
    return {
      read: existing?.read ?? false,
      write: existing?.write ?? false,
      owner: existing?.owner ?? false,
    };
  };

  const getEffectiveKeyBucketPerm = (
    keyInfo: GarageKeyInfo,
    bucket: GarageBucketInfo,
  ): { read: boolean; write: boolean; owner: boolean } => {
    return draftBucketPerms[bucket.id] ?? getSavedKeyBucketPerm(keyInfo, bucket);
  };

  const toggleDraftKeyBucketPerm = (
    keyInfo: GarageKeyInfo,
    bucket: GarageBucketInfo,
    field: 'read' | 'write' | 'owner',
  ) => {
    const cur = getEffectiveKeyBucketPerm(keyInfo, bucket);
    setDraftBucketPerms((prev) => ({
      ...prev,
      [bucket.id]: { ...cur, [field]: !cur[field] },
    }));
    setFeedback(null);
  };

  const applyDraftKeyBucketPerms = async (keyInfo: GarageKeyInfo) => {
    const changed = Object.entries(draftBucketPerms)
      .map(([bucketId, draft]) => {
        const bucket = buckets.find((b) => b.id === bucketId);
        if (!bucket) return null;
        const saved = getSavedKeyBucketPerm(keyInfo, bucket);
        if (
          draft.read === saved.read &&
          draft.write === saved.write &&
          draft.owner === saved.owner
        ) {
          return null;
        }
        return { bucket, draft };
      })
      .filter((x): x is { bucket: GarageBucketInfo; draft: { read: boolean; write: boolean; owner: boolean } } => x !== null);

    if (changed.length === 0) {
      setFeedback({
        type: 'info',
        text: 'No hay cambios pendientes. Usa (r), (w) o (o) para modificar y Enter para aplicar.',
      });
      return;
    }

    setBusy(true);
    setFeedback({
      type: 'info',
      text: `Aplicando permisos de "${keyInfo.name}"...`,
    });
    try {
      for (const { bucket, draft } of changed) {
        await updateBucketKeyPermissions(cluster, {
          bucketNameOrId: bucket.globalAliases[0] ?? bucket.id,
          keyId: keyInfo.id,
          ...draft,
        });
      }
      setDraftBucketPerms({});
      await loadAccessData();
      setFeedback({
        type: 'success',
        text: `Permisos de "${keyInfo.name}" aplicados en ${changed.length} bucket(s).`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  useInput((input, key) => {
    if (busy) return;

    if (section === 'menu') {
      if (key.escape || input === 'q' || input === 'Q') {
        onClose();
        return;
      }
      if (key.upArrow || input === 'k') {
        setMenuCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setMenuCursor((c) => Math.min(1, c + 1));
      } else if (key.return) {
        setFeedback(null);
        if (menuCursor === 0) {
          setEditingKeyPermsId(null);
          setDraftBucketPerms({});
          setSection('keys');
        } else {
          setExposureCursor(0);
          setConnectingBucketId(null);
          setSection('exposure');
        }
      }
      return;
    }

    if (section === 'keys') {
      // Sub-view: editing bucket permissions for the selected key
      if (editingKeyPermsId) {
        const activeKey = keys.find((k) => k.id === editingKeyPermsId) ?? null;
        if (key.escape) {
          setEditingKeyPermsId(null);
          setDraftBucketPerms({});
          setFeedback(null);
          return;
        }
        if (key.upArrow || input === 'k') {
          setPermBucketCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow || input === 'j') {
          setPermBucketCursor((c) =>
            Math.min(Math.max(0, buckets.length - 1), c + 1),
          );
          return;
        }
        if (key.return && activeKey) {
          void applyDraftKeyBucketPerms(activeKey);
          return;
        }
        const activeBucket = buckets[permBucketCursor];
        if (activeKey && activeBucket) {
          const lower = input.toLowerCase();
          if (lower === 'r' || input === '1') {
            toggleDraftKeyBucketPerm(activeKey, activeBucket, 'read');
          } else if (lower === 'w' || input === '2') {
            toggleDraftKeyBucketPerm(activeKey, activeBucket, 'write');
          } else if (lower === 'o' || input === '3') {
            toggleDraftKeyBucketPerm(activeKey, activeBucket, 'owner');
          }
        }
        return;
      }

      if (creatingKey) {
        if (key.escape) {
          setCreatingKey(false);
          setNewKeyName('');
          return;
        }
        if (key.return) {
          const check = validateKeyName(newKeyName);
          if (!check.valid) {
            setFeedback({ type: 'error', text: check.error ?? 'Nombre inválido.' });
            return;
          }
          setBusy(true);
          createKey(cluster, newKeyName.trim())
            .then(async (created) => {
              setCreatingKey(false);
              setNewKeyName('');
              await loadAccessData();
              setFeedback({
                type: 'success',
                text: `Clave "${created.name}" creada. Pulsa Enter sobre ella para asignarle buckets.`,
              });
            })
            .catch((err) => {
              setFeedback({
                type: 'error',
                text: err instanceof Error ? err.message : String(err),
              });
            })
            .finally(() => setBusy(false));
          return;
        }
        if (key.backspace || key.delete) {
          setNewKeyName((prev) => prev.slice(0, -1));
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1) {
          setNewKeyName((prev) => prev + input);
        }
        return;
      }

      if (confirmDeleteKey) {
        if (key.escape || input.toLowerCase() === 'n') {
          setConfirmDeleteKey(null);
          return;
        }
        if (key.return || input.toLowerCase() === 's' || input.toLowerCase() === 'y') {
          const target = confirmDeleteKey;
          setConfirmDeleteKey(null);
          setBusy(true);
          deleteKey(cluster, target.id)
            .then(async () => {
              await loadAccessData();
              setFeedback({
                type: 'success',
                text: `Clave "${target.name}" eliminada.`,
              });
            })
            .catch((err) => {
              setFeedback({
                type: 'error',
                text: err instanceof Error ? err.message : String(err),
              });
            })
            .finally(() => setBusy(false));
        }
        return;
      }

      if (key.escape) {
        setSection('menu');
        return;
      }
      if (key.upArrow || input === 'k') {
        setKeyCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setKeyCursor((c) => Math.min(Math.max(0, keys.length - 1), c + 1));
      } else if (key.return) {
        const selected = keys[keyCursor];
        if (selected) {
          setEditingKeyPermsId(selected.id);
          setDraftBucketPerms({});
          setPermBucketCursor(0);
          setFeedback(null);
        }
      } else if (input.toLowerCase() === 'n') {
        setCreatingKey(true);
        setNewKeyName('');
        setFeedback(null);
      } else if (input.toLowerCase() === 'x') {
        const selected = keys[keyCursor];
        if (selected) setConfirmDeleteKey(selected);
      } else if (input.toLowerCase() === 'u') {
        void loadAccessData();
      }
      return;
    }

    if (section === 'exposure') {
      // Sub-modal: connection details in list mode for the selected bucket
      if (connectingBucket) {
        if (key.escape) {
          setConnectingBucketId(null);
          setFeedback(null);
          return;
        }
        if (key.upArrow || input === 'k') {
          setConnectFieldCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow || input === 'j') {
          setConnectFieldCursor((c) =>
            Math.min(Math.max(0, connectRows.length - 1), c + 1),
          );
          return;
        }
        if (connectingAuthKeys.length > 1) {
          if (key.leftArrow) {
            setConnectKeyIdx(
              (i) =>
                (i - 1 + connectingAuthKeys.length) % connectingAuthKeys.length,
            );
            setFeedback(null);
            return;
          }
          if (key.rightArrow) {
            setConnectKeyIdx((i) => (i + 1) % connectingAuthKeys.length);
            setFeedback(null);
            return;
          }
        }

        const safeCursor = Math.min(
          connectFieldCursor,
          Math.max(0, connectRows.length - 1),
        );
        const activeRow = connectRows[safeCursor];
        if (!activeRow || !key.return) return;

        if (activeRow.kind === 'key-picker') {
          setFeedback({
            type: 'info',
            text: 'Usa ←/→ para cambiar entre las claves autorizadas de este bucket.',
          });
        } else if (activeRow.kind === 'field') {
          if (activeRow.value) {
            void handleCopyText(activeRow.label, activeRow.value);
          } else {
            setFeedback({
              type: 'info',
              text:
                activeRow.hint ??
                'Este campo no tiene valor disponible en el modo actual.',
            });
          }
        } else if (activeRow.kind === 'secret') {
          if (activeRow.value) {
            void handleCopyText(
              `${activeRow.label}${activeRow.extra ? ` (${activeRow.extra})` : ''}`,
              activeRow.value,
            );
          } else {
            setFeedback({
              type: 'error',
              text: 'El secreto de esta clave no está disponible.',
            });
          }
        } else if (activeRow.kind === 'export-env') {
          void handleExportEnv({
            bucketName: activeRow.bucketName,
            key: selectedConnectAuthKey?.key ?? null,
          });
        }
        return;
      }

      if (key.escape) {
        setSection('menu');
        return;
      }
      if (key.upArrow || input === 'k') {
        setExposureCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setExposureCursor((c) =>
          Math.min(Math.max(0, exposureRows.length - 1), c + 1),
        );
        return;
      }

      const row = exposureRows[exposureCursor];
      if (!row) return;

      if (row.kind === 'type') {
        if (key.leftArrow) {
          shiftDraftExposure(-1);
        } else if (key.rightArrow || input === ' ') {
          shiftDraftExposure(1);
        } else if (key.return) {
          void handleApplyExposure(draftExposureType);
        }
      } else if (row.kind === 'dns-url' && key.return) {
        if (dnsUrl) {
          void handleCopyText('URL Service (DNS)', dnsUrl);
        } else {
          setFeedback({
            type: 'info',
            text: 'Sin acceso fijo (Closed). Cambia el tipo a Privado o NodePort para exponer una URL.',
          });
        }
      } else if (row.kind === 'node-url' && key.return) {
        if (nodeIpUrl) {
          void handleCopyText('URL con IP del nodo', nodeIpUrl);
        } else {
          setFeedback({
            type: 'info',
            text: 'Sin acceso fijo (Closed). Cambia el tipo a Privado o NodePort para exponer una URL.',
          });
        }
      } else if (row.kind === 'env') {
        if (key.leftArrow && buckets.length > 1) {
          setEnvBucketIdx((i) => (i - 1 + buckets.length) % buckets.length);
        } else if (key.rightArrow && buckets.length > 1) {
          setEnvBucketIdx((i) => (i + 1) % buckets.length);
        } else if (key.return) {
          void handleExportEnv();
        }
      } else if (row.kind === 'bucket-cred' && key.return) {
        setConnectingBucketId(row.bucketId);
        setConnectKeyIdx(0);
        setConnectFieldCursor(0);
        setFeedback(null);
      }
    }
  });

  const editingPermKey = editingKeyPermsId
    ? (keys.find((k) => k.id === editingKeyPermsId) ?? null)
    : null;
  const hasPendingPermChanges =
    editingPermKey !== null &&
    Object.entries(draftBucketPerms).some(([bucketId, draft]) => {
      const bucket = buckets.find((b) => b.id === bucketId);
      if (!bucket) return false;
      const saved = getSavedKeyBucketPerm(editingPermKey, bucket);
      return (
        draft.read !== saved.read ||
        draft.write !== saved.write ||
        draft.owner !== saved.owner
      );
    });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={hasPendingPermChanges ? 'yellow' : 'cyan'}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Acceso — Clúster "{cluster.name}" ({cluster.namespace})
      </Text>

      {section === 'menu' ? (
        <Box flexDirection="column" marginTop={1}>
          {[
            {
              title: 'Claves de acceso y permisos',
              desc: `Crear/eliminar claves y configurar a qué buckets puede acceder cada una (${keys.length} clave(s) · ${buckets.length} bucket(s)).`,
            },
            {
              title: 'Exposición, URL, .env y Credenciales',
              desc: `Tipo (${formatExposureBadge(localExposureType)}), URLs (DNS e IP del nodo), exportar .env y credenciales de conexión por bucket.`,
            },
          ].map((item, idx) => {
            const selected = idx === menuCursor;
            return (
              <Box key={item.title} flexDirection="column" marginBottom={1}>
                <Text color={selected ? 'cyan' : undefined} bold={selected}>
                  {selected ? '▸ ' : '  '}
                  {item.title}
                </Text>
                <Text dimColor>    {item.desc}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {section === 'keys' && !editingPermKey ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Claves de acceso y permisos sobre buckets:</Text>
          <Text dimColor>
            Selecciona una clave y pulsa Enter para editar sus permisos sobre los buckets.
          </Text>
          {loading ? (
            <Text color="yellow">⟳ Cargando claves...</Text>
          ) : keys.length === 0 ? (
            <Text dimColor>No hay claves creadas. Pulsa (n) para crear una.</Text>
          ) : (
            <Box flexDirection="column" marginTop={1}>
              {keys.map((k, idx) => {
                const selected = idx === keyCursor;
                const bucketPermsSummary =
                  k.buckets.length > 0
                    ? k.buckets
                        .map((kb) => {
                          const matchedBucket = buckets.find(
                            (b) =>
                              b.id === kb.bucketId ||
                              b.id.startsWith(kb.bucketId) ||
                              kb.bucketId.startsWith(b.id),
                          );
                          const alias =
                            matchedBucket?.globalAliases[0] ??
                            kb.bucketAliases[0] ??
                            kb.bucketId.slice(0, 10);
                          const flags = `${kb.read ? 'R' : ''}${kb.write ? 'W' : ''}${kb.owner ? 'O' : ''}`;
                          return `${alias}(${flags || '-'})`;
                        })
                        .join(', ')
                    : 'Sin buckets (Enter para asignar)';

                return (
                  <Box key={k.id} flexDirection="column">
                    <Text
                      color={selected ? 'cyan' : undefined}
                      bold={selected}
                    >
                      {selected ? '▸ ' : '  '}
                      <Text bold color={selected ? 'cyan' : 'white'}>
                        {k.name}
                      </Text>{' '}
                      <Text dimColor>({k.id})</Text>
                      <Text dimColor> │ </Text>
                      <Text color={k.buckets.length === 0 ? 'yellow' : 'green'}>
                        {bucketPermsSummary}
                      </Text>
                    </Text>
                  </Box>
                );
              })}
            </Box>
          )}

          {creatingKey ? (
            <Box marginTop={1}>
              <Text>Nombre de la nueva clave: </Text>
              <Text bold color="yellow">
                {newKeyName}
                <Text inverse> </Text>
              </Text>
            </Box>
          ) : null}

          {confirmDeleteKey ? (
            <Box marginTop={1}>
              <Text color="red" bold>
                ¿Eliminar la clave "{confirmDeleteKey.name}"? (Enter/s = Sí, Esc/n = No)
              </Text>
            </Box>
          ) : null}

          <Box marginTop={1}>
            <Text dimColor>
              (Enter) Permisos de buckets · (n) Nueva clave · (x) Eliminar · (u) Refrescar · (Esc) Volver
            </Text>
          </Box>
        </Box>
      ) : null}

      {section === 'keys' && editingPermKey ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>
            Permisos de <Text color="cyan">{editingPermKey.name}</Text>{' '}
            <Text dimColor>({editingPermKey.id})</Text> por bucket:
          </Text>
          <Text dimColor>
            Marca con (r) Leer, (w) Escribir, (o) Dueño y pulsa Enter para aplicar.
          </Text>
          {buckets.length === 0 ? (
            <Text color="yellow">
              No hay buckets en este clúster. Créalos desde el panel (k) Buckets del menú principal.
            </Text>
          ) : (
            <Box flexDirection="column" marginTop={1}>
              {buckets.map((b, idx) => {
                const selected = idx === permBucketCursor;
                const p = getEffectiveKeyBucketPerm(editingPermKey, b);
                const saved = getSavedKeyBucketPerm(editingPermKey, b);
                const dirty =
                  p.read !== saved.read ||
                  p.write !== saved.write ||
                  p.owner !== saved.owner;
                const bLabel = b.globalAliases[0] ?? b.id.slice(0, 12);
                return (
                  <Text
                    key={b.id}
                    color={selected ? 'cyan' : undefined}
                    bold={selected}
                  >
                    {selected ? '▸ ' : '  '}
                    {bLabel.padEnd(24, ' ')}
                    <Text color={p.read ? 'green' : 'gray'}>
                      [{p.read ? 'R' : '·'} Leer]
                    </Text>{' '}
                    <Text color={p.write ? 'green' : 'gray'}>
                      [{p.write ? 'W' : '·'} Escribir]
                    </Text>{' '}
                    <Text color={p.owner ? 'yellow' : 'gray'}>
                      [{p.owner ? 'O' : '·'} Dueño]
                    </Text>
                    {dirty ? <Text color="yellow">  * pendiente</Text> : null}
                  </Text>
                );
              })}
            </Box>
          )}
          {hasPendingPermChanges ? (
            <Box marginTop={1}>
              <Text color="yellow" bold>
                Cambios pendientes → pulsa Enter para aplicar (o Esc para descartar).
              </Text>
            </Box>
          ) : null}
          <Box marginTop={1}>
            <Text dimColor>
              (r) Leer · (w) Escribir · (o) Dueño · (Enter) Aplicar cambios · (Esc) Volver a claves
            </Text>
          </Box>
        </Box>
      ) : null}

      {section === 'exposure' && !connectingBucket ? (
        <Box flexDirection="column" marginTop={1}>
          {/* Row 0: Tipo + Namespace */}
          <Box flexDirection="column">
            <Text
              color={exposureCursor === 0 ? 'cyan' : undefined}
              bold={exposureCursor === 0}
            >
              {exposureCursor === 0 ? '▸ ' : '  '}
              Tipo:{' '}
              {EXPOSURE_ORDER.map((mode) => {
                const isDraft = mode === draftExposureType;
                const isActive = mode === localExposureType;
                const shortName =
                  mode === 'Closed'
                    ? 'Closed'
                    : mode === 'NodePort'
                      ? 'NodePort-Local'
                      : 'Privado';
                const label = isActive ? `${shortName}●` : shortName;
                return (
                  <Text
                    key={mode}
                    bold={isDraft}
                    inverse={isDraft && exposureCursor === 0}
                    color={
                      isDraft
                        ? mode === 'Closed'
                          ? 'white'
                          : mode === 'NodePort'
                            ? 'yellow'
                            : 'green'
                        : isActive
                          ? 'green'
                          : 'gray'
                    }
                  >
                    {` [${label}] `}
                  </Text>
                );
              })}
              <Text dimColor> │ Namespace: </Text>
              <Text bold color="white">
                {cluster.namespace}
              </Text>
            </Text>
            {exposureCursor === 0 ? (
              <Text dimColor>
                {'    '}
                {draftExposureType !== localExposureType ? (
                  <Text color="yellow">
                    Cambio pendiente → pulsa Enter para aplicar {formatExposureBadge(draftExposureType)}
                  </Text>
                ) : (
                  'Usa ←/→ para elegir tipo y Enter para aplicar (● = activo)'
                )}
              </Text>
            ) : null}
          </Box>

          {/* Row 1: URL Service (DNS) */}
          <Text
            color={exposureCursor === 1 ? 'cyan' : undefined}
            bold={exposureCursor === 1}
          >
            {exposureCursor === 1 ? '▸ ' : '  '}
            URL Service (DNS):{' '}
            {dnsUrl ? (
              <>
                <Text color="green">{dnsUrl}</Text>
                <Text dimColor>  (Enter copiar)</Text>
              </>
            ) : (
              <Text color="gray">Sin acceso fijo (modo Closed)</Text>
            )}
          </Text>

          {/* Row 2: URL equivalente con IP del nodo */}
          <Text
            color={exposureCursor === 2 ? 'cyan' : undefined}
            bold={exposureCursor === 2}
          >
            {exposureCursor === 2 ? '▸ ' : '  '}
            URL IP del nodo:{' '}
            {nodeIpUrl ? (
              <>
                <Text color={localExposureType === 'NodePort' ? 'yellow' : 'cyan'}>
                  {nodeIpUrl}
                </Text>
                <Text dimColor>
                  {localExposureType === 'ClusterIP' && cluster.clusterIp
                    ? `  (ClusterIP: ${cluster.clusterIp}:3900 · Enter copiar)`
                    : '  (Enter copiar)'}
                </Text>
              </>
            ) : (
              <Text color="gray">
                Sin acceso fijo{cluster.nodeIp ? ` (IP nodo: ${cluster.nodeIp})` : ''}
              </Text>
            )}
          </Text>

          {/* Row 3: Exportar .env */}
          <Text
            color={exposureCursor === 3 ? 'cyan' : undefined}
            bold={exposureCursor === 3}
          >
            {exposureCursor === 3 ? '▸ ' : '  '}
            Exportar .env{' '}
            <Text dimColor>
              (bucket:{' '}
              <Text color="green">
                {buckets[envBucketIdx]?.globalAliases[0] ?? 'sin bucket'}
              </Text>
              {buckets.length > 1 ? ' ←/→ cambiar' : ''} · guarda en {process.cwd()})
            </Text>
          </Text>

          {/* Credenciales section: lists buckets; Enter opens connection modal */}
          <Box
            flexDirection="column"
            borderStyle="single"
            borderColor="gray"
            paddingX={1}
            marginTop={1}
          >
            <Text bold color="cyan">
              Credenciales (selecciona un bucket y pulsa Enter para ver los datos de conexión):
            </Text>
            {loading ? (
              <Text color="yellow">  ⟳ Cargando buckets...</Text>
            ) : buckets.length === 0 ? (
              <Text dimColor>
                (Sin buckets creados — créalos en el panel (k) Buckets)
              </Text>
            ) : (
              exposureRows.map((row, rowIdx) => {
                if (row.kind !== 'bucket-cred') return null;
                const focused = exposureCursor === rowIdx;
                return (
                  <Text
                    key={`bkt-cred-${row.bucketId}`}
                    color={focused ? 'cyan' : undefined}
                    bold={focused}
                  >
                    {focused ? '▸ ' : '  '}
                    <Text bold color={focused ? 'cyan' : 'green'}>
                      {row.bucketName.padEnd(22, ' ')}
                    </Text>
                    <Text dimColor> │ </Text>
                    <Text
                      color={row.authorizedCount === 0 ? 'yellow' : 'white'}
                    >
                      {row.authorizedCount === 0
                        ? 'Sin claves autorizadas'
                        : `${row.authorizedCount} clave(s): ${row.keysSummary}`}
                    </Text>
                    {focused ? (
                      <Text dimColor>  (Enter ver conexión)</Text>
                    ) : null}
                  </Text>
                );
              })
            )}
          </Box>

          <Box marginTop={1}>
            <Text dimColor>
              (↑/↓) Mover selector · (←/→) Cambiar tipo · (Enter) Aplicar / Copiar / Ver conexión · (Esc) Volver
            </Text>
          </Box>
        </Box>
      ) : null}

      {section === 'exposure' && connectingBucket ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="green"
          paddingX={2}
          paddingY={1}
          marginTop={1}
        >
          <Text bold color="green">
            Datos de conexión — Bucket "{connectingBucket.globalAliases[0] ?? connectingBucket.id.slice(0, 14)}"
          </Text>
          <Text dimColor>
            Datos necesarios para conectar desde otra app (SDK S3, boto3, MinIO, rclone). Pulsa Enter para copiar cada valor.
          </Text>

          {connectingAuthKeys.length === 0 ? (
            <Box marginTop={1}>
              <Text color="yellow">
                ⚠ Este bucket no tiene claves autorizadas. Asígnale una en "Claves de acceso y permisos" o en (k) Buckets.
              </Text>
            </Box>
          ) : null}

          <Box flexDirection="column" marginTop={1}>
            {connectRows.map((row, idx) => {
              const safeCursor = Math.min(
                connectFieldCursor,
                Math.max(0, connectRows.length - 1),
              );
              const focused = safeCursor === idx;

              if (row.kind === 'key-picker' && selectedConnectAuthKey) {
                const flags = `${selectedConnectAuthKey.read ? 'R' : ''}${selectedConnectAuthKey.write ? 'W' : ''}${selectedConnectAuthKey.owner ? 'O' : ''}`;
                return (
                  <Text
                    key="connect-key-picker"
                    color={focused ? 'cyan' : undefined}
                    bold={focused}
                  >
                    {focused ? '▸ ' : '  '}
                    {'Clave autorizada:'.padEnd(24, ' ')}
                    <Text color="yellow" bold>
                      ◀ [{selectedConnectAuthKey.key.name} ({flags || '-'})] ▶
                    </Text>
                    <Text dimColor>
                      {' '}
                      ({safeConnectKeyIdx + 1}/{connectingAuthKeys.length} · ←/→ cambiar)
                    </Text>
                  </Text>
                );
              }

              if (row.kind === 'field') {
                return (
                  <Text
                    key={`connect-field-${row.label}`}
                    color={focused ? 'cyan' : undefined}
                    bold={focused}
                  >
                    {focused ? '▸ ' : '  '}
                    {`${row.label}:`.padEnd(24, ' ')}
                    {row.value ? (
                      <>
                        <Text color={row.color ?? 'white'}>{row.value}</Text>
                        {row.extra ? (
                          <Text dimColor>  ({row.extra})</Text>
                        ) : null}
                        {focused ? (
                          <Text dimColor>  (Enter copiar)</Text>
                        ) : null}
                      </>
                    ) : (
                      <Text color="gray">{row.hint ?? '(no disponible)'}</Text>
                    )}
                  </Text>
                );
              }

              if (row.kind === 'secret') {
                return (
                  <Text
                    key="connect-secret"
                    color={focused ? 'cyan' : undefined}
                    bold={focused}
                  >
                    {focused ? '▸ ' : '  '}
                    {`${row.label}:`.padEnd(24, ' ')}
                    <Text color={focused ? 'yellow' : 'gray'}>
                      {focused ? (row.value || '(no disponible)') : maskSecret(row.value)}
                    </Text>
                    {focused && row.value ? (
                      <Text dimColor>  (Enter copiar)</Text>
                    ) : null}
                  </Text>
                );
              }

              if (row.kind === 'export-env') {
                return (
                  <Box key="connect-export-env" marginTop={1}>
                    <Text
                      color={focused ? 'cyan' : undefined}
                      bold={focused}
                    >
                      {focused ? '▸ ' : '  '}
                      Exportar .env{' '}
                      <Text dimColor>
                        (guarda en {process.cwd()} con bucket "{row.bucketName}"
                        {selectedConnectAuthKey
                          ? ` y clave "${selectedConnectAuthKey.key.name}"`
                          : ''}
                        )
                      </Text>
                    </Text>
                  </Box>
                );
              }

              return null;
            })}
          </Box>

          <Box marginTop={1}>
            <Text dimColor>
              (↑/↓) Seleccionar dato
              {connectingAuthKeys.length > 1 ? ' · (←/→) Cambiar clave' : ''} · (Enter) Copiar / Exportar · (Esc) Volver a Exposición
            </Text>
          </Box>
        </Box>
      ) : null}

      {feedback ? (
        <Box marginTop={1}>
          <Text
            color={
              feedback.type === 'error'
                ? 'red'
                : feedback.type === 'success'
                  ? 'green'
                  : 'cyan'
            }
          >
            {feedback.type === 'error'
              ? '✗ '
              : feedback.type === 'success'
                ? '✓ '
                : 'ℹ '}
            {feedback.text}
          </Text>
        </Box>
      ) : null}

      {section === 'menu' ? (
        <Box marginTop={1}>
          <Text dimColor>(↑/↓) Navegar · (Enter) Abrir · (Esc) Volver</Text>
        </Box>
      ) : null}
    </Box>
  );
};
