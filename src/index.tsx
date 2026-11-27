#!/usr/bin/env node
import React from 'react';
import { render } from 'ink';
import { App } from './App.js';
import { listGarageClusters } from './services/clusters.js';
import { runPreFlight } from './services/preflight.js';

const ALT_SCREEN_ENTER = '\x1b[?1049h\x1b[H';
const ALT_SCREEN_LEAVE = '\x1b[?1049l';

function printHelp(): void {
  console.log(`k3g — Gestor TUI de clústeres Garage (S3) en k3s (tsure.io/*)

Uso:
  k3g            Abre la interfaz interactiva (TUI)
  k3g --check    Ejecuta la validación pre-flight y resume los clústeres sin abrir TUI
  k3g --help     Muestra esta ayuda
`);
}

async function runCheckMode(): Promise<void> {
  const result = await runPreFlight();
  for (const step of result.steps) {
    const icon =
      step.status === 'ok'
        ? '✓'
        : step.status === 'warn'
          ? '⚠'
          : step.status === 'error'
            ? '✗'
            : '○';
    console.log(
      `${icon} ${step.label}${step.detail ? ` — ${step.detail}` : ''}`,
    );
    if (step.hint) {
      console.log(`  ↳ ${step.hint}`);
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
    return;
  }

  const clusters = await listGarageClusters(result.nodes);
  console.log(`\nClústeres Garage gestionados (tsure.io/k3g=true): ${clusters.length}`);
  for (const c of clusters) {
    const podsSummary = c.members
      .map((m) => `${m.podName}@${m.scheduledNode ?? m.targetAgent}`)
      .join(', ');
    console.log(
      `  - ${c.name} (ns: ${c.namespace}, labelId: ${c.labelId}) | ${c.health} | ${c.readyReplicas}/${c.desiredReplicas} RF=${c.replicationFactor} | ${c.dataSize} | ${c.exposureType} | pods: ${podsSummary || '-'}`,
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }
  if (args.includes('--check') || args.includes('-c')) {
    await runCheckMode();
    return;
  }

  let restored = false;
  const restoreScreen = () => {
    if (restored) return;
    restored = true;
    if (process.stdout.isTTY) {
      process.stdout.write(ALT_SCREEN_LEAVE);
    }
  };

  if (process.stdout.isTTY) {
    process.stdout.write(ALT_SCREEN_ENTER);
  }

  process.once('SIGINT', () => {
    restoreScreen();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    restoreScreen();
    process.exit(0);
  });
  process.once('exit', restoreScreen);

  try {
    const instance = render(<App />);
    await instance.waitUntilExit();
  } finally {
    restoreScreen();
  }
}

void main().catch((err) => {
  if (process.stdout.isTTY) {
    process.stdout.write(ALT_SCREEN_LEAVE);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
