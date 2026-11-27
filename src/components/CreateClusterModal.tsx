import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { createGarageCluster } from '../services/clusters.js';
import type {
  NamespaceMeta,
  NodeAgentInfo,
  ProgressUpdate,
} from '../types/k8s.js';
import {
  computeAgentEligibility,
  DEFAULT_DATA_SIZE,
  DEFAULT_META_SIZE,
  formatNodeSelectorDisplay,
  getSelectableNamespaces,
  validateBucketName,
  validateClusterName,
  validateStorageSize,
} from '../utils/validation.js';
import { ProgressView } from './ProgressView.js';

export interface CreateClusterModalProps {
  nodes: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  onDone: (message: string) => void;
  onCancel: () => void;
}

type WizardStep =
  | 'name'
  | 'namespace'
  | 'replicas'
  | 'agents'
  | 'size'
  | 'bucket'
  | 'confirm'
  | 'running';

const DATA_SIZE_PRESETS = ['5Gi', '10Gi', '20Gi', '50Gi', '100Gi', 'Personalizado'];
const META_SIZE_PRESETS = ['512Mi', '1Gi', '2Gi', '5Gi'];

export const CreateClusterModal: React.FC<CreateClusterModalProps> = ({
  nodes,
  namespaces,
  onDone,
  onCancel,
}) => {
  const selectableNamespaces = useMemo(
    () => getSelectableNamespaces(namespaces),
    [namespaces],
  );

  const [step, setStep] = useState<WizardStep>('name');
  const [name, setName] = useState('');
  const [nsCursor, setNsCursor] = useState(0);
  const [replicas, setReplicas] = useState(1);
  const [includeControlPlane, setIncludeControlPlane] = useState(false);
  const [agentCursor, setAgentCursor] = useState(0);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);

  const [sizePresetIdx, setSizePresetIdx] = useState(1); // 10Gi
  const [customDataSize, setCustomDataSize] = useState(DEFAULT_DATA_SIZE);
  const [editingCustomSize, setEditingCustomSize] = useState(false);
  const [metaPresetIdx, setMetaPresetIdx] = useState(1); // 1Gi

  const [initialBucket, setInitialBucket] = useState('');
  const [bucketTouched, setBucketTouched] = useState(false);
  const [createInitialKey, setCreateInitialKey] = useState(true);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [runDone, setRunDone] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [createdSummary, setCreatedSummary] = useState<string | null>(null);

  const chosenNamespace = selectableNamespaces[nsCursor] ?? null;

  const eligibilityList = useMemo(() => {
    const workerOnly = computeAgentEligibility(
      nodes,
      chosenNamespace?.nodeSelector,
      { includeControlPlane },
    );
    if (workerOnly.length === 0 && !includeControlPlane) {
      return computeAgentEligibility(nodes, chosenNamespace?.nodeSelector, {
        includeControlPlane: true,
      });
    }
    return workerOnly;
  }, [nodes, chosenNamespace?.nodeSelector, includeControlPlane]);

  const eligibleAgents = useMemo(
    () => eligibilityList.filter((e) => e.eligible),
    [eligibilityList],
  );

  const maxReplicas = Math.max(1, eligibleAgents.length);
  const resolvedDataSize =
    DATA_SIZE_PRESETS[sizePresetIdx] === 'Personalizado'
      ? customDataSize.trim()
      : (DATA_SIZE_PRESETS[sizePresetIdx] ?? DEFAULT_DATA_SIZE);
  const resolvedMetaSize =
    META_SIZE_PRESETS[metaPresetIdx] ?? DEFAULT_META_SIZE;

  const suggestedBucket =
    name.trim().length >= 3 ? name.trim() : `${name.trim() || 'app'}-data`;
  const effectiveBucket = initialBucket.trim();

  const startCreation = () => {
    if (!chosenNamespace) return;
    setStep('running');
    setRunDone(false);
    setRunError(null);
    setProgress(null);

    createGarageCluster(
      {
        name: name.trim(),
        namespace: chosenNamespace.name,
        agents: selectedAgents,
        replicas,
        dataSize: resolvedDataSize,
        metaSize: resolvedMetaSize,
        initialBucket: effectiveBucket || null,
        createInitialKey: Boolean(effectiveBucket) && createInitialKey,
      },
      (upd) => setProgress(upd),
    )
      .then((res) => {
        const extra = res.initialBucket
          ? ` · bucket "${res.initialBucket}"${res.initialKeyName ? ` + key "${res.initialKeyName}"` : ''}`
          : '';
        setCreatedSummary(
          `Clúster "${res.clusterName}" creado en "${res.namespace}" (idLabel: tsure.io/k3g-${res.labelId}${extra})`,
        );
        setRunDone(true);
      })
      .catch((err) => {
        setRunError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (step === 'running') {
      if ((runDone || runError) && (key.return || key.escape)) {
        if (runDone && createdSummary) {
          onDone(createdSummary);
        } else {
          onCancel();
        }
      }
      return;
    }

    if (key.escape) {
      if (editingCustomSize) {
        setEditingCustomSize(false);
        return;
      }
      if (step === 'name') {
        onCancel();
      } else if (step === 'namespace') {
        setStep('name');
      } else if (step === 'replicas') {
        setStep('namespace');
      } else if (step === 'agents') {
        setStep('replicas');
      } else if (step === 'size') {
        setStep('agents');
      } else if (step === 'bucket') {
        setStep('size');
      } else if (step === 'confirm') {
        setStep('bucket');
      }
      setErrorMsg(null);
      return;
    }

    if (step === 'name') {
      if (key.return) {
        const check = validateClusterName(name);
        if (!check.valid) {
          setErrorMsg(check.error ?? 'Nombre inválido.');
          return;
        }
        if (!bucketTouched) {
          const defBucket =
            name.trim().length >= 3 ? name.trim() : `${name.trim()}-data`;
          setInitialBucket(defBucket);
        }
        setErrorMsg(null);
        setStep('namespace');
        return;
      }
      if (key.backspace || key.delete) {
        setName((prev) => prev.slice(0, -1));
        setErrorMsg(null);
        return;
      }
      if (input && !key.ctrl && !key.meta && input.length === 1) {
        setName((prev) => prev + input.toLowerCase());
        setErrorMsg(null);
      }
      return;
    }

    if (step === 'namespace') {
      if (key.upArrow || input === 'k') {
        setNsCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setNsCursor((c) =>
          Math.min(Math.max(0, selectableNamespaces.length - 1), c + 1),
        );
      } else if (key.return && chosenNamespace) {
        setSelectedAgents([]);
        setReplicas(1);
        setAgentCursor(0);
        setErrorMsg(null);
        setStep('replicas');
      }
      return;
    }

    if (step === 'replicas') {
      if (key.upArrow || key.rightArrow || input === '+' || input === 'k') {
        setReplicas((r) => Math.min(maxReplicas, r + 1));
      } else if (key.downArrow || key.leftArrow || input === '-' || input === 'j') {
        setReplicas((r) => Math.max(1, r - 1));
      } else if (input === 'c' || input === 'C') {
        setIncludeControlPlane((prev) => !prev);
      } else if (key.return) {
        if (eligibleAgents.length === 0) {
          setErrorMsg(
            'No hay agentes elegibles para este namespace. Pulsa (c) para incluir control-plane o cambia de namespace.',
          );
          return;
        }
        const bounded = Math.min(replicas, eligibleAgents.length);
        setReplicas(bounded);
        setSelectedAgents(eligibleAgents.slice(0, bounded).map((e) => e.agent.name));
        setAgentCursor(0);
        setErrorMsg(null);
        setStep('agents');
      }
      return;
    }

    if (step === 'agents') {
      if (key.upArrow || input === 'k') {
        setAgentCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setAgentCursor((c) =>
          Math.min(Math.max(0, eligibilityList.length - 1), c + 1),
        );
      } else if (input === 'c' || input === 'C') {
        setIncludeControlPlane((prev) => !prev);
      } else if (input === ' ') {
        const entry = eligibilityList[agentCursor];
        if (!entry || !entry.eligible) return;
        const agentName = entry.agent.name;
        setSelectedAgents((prev) => {
          if (prev.includes(agentName)) {
            return prev.filter((a) => a !== agentName);
          }
          if (replicas === 1) {
            return [agentName];
          }
          if (prev.length >= replicas) {
            return [...prev.slice(1), agentName];
          }
          return [...prev, agentName];
        });
        setErrorMsg(null);
      } else if (key.return) {
        if (selectedAgents.length !== replicas) {
          setErrorMsg(
            `Debes seleccionar exactamente ${replicas} agente(s) (actual: ${selectedAgents.length}).`,
          );
          return;
        }
        setErrorMsg(null);
        setStep('size');
      }
      return;
    }

    if (step === 'size') {
      if (editingCustomSize) {
        if (key.return) {
          const check = validateStorageSize(customDataSize);
          if (!check.valid) {
            setErrorMsg(check.error ?? 'Tamaño inválido.');
            return;
          }
          setEditingCustomSize(false);
          setErrorMsg(null);
          setStep('bucket');
          return;
        }
        if (key.backspace || key.delete) {
          setCustomDataSize((prev) => prev.slice(0, -1));
          setErrorMsg(null);
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1) {
          setCustomDataSize((prev) => prev + input);
          setErrorMsg(null);
        }
        return;
      }

      if (key.upArrow || input === 'k') {
        setSizePresetIdx((i) => Math.max(0, i - 1));
      } else if (key.downArrow || input === 'j') {
        setSizePresetIdx((i) => Math.min(DATA_SIZE_PRESETS.length - 1, i + 1));
      } else if (key.leftArrow) {
        setMetaPresetIdx((i) => Math.max(0, i - 1));
      } else if (key.rightArrow) {
        setMetaPresetIdx((i) => Math.min(META_SIZE_PRESETS.length - 1, i + 1));
      } else if (key.return) {
        if (DATA_SIZE_PRESETS[sizePresetIdx] === 'Personalizado') {
          setEditingCustomSize(true);
          setErrorMsg(null);
          return;
        }
        const check = validateStorageSize(resolvedDataSize);
        if (!check.valid) {
          setErrorMsg(check.error ?? 'Tamaño inválido.');
          return;
        }
        setErrorMsg(null);
        setStep('bucket');
      }
      return;
    }

    if (step === 'bucket') {
      if (key.tab) {
        setCreateInitialKey((prev) => !prev);
        return;
      }
      if (key.return) {
        if (effectiveBucket) {
          const check = validateBucketName(effectiveBucket);
          if (!check.valid) {
            setErrorMsg(check.error ?? 'Nombre de bucket inválido.');
            return;
          }
        }
        setErrorMsg(null);
        setStep('confirm');
        return;
      }
      if (key.backspace || key.delete) {
        setBucketTouched(true);
        setInitialBucket((prev) => prev.slice(0, -1));
        setErrorMsg(null);
        return;
      }
      if (input && !key.ctrl && !key.meta && input.length === 1) {
        setBucketTouched(true);
        setInitialBucket((prev) => prev + input.toLowerCase());
        setErrorMsg(null);
      }
      return;
    }

    if (step === 'confirm') {
      if (key.return) {
        startCreation();
      }
    }
  });

  if (step === 'running') {
    return (
      <ProgressView
        title={`Creando clúster Garage "${name.trim()}"`}
        progress={progress}
        done={runDone}
        error={runError}
        summary={createdSummary}
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Crear nuevo clúster Garage — Paso{' '}
        {step === 'name'
          ? '1/7 (Nombre)'
          : step === 'namespace'
            ? '2/7 (Namespace)'
            : step === 'replicas'
              ? '3/7 (Réplicas)'
              : step === 'agents'
                ? '4/7 (Agentes)'
                : step === 'size'
                  ? '5/7 (Tamaño)'
                  : step === 'bucket'
                    ? '6/7 (Bucket inicial)'
                    : '7/7 (Confirmar)'}
      </Text>

      {step === 'name' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>Nombre lógico del clúster (sin prefijo "garage-"):</Text>
          <Box marginTop={1}>
            <Text color="cyan" bold>
              &gt; {name}
              <Text inverse> </Text>
            </Text>
          </Box>
          <Text dimColor>
            Solo minúsculas, números y guiones (ej: media, backups, app-s3).
          </Text>
        </Box>
      ) : null}

      {step === 'namespace' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Selecciona el namespace (namespaces de sistema ocultos; default permitido):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {selectableNamespaces.map((ns, idx) => {
              const selected = idx === nsCursor;
              const badge = ns.isManaged
                ? '[k3access]'
                : ns.isDefault
                  ? '[default]'
                  : '[usuario]';
              const affinity = ns.nodeSelector
                ? ` · afinidad: ${formatNodeSelectorDisplay(ns.nodeSelector)}`
                : '';
              return (
                <Text
                  key={ns.name}
                  color={selected ? 'cyan' : undefined}
                  bold={selected}
                >
                  {selected ? '▸ ' : '  '}
                  {ns.name}{' '}
                  <Text dimColor={!selected} color={ns.isManaged ? 'green' : 'gray'}>
                    {badge}
                  </Text>
                  <Text dimColor>{affinity}</Text>
                </Text>
              );
            })}
          </Box>
        </Box>
      ) : null}

      {step === 'replicas' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Cantidad inicial de réplicas / <Text bold>replication_factor</Text> (agentes elegibles: {eligibleAgents.length}):
          </Text>
          <Box marginTop={1}>
            <Text bold color="cyan">
              ◀  {replicas} réplica{replicas > 1 ? 's' : ''} (RF={replicas})  ▶
            </Text>
          </Box>
          <Text dimColor>
            Usa ↑/↓ o ←/→ para ajustar (máx. {maxReplicas}). Pulsa (c) para{' '}
            {includeControlPlane ? 'excluir' : 'incluir'} control-plane.
          </Text>
        </Box>
      ) : null}

      {step === 'agents' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Elige {replicas} agente(s) donde desplegar (Espacio para marcar/desmarcar · {selectedAgents.length}/{replicas}):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {eligibilityList.map((entry, idx) => {
              const focused = idx === agentCursor;
              const checked = selectedAgents.includes(entry.agent.name);
              const mark = !entry.eligible ? '[×]' : checked ? '[✓]' : '[ ]';
              return (
                <Text
                  key={entry.agent.name}
                  color={
                    !entry.eligible
                      ? 'gray'
                      : focused
                        ? 'cyan'
                        : checked
                          ? 'green'
                          : undefined
                  }
                  bold={focused}
                >
                  {focused ? '▸ ' : '  '}
                  {mark} {entry.agent.name}{' '}
                  <Text dimColor>
                    ({entry.agent.roles.join(',')}) · {entry.agent.internalIp}
                    {entry.disabledReason ? ` — ${entry.disabledReason}` : ''}
                  </Text>
                </Text>
              );
            })}
          </Box>
          <Text dimColor>
            Pulsa (c) para {includeControlPlane ? 'ocultar' : 'mostrar'} control-plane.
          </Text>
        </Box>
      ) : null}

      {step === 'size' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Tamaño de almacenamiento para <Text bold>datos</Text> (PVC + capacidad Garage):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {DATA_SIZE_PRESETS.map((preset, idx) => {
              const selected = idx === sizePresetIdx;
              return (
                <Text
                  key={preset}
                  color={selected ? 'cyan' : undefined}
                  bold={selected}
                >
                  {selected ? '▸ ' : '  '}
                  {preset}
                </Text>
              );
            })}
          </Box>

          {editingCustomSize ? (
            <Box marginTop={1}>
              <Text>Tamaño personalizado (ej. 15Gi, 250Gi): </Text>
              <Text bold color="yellow">
                {customDataSize}
                <Text inverse> </Text>
              </Text>
            </Box>
          ) : (
            <Box marginTop={1}>
              <Text>
                Tamaño de metadata (←/→):{' '}
                <Text bold color="green">
                  ◀ {resolvedMetaSize} ▶
                </Text>
              </Text>
            </Box>
          )}
        </Box>
      ) : null}

      {step === 'bucket' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Bucket inicial <Text dimColor>(carpeta raíz donde guardarás archivos; todos los buckets usan la misma URL del clúster)</Text>:
          </Text>
          <Box marginTop={1}>
            <Text color="cyan" bold>
              &gt; {initialBucket}
              <Text inverse> </Text>
            </Text>
            {!effectiveBucket ? (
              <Text dimColor> (vacío = omitir creación de bucket inicial)</Text>
            ) : null}
          </Box>
          <Text dimColor>
            Sugerido por defecto: {suggestedBucket} (3-63 chars: minúsculas, números, guiones o puntos).
          </Text>

          {effectiveBucket ? (
            <Box marginTop={1}>
              <Text color={createInitialKey ? 'green' : 'gray'}>
                [{createInitialKey ? '✓' : ' '}] Crear también clave inicial "{name.trim()}-key" con permisos Leer/Escribir/Propietario (RWO)
              </Text>
              <Text dimColor>  (Tab alternar)</Text>
            </Box>
          ) : null}
        </Box>
      ) : null}

      {step === 'confirm' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Resumen del despliegue:</Text>
          <Text>  • Clúster: <Text bold color="cyan">{name.trim()}</Text> (Service: garage-{name.trim()})</Text>
          <Text>  • Namespace: <Text bold>{chosenNamespace?.name}</Text></Text>
          <Text>  • Réplicas / RF: <Text bold>{replicas}</Text></Text>
          <Text>  • Agentes: <Text bold color="green">{selectedAgents.join(', ')}</Text></Text>
          <Text>  • Tamaño: <Text bold>{resolvedDataSize}</Text> datos + <Text bold>{resolvedMetaSize}</Text> metadata (por réplica)</Text>
          <Text>
            {'  '}• Bucket inicial:{' '}
            {effectiveBucket ? (
              <Text bold color="green">
                {effectiveBucket}
                {createInitialKey ? ` (+ clave "${name.trim()}-key" con permisos RWO)` : ''}
              </Text>
            ) : (
              <Text dimColor>Ninguno (crear después en (k) Buckets)</Text>
            )}
          </Text>
          <Text>  • Aislamiento: se generará un idLabel único <Text color="cyan">tsure.io/k3g-&lt;id&gt;=true</Text></Text>
          <Box marginTop={1}>
            <Text color="green" bold>
              Pulsa Enter para crear y desplegar, o Esc para editar.
            </Text>
          </Box>
        </Box>
      ) : null}

      {errorMsg ? (
        <Box marginTop={1}>
          <Text color="red">✗ {errorMsg}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          (Enter) Continuar · (Esc) {step === 'name' ? 'Cancelar' : 'Volver'}
        </Text>
      </Box>
    </Box>
  );
};
