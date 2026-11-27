const SLIDES = [
  {
    id: 'dashboard',
    tab: 'Dashboard',
    badge: 'Vista principal · refresco cada 5s',
    title: 'Dashboard en vivo de clústeres Garage S3',
    file: './images/dashboard.png',
    terminalTitle: 'k3g — Dashboard principal (tsure.io/k3g=true)',
    description:
      'Muestra todos los clústeres Garage gestionados en el clúster k3s con su namespace, LABEL ID, estado en tiempo real, réplicas/RF, tamaño y modo de exposición.',
    points: [
      'Refresco automático cada 5 segundos y actualización manual inmediata con (u).',
      'La barra de shortcuts se muestra exclusivamente en el dashboard principal para evitar confusión dentro de modales.',
      'Compatible con múltiples clústeres Garage aislados por tsure.io/k3g-<id>=true.',
    ],
  },
  {
    id: 'preflight',
    tab: 'Pre-Flight',
    badge: 'Validación inicial · --check',
    title: 'Comprobación de entorno antes de operar',
    file: './images/preflight.png',
    terminalTitle: 'k3g — Validación Pre-Flight',
    description:
      'Antes de habilitar el dashboard, k3g verifica kubectl, contexto activo, versión de k3s, agentes worker Ready, permisos RBAC y namespaces elegibles.',
    points: [
      'Ejecutable también sin TUI mediante k3g --check para CI o diagnósticos rápidos.',
      'Detecta namespaces gestionados por k3access y oculta automáticamente los de sistema.',
      'Avisa al instante si falta algún permiso RBAC o si no hay agentes Ready.',
    ],
  },
  {
    id: 'create',
    tab: 'Nuevo clúster (n)',
    badge: 'Atajo: n',
    title: 'Asistente de creación de 7 pasos con rollback',
    file: './images/create-cluster.png',
    terminalTitle: 'k3g — Crear nuevo clúster Garage',
    description:
      'Guía paso a paso: Nombre (DNS-1123), Namespace, Réplicas (RF), Agentes compatibles, Tamaño (datos y metadata), Bucket inicial y clave RWO opcional.',
    points: [
      'Despliega 1 StatefulSet por réplica/zona con PVCs local-path independientes.',
      'Inyecta rpc_secret y admin_token por stdin sin exponer secretos en argumentos.',
      'Si el despliegue falla a mitad, ejecuta rollback automático limpiando recursos y labels.',
    ],
  },
  {
    id: 'inspect',
    tab: 'Pods y Agentes (Enter)',
    badge: 'Atajo: Enter',
    title: 'Inspección detallada de pods, zonas y URLs',
    file: './images/inspect-pods.png',
    terminalTitle: 'k3g — Inspección de pods y agentes',
    description:
      'Muestra cada miembro del clúster Garage: nombre del pod, agente donde corre, zona asignada (zona-0, zona-1...), IP interna y endpoints DNS/IP.',
    points: [
      'Confirma visualmente en qué agente worker reside cada réplica y su estado Ready.',
      'Muestra las URLs efectivas según el modo de exposición actual (Closed, ClusterIP o NodePort).',
    ],
  },
  {
    id: 'reconfigure',
    tab: 'Reconfigurar (r)',
    badge: 'Atajo: r',
    title: 'Cambio de agente, réplicas/RF y tamaño sin pérdida',
    file: './images/reconfigure.png',
    terminalTitle: 'k3g — Reconfigurar clúster Garage',
    description:
      'Permite trasladar pods entre agentes (individualmente o pod por pod), cambiar el factor de replicación (RF) migrando buckets, claves y objetos, o ajustar el tamaño.',
    points: [
      'Traslado de agente: nuevo miembro, node connect, layout apply, espera de resync en worker list y limpieza.',
      'Cambio de RF: nueva generación con nuevo rpc_secret, importación de keys y copia verificada por S3 SigV4 puro.',
      'Barra de progreso paso a paso en tiempo real.',
    ],
  },
  {
    id: 'access-keys',
    tab: 'Claves y permisos (a)',
    badge: 'Atajo: a → Claves',
    title: 'Gestión unificada de claves de acceso y permisos',
    file: './images/access-keys.png',
    terminalTitle: 'k3g — Claves de acceso y permisos por bucket',
    description:
      'Lista todas las claves del clúster con el resumen de sus buckets autorizados. Pulsa Enter sobre una clave para editar permisos R/W/O en borrador.',
    points: [
      'Crea nuevas claves con (n) o elimínalas de forma confirmada con (x).',
      'Las teclas (r), (w) y (o) marcan cambios pendientes (* pendiente) y solo Enter los aplica.',
    ],
  },
  {
    id: 'access-exposure',
    tab: 'Exposición (a)',
    badge: 'Atajo: a → Exposición',
    title: 'Selector de exposición, URLs, .env y Credenciales',
    file: './images/access-exposure.png',
    terminalTitle: 'k3g — Exposición, URLs y Credenciales',
    description:
      'Alterna en caliente entre Closed, Privado (ClusterIP) y NodePort-Local, copia las URLs DNS o por IP del nodo, exporta .env y lista los buckets en Credenciales.',
    points: [
      '←/→ seleccionan el modo borrador y únicamente Enter aplica el cambio en Kubernetes.',
      'La sección Credenciales lista cada bucket con sus claves autorizadas.',
    ],
  },
  {
    id: 'access-connect',
    tab: 'Conexión bucket',
    badge: 'Exposición → Enter en bucket',
    title: 'Modal de datos de conexión en lista por bucket',
    file: './images/access-bucket-connect.png',
    terminalTitle: 'k3g — Datos de conexión del bucket',
    description:
      'Presenta en lista navegable todo lo necesario para conectar desde otra app (SDK S3, boto3, Rclone UI, stu, MinIO client) con copia rápida mediante Enter.',
    points: [
      'Incluye Endpoint IP/DNS, Bucket, Región (garage), Force Path Style, Access Key ID y Secret Access Key.',
      'El Secret Access Key se mantiene enmascarado hasta situar el selector encima.',
      'Si el bucket tiene varias claves autorizadas, permite alternar entre ellas con ←/→ y exportar .env directo.',
    ],
  },
  {
    id: 'buckets',
    tab: 'Buckets (k)',
    badge: 'Atajo: k',
    title: 'Carpetas S3, permisos y borrado forzado seguro',
    file: './images/buckets.png',
    terminalTitle: 'k3g — Gestión de buckets S3',
    description:
      'Administra todos los buckets del clúster viendo archivos, espacio consumido y claves autorizadas, con gestión inline de permisos y copia de ruta S3.',
    points: [
      'Crea buckets con (n), copia su ruta con (c) y edita permisos de claves con Enter.',
      'Al eliminar un bucket con archivos, muestra advertencia roja y permite vaciar objetos/uploads vía S3 confirmando el nombre exacto.',
    ],
  },
  {
    id: 'backup',
    tab: 'Backup local (b)',
    badge: 'Atajo: b',
    title: 'Respaldo completo a tu máquina local',
    file: './images/backup.png',
    terminalTitle: 'k3g — Backup local S3',
    description:
      'Descarga manifest.json (buckets y permisos) junto con todos los objetos S3 a ./backups/<cluster>-<timestamp>/ sin depender de rclone ni aws-cli.',
    points: [
      'Funciona incluso con el clúster en modo Closed abriendo un kubectl port-forward temporal.',
      'Arquitectura extensible (BACKUP_PROVIDERS) lista para añadir nuevos destinos en el futuro.',
    ],
  },
  {
    id: 'labels',
    tab: 'Labels (l)',
    badge: 'Atajo: l',
    title: 'Auditoría visual de agentes y labels tsure.io/*',
    file: './images/labels.png',
    terminalTitle: 'k3g — Panel de agentes y labels',
    description:
      'Inspecciona los nodos worker del clúster y sus etiquetas, resaltando automáticamente el LABEL ID del clúster Garage seleccionado.',
    points: [
      'Alterna la visibilidad de labels internos del sistema con la tecla (s).',
      'Permite comprobar de un vistazo el contrato compartido con k3access, klared y kpg.',
    ],
  },
  {
    id: 'delete',
    tab: 'Eliminar (x)',
    badge: 'Atajo: x',
    title: 'Eliminación segura con backup previo opcional',
    file: './images/delete-cluster.png',
    terminalTitle: 'k3g — Eliminar clúster Garage',
    description:
      'Ofrece hacer un backup local antes de destruir datos, exige escribir el nombre exacto del clúster y retira todos los recursos, PVCs y labels.',
    points: [
      'Limpia StatefulSets, Services, ConfigMap, Secret y PVCs asociados.',
      'Retira tsure.io/k3g-<id> de nodos y namespace para dejarlo libre en k3access.',
    ],
  },
];

