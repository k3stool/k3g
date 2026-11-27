# Garage en k3s: guía de migraciones

Esta guía cubre dos procedimientos:

1. **Cambiar Garage de nodo** (factor de replicación 1 se mantiene): método A.
2. **Pasar de 1 a 2 réplicas**: opción 1 (Garage nuevo + copia por S3).

> **Nota:** los comandos de `garage` pueden variar un poco entre versiones (por ejemplo, entre v1.x y v2.x). Verifica la sintaxis con `garage --help` y la documentación oficial de la versión que instales antes de ejecutar nada sobre datos que importen.

## Convenciones usadas

| Elemento | Valor de ejemplo |
|---|---|
| Namespace del Garage actual | `garage` |
| Nodo k3s actual | `k3s-agent1` |
| Nodo k3s destino | `k3s-agent2` |
| Pod actual de Garage | `garage-0` |
| Puerto RPC de Garage | `3901` |
| Puerto API S3 | `3900` |
| Región S3 | `garage` |

Cambia estos valores por los reales.

---

# Parte 1: Cambiar de nodo (método A)

**Objetivo:** mover Garage de `k3s-agent1` a `k3s-agent2`, manteniendo `replication_factor = 1`, sin perder buckets, keys ni objetos.

**Idea:** no se crea un clúster nuevo. Se **agrega un nodo** al mismo clúster de Garage, se **quita el viejo** del layout y Garage mueve los datos solo.

## Requisitos previos

- Garage actual funcionando, con layout aplicado.
- Espacio libre en `k3s-agent2` para todos los datos actuales.
- Acceso a `kubectl` y al CLI de Garage (`kubectl exec` dentro del pod).
- El `rpc_secret` actual (guardado en un `Secret`). El nodo nuevo **debe usar el mismo**.

## Pasos

### 1. Revisar el estado actual

```bash
kubectl -n garage exec -it garage-0 -- /garage status
kubectl -n garage exec -it garage-0 -- /garage layout show
kubectl -n garage exec -it garage-0 -- /garage stats
```

Anota el **ID del nodo viejo** y cuántos datos tiene.

### 2. Etiquetar el nodo destino

```bash
kubectl label node k3s-agent2 storage=garage
```

### 3. Desplegar el segundo pod de Garage en el nuevo agente

- Mismo `rpc_secret` que el actual (reutiliza el mismo `Secret`).
- Mismo `replication_factor = 1` en `garage.toml`.
- Un **volumen propio** para metadata y otro para datos (no compartidos con el pod viejo).
- `nodeSelector` o `nodeAffinity` hacia `storage=garage` **y** forzado a `k3s-agent2`. Como el nodo viejo también podría tener la etiqueta, usa una etiqueta distinta por nodo o `kubernetes.io/hostname: k3s-agent2`.
- Un nombre distinto (por ejemplo, `garage-1` en otro StatefulSet o Deployment).

Verifica que arrancó:

```bash
kubectl -n garage get pods -o wide
```

### 4. Conectar el nodo nuevo al clúster

Obtén el ID del nodo nuevo (aparece en sus logs o con `garage node id` dentro del pod) y conéctalo desde el viejo:

```bash
kubectl -n garage exec -it garage-0 -- /garage node connect <ID_NODO_NUEVO>@<IP_O_DNS_DEL_POD_NUEVO>:3901
kubectl -n garage exec -it garage-0 -- /garage status
```

Ambos nodos deben aparecer. El nuevo figurará sin rol asignado todavía.

### 5. Modificar el layout: agregar el nuevo y quitar el viejo

```bash
# Agregar el nodo nuevo (zona y capacidad)
kubectl -n garage exec -it garage-0 -- /garage layout assign -z dc1 -c 10G <ID_NODO_NUEVO>

# Quitar el nodo viejo
kubectl -n garage exec -it garage-0 -- /garage layout remove <ID_NODO_VIEJO>

# Revisar la propuesta
kubectl -n garage exec -it garage-0 -- /garage layout show
```

Si usas una sola zona, usa el mismo nombre de zona en ambos. La capacidad debe ser suficiente para todos los datos.

### 6. Aplicar el layout

```bash
kubectl -n garage exec -it garage-0 -- /garage layout apply --version <N>
```

`<N>` es la versión que indica `layout show` (si el layout actual es la versión 1, aplicas la 2).

### 7. Esperar a que termine el traslado

Garage mueve los datos en segundo plano. **No apagues el pod viejo todavía.**

