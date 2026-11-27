import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  changeReplicationFactor,
  moveMemberToAgent,
  resizeClusterStorage,
} from '../services/reconfigure.js';
import type {
  GarageClusterInfo,
  GaragePodMember,
  NamespaceMeta,
  NodeAgentInfo,
  ProgressUpdate,
} from '../types/k8s.js';
import {
  computeAgentEligibility,
  validateStorageSize,
} from '../utils/validation.js';
import { ProgressView } from './ProgressView.js';

export interface ReconfigureModalProps {
  cluster: GarageClusterInfo;
  nodes: NodeAgentInfo[];
  namespaceMeta: NamespaceMeta | null;
  onDone: (message: string) => void;
  onCancel: () => void;
}

type Step =
  | 'menu'
  | 'rf-warning'
  | 'rf-select'
  | 'rf-agents'
  | 'pick-pod'
  | 'pick-agent'
  | 'size-select'
  | 'running';

const SIZE_PRESETS = ['5Gi', '10Gi', '20Gi', '50Gi', '100Gi', 'Personalizado'];

export const ReconfigureModal: React.FC<ReconfigureModalProps> = ({
  cluster,
  nodes,
  namespaceMeta,
  onDone,
  onCancel,
}) => {
  const isSingleReplica = cluster.members.length <= 1;

  const menuItems = useMemo(
    () => [
      {
        id: 'replicas' as const,
        label: `Cambiar número de réplicas (actual: ${cluster.replicationFactor})`,
        detail:
          'Migra el clúster a un nuevo replication_factor copiando objetos por S3 y limpiando el anterior.',
      },
      {
        id: 'agent' as const,
        label: isSingleReplica
          ? 'Cambiar clúster de agente'
          : `Cambiar agente de pods en réplica (${cluster.members.length} pods, uno por uno)`,
        detail: isSingleReplica
          ? 'Traslada Garage a otro agente disponible sin perder buckets ni keys.'
          : 'Muestra cada pod miembro y permite trasladarlo individualmente a otro agente.',
      },
      {
        id: 'size' as const,
        label: `Cambiar tamaño de almacenamiento (actual: ${cluster.dataSize})`,
        detail: 'Actualiza la capacidad en el layout de Garage y metadatos del clúster.',
      },
    ],
    [cluster.replicationFactor, cluster.members.length, cluster.dataSize, isSingleReplica],
  );

  const [step, setStep] = useState<Step>('menu');
  const [menuCursor, setMenuCursor] = useState(0);
  const [includeControlPlane, setIncludeControlPlane] = useState(false);

  // RF state
  const [targetRf, setTargetRf] = useState(
    cluster.replicationFactor === 1 ? 2 : 1,
  );
  const [rfAgentCursor, setRfAgentCursor] = useState(0);
  const [rfSelectedAgents, setRfSelectedAgents] = useState<string[]>([]);

  // Move agent state
  const [podCursor, setPodCursor] = useState(0);
  const [chosenMember, setChosenMember] = useState<GaragePodMember | null>(
    cluster.members[0] ?? null,
  );
  const [agentCursor, setAgentCursor] = useState(0);

  // Size state
  const [sizeCursor, setSizeCursor] = useState(1);
  const [customSize, setCustomSize] = useState(cluster.dataSize);
  const [editingCustom, setEditingCustom] = useState(false);

  // Progress state
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [runTitle, setRunTitle] = useState('');
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [runDone, setRunDone] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runSummary, setRunSummary] = useState<string | null>(null);

  const eligibilityList = useMemo(() => {
    const base = computeAgentEligibility(nodes, namespaceMeta?.nodeSelector, {
      includeControlPlane,
    });
    if (base.length === 0 && !includeControlPlane) {
      return computeAgentEligibility(nodes, namespaceMeta?.nodeSelector, {
        includeControlPlane: true,
      });
    }
    return base;
  }, [nodes, namespaceMeta?.nodeSelector, includeControlPlane]);

  const eligibleAgents = useMemo(
    () => eligibilityList.filter((e) => e.eligible),
    [eligibilityList],
  );

  const maxRf = Math.max(1, eligibleAgents.length);

  const startMoveAgent = (member: GaragePodMember, targetAgent: string) => {
    setRunTitle(
      `Trasladando ${member.podName} → ${targetAgent}`,
    );
    setProgress(null);
    setRunDone(false);
    setRunError(null);
    setRunSummary(null);
    setStep('running');

    moveMemberToAgent(cluster, member, targetAgent, (u) => setProgress(u))
      .then((res) => {
        setRunSummary(
          `Pod trasladado a "${targetAgent}" (${res.newPodName}) y limpieza completada.`,
        );
        setRunDone(true);
      })
      .catch((err) => {
        setRunError(err instanceof Error ? err.message : String(err));
      });
  };

  const startRfMigration = (replicas: number, agents: string[]) => {
    setRunTitle(
      `Reconfigurando réplicas de "${cluster.name}" (${cluster.replicationFactor} → ${replicas})`,
    );
    setProgress(null);
    setRunDone(false);
    setRunError(null);
    setRunSummary(null);
    setStep('running');

    changeReplicationFactor(cluster, replicas, agents, (u) => setProgress(u))
      .then((res) => {
        setRunSummary(
          `Clúster migrado a ${replicas} réplica(s) · ${res.bucketsSynced} bucket(s), ${res.objectsSynced} objeto(s) sincronizados · nuevo idLabel: ${res.newLabelId}`,
        );
        setRunDone(true);
      })
      .catch((err) => {
        setRunError(err instanceof Error ? err.message : String(err));
      });
  };

  const startResize = (newSize: string) => {
    setRunTitle(`Actualizando tamaño de "${cluster.name}" → ${newSize}`);
    setProgress(null);
    setRunDone(false);
    setRunError(null);
    setRunSummary(null);
    setStep('running');

    resizeClusterStorage(cluster, newSize, (u) => setProgress(u))
      .then((res) => {
        setRunSummary(
          res.warning
            ? `Capacidad de Garage actualizada a ${newSize}. ${res.warning}`
            : `Tamaño actualizado a ${newSize}.`,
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
        if (runDone && runSummary) onDone(runSummary);
        else onCancel();
      }
      return;
    }

    if (key.escape) {
      if (editingCustom) {
        setEditingCustom(false);
        return;
      }
      setErrorMsg(null);
      if (step === 'menu') {
        onCancel();
      } else if (step === 'rf-warning' || step === 'pick-pod' || step === 'size-select') {
        setStep('menu');
      } else if (step === 'rf-select') {
        setStep('rf-warning');
      } else if (step === 'rf-agents') {
        setStep('rf-select');
      } else if (step === 'pick-agent') {
        setStep(isSingleReplica ? 'menu' : 'pick-pod');
      }
      return;
    }

    if (step === 'menu') {
      if (key.upArrow || input === 'k') {
        setMenuCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setMenuCursor((c) => Math.min(menuItems.length - 1, c + 1));
      } else if (key.return) {
        if (cluster.paused) {
          setErrorMsg(
            'El clúster está pausado. Reanúdalo primero con (p) para reconfigurar.',
          );
          return;
        }
        const chosen = menuItems[menuCursor];
        if (!chosen) return;
        setErrorMsg(null);
        if (chosen.id === 'replicas') {
          setStep('rf-warning');
        } else if (chosen.id === 'agent') {
          if (isSingleReplica) {
            setChosenMember(cluster.members[0] ?? null);
            setAgentCursor(0);
            setStep('pick-agent');
          } else {
            setPodCursor(0);
            setStep('pick-pod');
          }
        } else if (chosen.id === 'size') {
          setStep('size-select');
        }
      }
      return;
    }

    if (step === 'rf-warning') {
      if (key.return) {
        const defaultTarget =
          cluster.replicationFactor === 1 ? Math.min(2, maxRf) : 1;
        setTargetRf(defaultTarget);
        setErrorMsg(null);
        setStep('rf-select');
      }
      return;
    }

    if (step === 'rf-select') {
      if (key.upArrow || key.rightArrow || input === '+' || input === 'k') {
        setTargetRf((r) => Math.min(maxRf, r + 1));
        setErrorMsg(null);
      } else if (key.downArrow || key.leftArrow || input === '-' || input === 'j') {
        setTargetRf((r) => Math.max(1, r - 1));
        setErrorMsg(null);
      } else if (input === 'c' || input === 'C') {
        setIncludeControlPlane((prev) => !prev);
      } else if (key.return) {
        if (targetRf === cluster.replicationFactor) {
          setErrorMsg(
            `El clúster ya tiene ${targetRf} réplica(s). Elige un valor distinto (o pulsa c para incluir control-plane si faltan nodos).`,
          );
          return;
        }
        if (eligibleAgents.length < targetRf) {
          setErrorMsg(
            `Solo hay ${eligibleAgents.length} agente(s) elegible(s). Pulsa (c) para incluir control-plane.`,
          );
          return;
        }
        setRfSelectedAgents(
          eligibleAgents.slice(0, targetRf).map((e) => e.agent.name),
        );
        setRfAgentCursor(0);
        setErrorMsg(null);
        setStep('rf-agents');
      }
      return;
    }

    if (step === 'rf-agents') {
      if (key.upArrow || input === 'k') {
        setRfAgentCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setRfAgentCursor((c) =>
          Math.min(Math.max(0, eligibilityList.length - 1), c + 1),
        );
      } else if (input === 'c' || input === 'C') {
        setIncludeControlPlane((prev) => !prev);
      } else if (input === ' ') {
        const entry = eligibilityList[rfAgentCursor];
        if (!entry || !entry.eligible) return;
        const name = entry.agent.name;
        setRfSelectedAgents((prev) => {
          if (prev.includes(name)) return prev.filter((a) => a !== name);
          if (targetRf === 1) return [name];
          if (prev.length >= targetRf) return [...prev.slice(1), name];
          return [...prev, name];
        });
        setErrorMsg(null);
      } else if (key.return) {
        if (rfSelectedAgents.length !== targetRf) {
          setErrorMsg(
            `Selecciona exactamente ${targetRf} agente(s) (actual: ${rfSelectedAgents.length}).`,
          );
          return;
        }
        startRfMigration(targetRf, rfSelectedAgents);
      }
      return;
    }

    if (step === 'pick-pod') {
      if (key.upArrow || input === 'k') {
        setPodCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setPodCursor((c) =>
          Math.min(Math.max(0, cluster.members.length - 1), c + 1),
        );
      } else if (key.return) {
        const m = cluster.members[podCursor];
        if (!m) return;
        setChosenMember(m);
        setAgentCursor(0);
        setErrorMsg(null);
        setStep('pick-agent');
      }
      return;
    }

    if (step === 'pick-agent') {
      if (key.upArrow || input === 'k') {
        setAgentCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setAgentCursor((c) =>
          Math.min(Math.max(0, eligibilityList.length - 1), c + 1),
        );
      } else if (input === 'c' || input === 'C') {
        setIncludeControlPlane((prev) => !prev);
      } else if (key.return && chosenMember) {
        const entry = eligibilityList[agentCursor];
        if (!entry) return;
        const currentAgent = chosenMember.scheduledNode ?? chosenMember.targetAgent;
        if (!entry.eligible) {
          setErrorMsg(entry.disabledReason ?? 'Agente no elegible.');
          return;
        }
        if (entry.agent.name === currentAgent) {
          setErrorMsg(
            `El pod ya está desplegado en "${currentAgent}". Elige otro agente.`,
          );
          return;
        }
        startMoveAgent(chosenMember, entry.agent.name);
      }
      return;
    }

    if (step === 'size-select') {
      if (editingCustom) {
        if (key.return) {
          const check = validateStorageSize(customSize);
          if (!check.valid) {
            setErrorMsg(check.error ?? 'Tamaño inválido.');
            return;
          }
          startResize(customSize.trim());
          return;
        }
        if (key.backspace || key.delete) {
          setCustomSize((prev) => prev.slice(0, -1));
          setErrorMsg(null);
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1) {
          setCustomSize((prev) => prev + input);
          setErrorMsg(null);
        }
        return;
      }

      if (key.upArrow || input === 'k') {
        setSizeCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setSizeCursor((c) => Math.min(SIZE_PRESETS.length - 1, c + 1));
      } else if (key.return) {
        const chosen = SIZE_PRESETS[sizeCursor];
        if (chosen === 'Personalizado') {
          setEditingCustom(true);
          setErrorMsg(null);
          return;
        }
        if (chosen) startResize(chosen);
      }
    }
  });

  if (step === 'running') {
    return (
      <ProgressView
        title={runTitle}
        progress={progress}
        done={runDone}
        error={runError}
        summary={runSummary}
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={step === 'rf-warning' ? 'yellow' : 'cyan'}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color={step === 'rf-warning' ? 'yellow' : 'cyan'}>
        Reconfigurar "{cluster.name}" ({cluster.namespace})
      </Text>

      {step === 'menu' ? (
        <Box flexDirection="column" marginTop={1}>
          {menuItems.map((item, idx) => {
            const selected = idx === menuCursor;
            return (
              <Box key={item.id} flexDirection="column" marginBottom={1}>
                <Text color={selected ? 'cyan' : undefined} bold={selected}>
                  {selected ? '▸ ' : '  '}
                  {item.label}
                </Text>
                <Text dimColor>    {item.detail}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {step === 'rf-warning' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            ⚠ Advertencia antes de cambiar el número de réplicas (replication_factor)
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text>• Garage no permite cambiar replication_factor en caliente.</Text>
            <Text>• Se creará un nuevo clúster Garage temporal en los agentes destino con zonas distintas.</Text>
            <Text>• Se recrearán buckets, se importarán tus keys/permisos y se sincronizarán todos los objetos por S3.</Text>
            <Text>• Pausa escrituras activas durante la migración y asegúrate de tener espacio libre suficiente en disco.</Text>
            <Text>• Al validar la sincronización, el Service estable apuntará al nuevo clúster y se limpiará el anterior.</Text>
          </Box>
          <Box marginTop={1}>
            <Text bold color="green">
              Pulsa Enter para continuar al selector de réplicas, o Esc para cancelar.
            </Text>
          </Box>
        </Box>
      ) : null}

      {step === 'rf-select' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Selector de réplicas (actual: {cluster.replicationFactor} · agentes elegibles: {eligibleAgents.length}):
          </Text>
          <Box marginTop={1}>
            <Text bold color="cyan">
              ◀  {targetRf} réplica{targetRf > 1 ? 's' : ''} (RF={targetRf})  ▶
            </Text>
          </Box>
          <Text dimColor>
            Usa ↑/↓ o ←/→ para cambiar · (c) {includeControlPlane ? 'excluir' : 'incluir'} control-plane · Enter para elegir agentes.
          </Text>
        </Box>
      ) : null}

      {step === 'rf-agents' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Elige {targetRf} agente(s) distintos para las nuevas réplicas (Espacio para marcar · {rfSelectedAgents.length}/{targetRf}):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {eligibilityList.map((entry, idx) => {
              const focused = idx === rfAgentCursor;
              const checked = rfSelectedAgents.includes(entry.agent.name);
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
                    ({entry.agent.roles.join(',')})
                    {entry.disabledReason ? ` — ${entry.disabledReason}` : ''}
                  </Text>
                </Text>
              );
            })}
          </Box>
          <Text dimColor>
            Pulsa Enter para iniciar la migración con barra de progreso.
          </Text>
        </Box>
      ) : null}

      {step === 'pick-pod' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>Selecciona el pod en réplica que deseas cambiar de agente (uno por uno):</Text>
          <Box flexDirection="column" marginTop={1}>
            {cluster.members.map((m, idx) => {
              const selected = idx === podCursor;
              const agent = m.scheduledNode ?? m.targetAgent;
              return (
                <Text
                  key={m.statefulSetName}
                  color={selected ? 'cyan' : undefined}
                  bold={selected}
                >
                  {selected ? '▸ ' : '  '}
                  {m.podName}{' '}
                  <Text color="green">@{agent}</Text>{' '}
                  <Text dimColor>
                    ({m.zone} · {m.ready ? 'Ready' : m.phase})
                  </Text>
                </Text>
              );
            })}
          </Box>
        </Box>
      ) : null}

      {step === 'pick-agent' && chosenMember ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Selecciona el nuevo agente destino para{' '}
            <Text bold color="cyan">
              {chosenMember.podName}
            </Text>{' '}
            (actual: {chosenMember.scheduledNode ?? chosenMember.targetAgent}):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {eligibilityList.map((entry, idx) => {
              const focused = idx === agentCursor;
              const currentAgent =
                chosenMember.scheduledNode ?? chosenMember.targetAgent;
              const isCurrent = entry.agent.name === currentAgent;
              const disabled = !entry.eligible || isCurrent;
              return (
                <Text
                  key={entry.agent.name}
                  color={
                    disabled ? 'gray' : focused ? 'cyan' : undefined
                  }
                  bold={focused}
                >
                  {focused ? '▸ ' : '  '}
                  {entry.agent.name}{' '}
                  <Text dimColor>
                    ({entry.agent.roles.join(',')}) · {entry.agent.internalIp}
                    {isCurrent
                      ? ' [Actual]'
                      : entry.disabledReason
                        ? ` — ${entry.disabledReason}`
                        : ''}
                  </Text>
                </Text>
              );
            })}
          </Box>
          <Text dimColor>
            (c) {includeControlPlane ? 'ocultar' : 'mostrar'} control-plane · Enter para iniciar traslado con barra de carga.
          </Text>
        </Box>
      ) : null}

      {step === 'size-select' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Selecciona el nuevo tamaño de datos (actual: <Text bold>{cluster.dataSize}</Text>):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {SIZE_PRESETS.map((preset, idx) => {
              const selected = idx === sizeCursor;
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
          {editingCustom ? (
            <Box marginTop={1}>
              <Text>Tamaño personalizado (ej. 25Gi): </Text>
              <Text bold color="yellow">
                {customSize}
                <Text inverse> </Text>
              </Text>
            </Box>
          ) : null}
        </Box>
      ) : null}

      {errorMsg ? (
        <Box marginTop={1}>
          <Text color="red">✗ {errorMsg}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>(Enter) Confirmar · (Esc) Volver</Text>
      </Box>
    </Box>
  );
};