let currentIndex = 0;

const tabsContainer = document.getElementById('gallery-tabs');
const thumbStrip = document.getElementById('thumb-strip');
const stageImg = document.getElementById('stage-img');
const stageTerminalTitle = document.getElementById('stage-terminal-title');
const stageBadge = document.getElementById('stage-badge');
const stageTitle = document.getElementById('stage-title');
const stageDesc = document.getElementById('stage-desc');
const stagePoints = document.getElementById('stage-points');
const stageZoomTrigger = document.getElementById('stage-zoom-trigger');
const heroZoomTrigger = document.getElementById('hero-zoom-trigger');

const lightbox = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxCaption = document.getElementById('lightbox-caption');
const lightboxClose = document.getElementById('lightbox-close');
const lightboxPrev = document.getElementById('lightbox-prev');
const lightboxNext = document.getElementById('lightbox-next');

function renderGallery(index) {
  currentIndex = (index + SLIDES.length) % SLIDES.length;
  const slide = SLIDES[currentIndex];

  stageImg.src = slide.file;
  stageImg.alt = slide.title;
  stageTerminalTitle.textContent = slide.terminalTitle;
  stageBadge.textContent = slide.badge;
  stageTitle.textContent = slide.title;
  stageDesc.textContent = slide.description;

  stagePoints.innerHTML = '';
  for (const point of slide.points) {
    const li = document.createElement('li');
    li.textContent = point;
    stagePoints.appendChild(li);
  }

  document.querySelectorAll('#gallery-tabs .gallery-tab').forEach((btn, idx) => {
    btn.classList.toggle('active', idx === currentIndex);
    btn.setAttribute('aria-selected', idx === currentIndex ? 'true' : 'false');
  });

  document.querySelectorAll('.thumb-btn').forEach((btn, idx) => {
    btn.classList.toggle('active', idx === currentIndex);
  });

  if (lightbox.classList.contains('open')) {
    lightboxImg.src = slide.file;
    lightboxImg.alt = slide.title;
    lightboxCaption.textContent = `${currentIndex + 1}/${SLIDES.length} — ${slide.title}`;
  }
}