```bash
kubectl -n garage exec -it garage-0 -- /garage stats
kubectl -n garage exec -it garage-0 -- /garage status
kubectl -n garage exec -it garage-0 -- /garage worker list
```

Revisa que no queden tareas de resincronización pendientes y que los datos aparezcan en el nodo nuevo.

### 8. Validar con un cliente S3

Haz una lectura y una escritura de prueba con tus credenciales actuales (no deben haber cambiado):

```bash
aws --endpoint-url http://<SERVICE_GARAGE>:3900 --region garage s3 ls
```

Comprueba que los objetos existentes se pueden descargar.

### 9. Actualizar el Service (si hace falta)

Si el `Service` seleccionaba solo el pod viejo, ajusta los selectores para que apunten al pod nuevo. Tus aplicaciones solo necesitan cambiar el endpoint si el nombre del Service cambia.

### 10. Apagar el pod viejo y limpiar

1. Reduce a 0 o elimina el pod viejo.
2. Espera unos días antes de borrar su volumen.
3. Borra el PVC y la etiqueta que ya no uses.

## Riesgos y cuidados

- **No apagues el nodo viejo antes de que termine el traslado**: con factor 1 solo hay una copia.
- Mantén el **mismo `rpc_secret`** o los nodos no se unirán.
- Metadata y datos deben tener volúmenes persistentes y estables.
- Verifica que el disco del nodo nuevo tenga espacio suficiente.

---

# Parte 2: Pasar de 1 a 2 réplicas (opción 1)

**Objetivo:** tener un Garage con `replication_factor = 2`.

**Idea:** el factor de replicación no se puede cambiar en un clúster en marcha. Se crea un **Garage nuevo (clúster nuevo)** con factor 2 y se **copian los objetos por S3**.

## Requisitos previos

- Dos nodos de k3s distintos para el Garage nuevo (por ejemplo, `k3s-agent2` y `k3s-server`, si este último no tiene taint). Si pones ambos pods en la misma VM, la réplica no te protege de perder esa VM.
- Espacio para los datos en ambos nodos nuevos.
- `rclone` o `aws cli` instalado donde harás la copia.
- Espacio y recursos para convivir con el Garage viejo durante la migración.

## Pasos

### 1. Revisar si el nodo de control acepta cargas

```bash
kubectl describe node k3s-server | grep -i taint
```

Si tiene taint, necesitarás tolerarlo en el pod o usar otro nodo.

### 2. Preparar etiquetas y namespace

```bash
kubectl create namespace garage-v2
kubectl label node k3s-agent2 storage=garage-v2
kubectl label node k3s-server storage=garage-v2
```

### 3. Crear un `rpc_secret` nuevo

El clúster nuevo **no comparte** secreto con el viejo.

```bash
openssl rand -hex 32
kubectl -n garage-v2 create secret generic garage-rpc --from-literal=rpc_secret=<VALOR_GENERADO>
```

Guarda este valor en un lugar seguro.

### 4. Configurar `garage.toml` con factor 2

Puntos clave:

```toml
replication_factor = 2
```

Además:

- `rpc_secret` leído desde el `Secret`.
- `s3_region = "garage"` (o la que prefieras, pero debe coincidir en los clientes).
- Rutas de `metadata_dir` y `data_dir` en volúmenes persistentes.

### 5. Desplegar 2 pods en nodos distintos

- Un StatefulSet con 2 réplicas (`garage-0` y `garage-1`).
- `nodeSelector` o `nodeAffinity` hacia `storage=garage-v2`.
- `podAntiAffinity` para que cada pod caiga en un nodo diferente.
- Un PVC de metadata y otro de datos por pod.
- Un `Service` headless para el RPC y un `Service` para la API S3.

```bash
kubectl -n garage-v2 get pods -o wide
```

Cada pod debe estar en un nodo diferente.

### 6. Conectar los dos nodos entre sí

```bash
kubectl -n garage-v2 exec -it garage-0 -- /garage node id
kubectl -n garage-v2 exec -it garage-1 -- /garage node id
kubectl -n garage-v2 exec -it garage-0 -- /garage node connect <ID_GARAGE_1>@<DNS_O_IP_GARAGE_1>:3901
kubectl -n garage-v2 exec -it garage-0 -- /garage status
```

Ambos deben aparecer como conectados.

### 7. Aplicar el layout con zonas distintas

