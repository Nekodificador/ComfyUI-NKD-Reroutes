// Plegar un nodo sin que se le muevan los cables.
//
// Un nodo plegado se dibuja sólo con su barra de título, y todos sus sockets se
// juntan en ella — que está POR ENCIMA del primer socket del nodo desplegado.
// Así que al plegar, los cables pegan un salto hacia arriba. Con una pastilla
// Set/Get es especialmente molesto: la colocas a la altura de la salida de la
// que cuelga y al plegarla se sube sola.
//
// La corrección es mover el nodo lo justo para que su primer socket se quede
// donde estaba. Y sale simétrica gratis: al desplegar se mide igual y el nodo
// vuelve exactamente a su sitio, sin guardar nada. No hay estado que se
// desincronice ni que haya que serializar en el workflow.
//
// Vale para los dos renderizadores, cada uno con su medida: la geometría de
// arriba es la de LiteGraph, y en Nodes 2.0 la posición de los sockets la manda
// el layout de Vue (ver `anchorYVue`). Una lectura antes, otra después y UNA
// escritura: nada de reintentar al frame siguiente.

// Canvas clásico. La altura de referencia: el primer socket del nodo. La
// entrada manda —es lo que uno mira al colocar un nodo— y si no tiene, la
// salida (el caso de una Get).
function anchorY(node) {
  const p = node.inputs?.length  ? node.getConnectionPos?.(true,  0, [0, 0])
          : node.outputs?.length ? node.getConnectionPos?.(false, 0, [0, 0])
          : null
  return p ? p[1] : null
}

// Lo mismo en Nodes 2.0, donde la altura la da el layout de Vue
// (`getInputPos`/`getOutputPos`). Medido (2026-12-04): al salir de collapse()
// esas dos ya devuelven la altura buena, en los dos sentidos y también en un
// nodo que se cargó plegado — SALVO en las entradas que son widget, que al
// desplegar siguen viejas hasta la microtarea siguiente (452 contra 458 en un
// loader, 322 contra 377 en el texto de un CLIPTextEncode). Por eso el ancla es
// la primera entrada que NO es widget y, si no hay, la primera salida: son
// además los sockets que llevan cable.
function anchorYVue(node) {
  const i = node.inputs?.findIndex((s) => !s.widget) ?? -1
  const p = i >= 0               ? node.getInputPos?.(i)
          : node.outputs?.length ? node.getOutputPos?.(0)
          : null
  return p ? p[1] : null
}

// El plegado y la posición llegan al DOM por dos caminos: Vue repinta el nodo
// plegado en la microtarea siguiente, pero el `translate` que sale de setPos()
// tarda varios frames (medido con el clic real: 70 ms). En medio se veía la
// pastilla en la posición vieja, 28 px fuera de su cable, y luego el salto.
// Se le adelanta el transform a mano, en la misma tarea; cuando Vue llega
// escribe el mismo valor. Va en una microtarea porque el repintado del plegado
// reescribe el `style` entero con la posición vieja (medido: escrito antes, se
// pisaba); la nuestra se encola después de la de Vue y las dos corren antes
// de que el navegador pinte.
function adelantarTransform(node, dy) {
  const el = globalThis.document?.querySelector(`.lg-node[data-node-id="${node.id}"]`)
  const m = el?.style.transform.match(/^translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)$/)
  if (!m) return
  const destino = `translate(${m[1]}px, ${Number(m[2]) + dy}px)`
  queueMicrotask(() => { el.style.transform = destino })
}

// Se exporta aparte del parche para poder probarla sin navegador.
export function wrapCollapse(orig, state) {
  return function (...args) {
    if (!state.collapseKeepsWire) return orig.apply(this, args)
    const vue = Boolean(globalThis.LiteGraph?.vueNodesMode)
    const medir = vue ? anchorYVue : anchorY

    const plegadoAntes = this.flags?.collapsed
    const yAntes = medir(this)
    const r = orig.apply(this, args)
    // Un nodo no plegable no cambia de estado: entonces no hay nada que mover.
    if (this.flags?.collapsed === plegadoAntes) return r

    const yDespues = medir(this)
    if (yAntes == null || yDespues == null) return r
    // En Nodes 2.0 se mueve con setPos(): escribir `pos[1]` a mano mueve el
    // modelo pero no el nodo de Vue, y el imán cuadraba contra un socket fantasma.
    const dy = yAntes - yDespues
    if (vue && typeof this.setPos === "function") {
      this.setPos(this.pos[0], this.pos[1] + dy)
      adelantarTransform(this, dy)
    } else this.pos[1] += dy
    return r
  }
}

export function installCollapseAnchor(state) {
  const proto = globalThis.LiteGraph?.LGraphNode?.prototype ?? globalThis.LGraphNode?.prototype
  if (typeof proto?.collapse !== "function") {
    console.warn("[NKD Reroutes] este frontend no expone LGraphNode.collapse; " +
                 "plegar seguirá moviendo los cables")
    return
  }
  // Es el embudo único: el menú contextual, el clic en el punto de plegado y la
  // ruta de Nodes 2.0 acaban todos aquí, así que un solo parche los cubre.
  // Este fichero no importa `app` a propósito, para poder probarlo bajo node;
  // redibujar tampoco hace falta, el propio collapse() ya ensucia el canvas.
  proto.collapse = wrapCollapse(proto.collapse, state)
}