function openLightbox(index) {
  renderGallery(index);
  const slide = SLIDES[currentIndex];
  lightboxImg.src = slide.file;
  lightboxImg.alt = slide.title;
  lightboxCaption.textContent = `${currentIndex + 1}/${SLIDES.length} — ${slide.title}`;
  lightbox.classList.add('open');
  lightbox.setAttribute('aria-hidden', 'false');
}

function closeLightbox() {
  lightbox.classList.remove('open');
  lightbox.setAttribute('aria-hidden', 'true');
}

SLIDES.forEach((slide, idx) => {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.className = 'gallery-tab';
  tab.textContent = slide.tab;
  tab.setAttribute('role', 'tab');
  tab.addEventListener('click', () => renderGallery(idx));
  tabsContainer.appendChild(tab);

  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'thumb-btn';
  thumb.title = slide.title;
  thumb.innerHTML = `<img src="${slide.file}" alt="${slide.title}" loading="lazy" />`;
  thumb.addEventListener('click', () => renderGallery(idx));
  thumbStrip.appendChild(thumb);
});

stageZoomTrigger.addEventListener('click', () => openLightbox(currentIndex));
heroZoomTrigger.addEventListener('click', () => openLightbox(0));
lightboxClose.addEventListener('click', closeLightbox);
lightboxPrev.addEventListener('click', () => renderGallery(currentIndex - 1));
lightboxNext.addEventListener('click', () => renderGallery(currentIndex + 1));

lightbox.addEventListener('click', (e) => {
  if (e.target === lightbox) closeLightbox();
});

document.addEventListener('keydown', (e) => {
  if (!lightbox.classList.contains('open')) return;
  if (e.key === 'Escape') closeLightbox();
  if (e.key === 'ArrowRight') renderGallery(currentIndex + 1);
  if (e.key === 'ArrowLeft') renderGallery(currentIndex - 1);
});