Cada nodo en una **zona diferente**, para que Garage coloque las 2 copias en sitios separados.

```bash
kubectl -n garage-v2 exec -it garage-0 -- /garage layout assign -z zona-a -c 10G <ID_GARAGE_0>
kubectl -n garage-v2 exec -it garage-0 -- /garage layout assign -z zona-b -c 10G <ID_GARAGE_1>
kubectl -n garage-v2 exec -it garage-0 -- /garage layout show
kubectl -n garage-v2 exec -it garage-0 -- /garage layout apply --version 1
```

Sin zonas distintas, Garage no puede repartir las 2 copias entre sitios diferentes.

### 8. Crear buckets y keys en el Garage nuevo

Las credenciales y buckets **no se migran**: se recrean.

```bash
kubectl -n garage-v2 exec -it garage-0 -- /garage bucket create mi-bucket
kubectl -n garage-v2 exec -it garage-0 -- /garage key create mi-key
kubectl -n garage-v2 exec -it garage-0 -- /garage bucket allow --read --write --owner mi-bucket --key mi-key
```

Guarda el access key y el secret key que imprime el segundo comando. Repite para cada bucket que tengas en el viejo.

### 9. Configurar `rclone` con ambos Garage

En `~/.config/rclone/rclone.conf`:

```ini
[garage-viejo]
type = s3
provider = Other
access_key_id = <KEY_VIEJA>
secret_access_key = <SECRET_VIEJO>
endpoint = http://<SERVICE_GARAGE_VIEJO>:3900
region = garage

[garage-nuevo]
type = s3
provider = Other
access_key_id = <KEY_NUEVA>
secret_access_key = <SECRET_NUEVO>
endpoint = http://<SERVICE_GARAGE_NUEVO>:3900
region = garage
```

Si lo ejecutas desde fuera de k3s, necesitas exponer los Services (NodePort, Ingress o `kubectl port-forward`). También puedes correr `rclone` en un pod temporal dentro del clúster.

### 10. Primera copia (con el viejo aún en uso)

```bash
rclone sync garage-viejo:mi-bucket garage-nuevo:mi-bucket --progress
```

Puedes repetirla varias veces. Cada pasada solo copia lo que cambió.

### 11. Copia final con las escrituras detenidas

1. Detén o pausa las aplicaciones que escriben en el Garage viejo.
2. Ejecuta una última sincronización:

```bash
rclone sync garage-viejo:mi-bucket garage-nuevo:mi-bucket --progress
```

3. Verifica que no hay diferencias:

```bash
rclone check garage-viejo:mi-bucket garage-nuevo:mi-bucket
```

### 12. Cambiar las aplicaciones al Garage nuevo

- Actualiza el **endpoint** del Service nuevo.
- Actualiza **access key** y **secret key**.
- Verifica que la **región** coincide con `s3_region`.
- Reinicia o reactiva las aplicaciones.

### 13. Validar el comportamiento con 2 réplicas

```bash
kubectl -n garage-v2 exec -it garage-0 -- /garage status
kubectl -n garage-v2 exec -it garage-0 -- /garage stats
```

Con factor 2, en modo consistente:

- **Lecturas:** siguen funcionando si cae un nodo.
- **Escrituras:** fallan si cae un nodo, porque se exigen ambas confirmaciones.

Las 2 réplicas protegen contra pérdida de datos, pero no dan alta disponibilidad de escritura. Eso solo lo logra el factor 3.

### 14. Apagar el Garage viejo

1. Mantenlo apagado unos días como respaldo.
2. Si todo va bien, elimina su namespace y sus volúmenes.

## Riesgos y cuidados

- Las **keys y buckets** se recrean, y las aplicaciones deben actualizarse.
- Hay que **detener las escrituras** durante la copia final para no perder objetos.
- Necesitas espacio para **tres copias** de los datos durante un tiempo: el viejo y los dos nodos nuevos.
- Cada nodo debe estar en una **zona distinta**.
- Guarda el `rpc_secret` en un `Secret` y conserva una copia segura.

---

# Resumen rápido

| Quiero... | Procedimiento | Resultado |
|---|---|---|
| Mover Garage a otro nodo (factor 1) | Parte 1: agregar nodo, quitar el viejo, mismo clúster | Datos, buckets y keys se conservan |
| Pasar de factor 1 a factor 2 | Parte 2: Garage nuevo con factor 2 y copia con S3 | Buckets y keys se recrean, objetos se copian |