renderGallery(0);

// Interactive Garage Quorum & Agent Affinity Simulator
const simAgent1 = document.getElementById('sim-agent1');
const simAgent2 = document.getElementById('sim-agent2');
const simAgent3 = document.getElementById('sim-agent3');
const simNsSelector = document.getElementById('sim-ns-selector');
const simRf = document.getElementById('sim-rf');
const simResult = document.getElementById('sim-result');

function updateSimulator() {
  const agents = [
    { name: 'k3s-agent1', ready: simAgent1.checked },
    { name: 'k3s-agent2', ready: simAgent2.checked },
    { name: 'k3s-agent3', ready: simAgent3.checked },
  ];
  const nsSel = simNsSelector.value;
  const rf = Number(simRf.value);

  const eligible = agents.filter((a) => {
    if (!a.ready) return false;
    if (nsSel !== 'any' && a.name !== nsSel) return false;
    return true;
  });

  if (eligible.length < rf) {
    simResult.className = 'sim-result blocked';
    simResult.innerHTML =
      `<strong>✗ INSUFICIENTES AGENTES — Requiere ${rf} agente(s) Ready, solo hay ${eligible.length} elegible(s)</strong>` +
      '<ul>' +
      (nsSel !== 'any'
        ? `<li>El namespace está restringido a <code>${nsSel}</code> (tsure.io/node-selector de k3access).</li>`
        : '<li>Cada réplica de Garage necesita su propio agente y zona distinta para replicación real.</li>') +
      '<li>k3g valida esta intersección antes de desplegar para evitar pods Pending.</li>' +
      '</ul>';
    return;
  }

  const chosen = eligible.slice(0, rf).map((a, i) => `${a.name} (zona-${i})`);

  if (rf === 1) {
    simResult.className = 'sim-result audit';
    simResult.innerHTML =
      `<strong>⚠ RF=1 LISTO: ${chosen.join(', ')}</strong>` +
      '<ul>' +
      '<li>Todo el almacenamiento vive en un único agente (sin redundancia si ese nodo cae).</li>' +
      '<li>Puedes moverlo a otro agente o subir a RF=2/3 más adelante con (r) Reconfigurar.</li>' +
      '</ul>';
    return;
  }

  if (rf === 2) {
    simResult.className = 'sim-result allowed';
    simResult.innerHTML =
      `<strong>✓ RF=2 LISTO: ${chosen.join(' · ')}</strong>` +
      '<ul>' +
      '<li>Replicación peer-to-peer en 2 zonas distintas (sin nodo maestro).</li>' +
      '<li>Si cae 1 agente, tus archivos siguen íntegros y legibles (escritura requiere 2/2).</li>' +
      '</ul>';
    return;
  }

  simResult.className = 'sim-result allowed';
  simResult.innerHTML =
    `<strong>✓ RF=3 ALTA DISPONIBILIDAD: ${chosen.join(' · ')}</strong>` +
    '<ul>' +
    '<li>Replicación peer-to-peer en 3 zonas distintas (quórum de 2 de 3).</li>' +
    '<li>Si cae 1 agente completo, el clúster sigue leyendo y escribiendo sin interrupción.</li>' +
    '</ul>';
}

[simAgent1, simAgent2, simAgent3, simNsSelector, simRf].forEach((el) =>
  el.addEventListener('change', updateSimulator),
);
updateSimulator();

// Install tabs
const installTabs = document.querySelectorAll('[data-install-tab]');
const installPanels = document.querySelectorAll('[data-install-panel]');

installTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.getAttribute('data-install-tab');
    installTabs.forEach((btn) => {
      const active = btn === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    installPanels.forEach((panel) => {
      panel.classList.toggle(
        'active',
        panel.getAttribute('data-install-panel') === target,
      );
    });
  });
});

// Copy buttons
document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const targetId = btn.getAttribute('data-copy-target');
    const targetEl = document.getElementById(targetId);
    if (!targetEl) return;
    try {
      await navigator.clipboard.writeText(targetEl.textContent.trim());
      const prev = btn.textContent;
      btn.textContent = '✓ Copiado';
      setTimeout(() => {
        btn.textContent = prev;
      }, 1600);
    } catch {
      btn.textContent = 'Error al copiar';
    }
  });
});
